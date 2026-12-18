import { describe, expect, it, vi } from 'vitest';
import { AuditLogger } from '../src/audit/logger.js';
import { HitlEngine } from '../src/hitl/engine.js';
import { engineOptionsFromConfig } from '../src/hitl/runtime.js';
import { ApprovalsConfig, GatewayConfig, type AgentConfig } from '../src/config/schema.js';
import { hitlGateMiddleware, PENDING_CAP_REFUSAL } from '../src/middleware/core/hitl-gate.js';
import type { ToolCallContext, ToolCallResponse } from '../src/middleware/types.js';

const REFUSAL =
  'Too many requests are waiting for approval. Nothing was executed. Ask Steve to review the queue before retrying.';

function makeAuditLogger() {
  return {
    insertHitl: vi.fn(),
    updateHitlStatus: vi.fn(),
    getHitlById: vi.fn(),
    getPendingHitl: vi.fn().mockReturnValue([]),
    log: vi.fn(),
  } as unknown as AuditLogger;
}

function makeProvider() {
  return {
    init: vi.fn().mockResolvedValue(undefined),
    notify: vi.fn().mockResolvedValue(undefined),
    updateApprovalStatus: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
  };
}

function makeEngine(cap: number | undefined, mode: 'sync' | 'async' = 'async') {
  const config = GatewayConfig.parse({
    approvals: { mode, ...(cap === undefined ? {} : { max_pending_per_agent: cap }) },
  });
  return new HitlEngine(
    makeAuditLogger(),
    makeProvider(),
    60_000,
    engineOptionsFromConfig(config, () => config)
  );
}

function makeCtx(engine: HitlEngine, agentId: string, id: string): ToolCallContext {
  return {
    callId: 'call',
    agentId,
    agentConfig: { allow: [], ask: [], deny: [], tool_overrides: {} } as unknown as AgentConfig,
    toolName: 'gmail/read_email',
    args: { id },
    meta: { policyAsk: true, downstreamSessionId: 's1' },
    deps: {
      registry: { toolTier: () => 'read' } as any,
      allowlist: {} as any,
      hitlEngine: engine,
      hitlBatcher: { add: vi.fn() } as any,
      auditLogger: { log: vi.fn() } as any,
      securityConfig: { blocked_hosts: [], allowed_local: [] },
    },
    startedAt: Date.now(),
  };
}

const next = vi.fn().mockResolvedValue({ result: 'ok', text: 'ok' } as ToolCallResponse);
const gate = hitlGateMiddleware();

describe('approvals.max_pending_per_agent', () => {
  it('schema accepts an int >= 1 and leaves it unset by default', () => {
    expect(ApprovalsConfig.parse({}).max_pending_per_agent).toBeUndefined();
    expect(ApprovalsConfig.parse({ max_pending_per_agent: 3 }).max_pending_per_agent).toBe(3);
    expect(() => ApprovalsConfig.parse({ max_pending_per_agent: 0 })).toThrow();
    expect(() => ApprovalsConfig.parse({ max_pending_per_agent: 1.5 })).toThrow();
  });

  it('refuses the call past the cap', async () => {
    const engine = makeEngine(2);
    await gate(makeCtx(engine, 'a', '1'), next);
    await gate(makeCtx(engine, 'a', '2'), next);
    const third = await gate(makeCtx(engine, 'a', '3'), next);
    expect((third.result as { isError?: boolean }).isError).toBe(true);
    expect(third.text).toBe(REFUSAL);
    expect(PENDING_CAP_REFUSAL).toBe(REFUSAL);
    expect(engine.getPending()).toHaveLength(2);
    expect(engine.pendingCount('a')).toBe(2);
  });

  it('retry of a pending call does not count toward the cap', async () => {
    const engine = makeEngine(1);
    const first = await gate(makeCtx(engine, 'a', '1'), next);
    const second = await gate(makeCtx(engine, 'a', '1'), next);
    expect(second.text).toBe(first.text);
    expect(first.text).toContain(engine.getPending()[0].id);
    expect(engine.getPending()).toHaveLength(1);
  });

  it('cap is per agent', async () => {
    const engine = makeEngine(1);
    await gate(makeCtx(engine, 'a', '1'), next);
    const blocked = await gate(makeCtx(engine, 'a', '2'), next);
    expect(blocked.text).toBe(REFUSAL);
    const other = await gate(makeCtx(engine, 'b', '1'), next);
    expect(other.text).toMatch(/^Approval pending/);
  });

  it('unset means no cap', async () => {
    const engine = makeEngine(undefined);
    for (const id of ['1', '2', '3', '4']) await gate(makeCtx(engine, 'a', id), next);
    expect(engine.getPending()).toHaveLength(4);
  });

  it('also applies in sync mode', async () => {
    const engine = makeEngine(1, 'sync');
    const held = gate(makeCtx(engine, 'a', '1'), next);
    await vi.waitFor(() => expect(engine.pendingCount('a')).toBe(1));
    const refused = await gate(makeCtx(engine, 'a', '2'), next);
    expect(refused.text).toBe(REFUSAL);
    engine.deny(engine.getPending()[0].id);
    await held;
  });
});
