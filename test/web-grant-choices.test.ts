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

  it('offers no time-limited grant for a destructive call', () => {
    const choices = buildGrantChoices(pending({ tier: 'destructive' }));
    expect(choices.map((c) => c.id)).toEqual(['always']);
    expect(choices.some((c) => c.options.grantScope !== undefined)).toBe(false);
  });
});
