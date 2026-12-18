import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditLogger } from '../src/audit/logger.js';
import { HitlEngine } from '../src/hitl/engine.js';
import { fingerprintCall, type ApprovalSubject } from '../src/hitl/grants.js';
import { engineOptionsFromConfig } from '../src/hitl/runtime.js';
import { ApprovalsConfig, GatewayConfig } from '../src/config/schema.js';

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

function subject(): ApprovalSubject {
  const tool = 'gmail/read_email';
  return {
    agentId: 'agent1',
    tool,
    fingerprint: fingerprintCall(tool, { id: '1' }),
    provider: 'gmail',
    tier: 'read',
    escalated: false,
  };
}

describe('approvals.denial_memory_ms', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('schema accepts denial_memory_ms', () => {
    expect(ApprovalsConfig.parse({ denial_memory_ms: 3600000 }).denial_memory_ms).toBe(3600000);
    expect(ApprovalsConfig.parse({ denial_memory_ms: 0 }).denial_memory_ms).toBe(0);
    expect(() => ApprovalsConfig.parse({ denial_memory_ms: -1 })).toThrow();
    expect(() => ApprovalsConfig.parse({ denial_memory_ms: 1.5 })).toThrow();
  });

  it('defaults to 5 minutes when unset', () => {
    expect(ApprovalsConfig.parse({}).denial_memory_ms).toBe(300000);
  });

  it('engine refuses a denied call for denial_memory_ms', () => {
    const config = GatewayConfig.parse({ approvals: { denial_memory_ms: 1000 } });
    const engine = new HitlEngine(
      makeAuditLogger(),
      makeProvider(),
      5000,
      engineOptionsFromConfig(config, () => config)
    );
    const s = subject();
    const ticket = engine.create({
      agentId: s.agentId,
      tool: s.tool,
      args: {},
      kind: 'call',
      mode: 'async',
      subject: s,
    });
    engine.deny(ticket.id, 'no');
    vi.advanceTimersByTime(999);
    expect(engine.wasRecentlyDenied(s.agentId, s.fingerprint)).toBe(true);
    vi.advanceTimersByTime(2);
    expect(engine.wasRecentlyDenied(s.agentId, s.fingerprint)).toBe(false);
  });
});
