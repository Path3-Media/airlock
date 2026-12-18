import { describe, expect, it } from 'vitest';
import { buildGrantChoices } from '../web/src/inbox.js';
import type { PendingApproval } from '../web/src/types.js';

function pending(overrides: Partial<PendingApproval> = {}): PendingApproval {
  return {
    id: 'r1',
    code: 'ABC123',
    agentId: 'agent1',
    tool: 'mail/send',
    args: {},
    createdAt: new Date().toISOString(),
    kind: 'call',
    provider: 'mail',
    tier: 'write',
    ...overrides,
  } as PendingApproval;
}

// The dashboard's "Approve and allow" menu.
describe('web buildGrantChoices()', () => {
  it('offers time-limited grants for a non-destructive call', () => {
    const ids = buildGrantChoices(pending()).map((c) => c.id);
    expect(ids).toEqual(['tool-15m', 'tool-1h', 'tier-write', 'provider-1h', 'always']);
  });

  it('offers neither a time-limited grant nor Always allow for a destructive call', () => {
    expect(buildGrantChoices(pending({ tier: 'destructive' }))).toEqual([]);
  });
});
