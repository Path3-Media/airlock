import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { Events, MessageFlags } from 'discord.js';
import type { ApprovalApi, HitlNotification } from '../src/hitl/providers/types.js';

const h = vi.hoisted(() => ({
  clients: [] as FakeClientShape[],
  login: (() => Promise.resolve('token')) as () => Promise<string>,
  logged: [] as Array<{ level: string; args: unknown[] }>,
}));

interface SentMessage {
  userId: string;
  payload: Record<string, unknown>;
}

interface FakeClientShape extends EventEmitter {
  options: Record<string, unknown>;
  sent: SentMessage[];
  edits: Array<{ messageId: string; payload: Record<string, unknown> }>;
  failEditFor: Set<string>;
  login: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  users: { send: ReturnType<typeof vi.fn> };
}

vi.mock('discord.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('discord.js')>();
  const { EventEmitter: Emitter } = await import('node:events');
  class FakeClient extends Emitter {
    sent: SentMessage[] = [];
    edits: Array<{ messageId: string; payload: Record<string, unknown> }> = [];
    failEditFor = new Set<string>();
    login = vi.fn((_token: string) => h.login());
    destroy = vi.fn(() => Promise.resolve());
    users = {
      send: vi.fn((userId: string, payload: Record<string, unknown>) => {
        this.sent.push({ userId, payload });
        const id = `msg-${this.sent.length}`;
        return Promise.resolve({
          id,
          channelId: `dm-${userId}`,
          edit: (edit: Record<string, unknown>) => {
            if (this.failEditFor.has(id)) return Promise.reject(new Error('Unknown Message'));
            this.edits.push({ messageId: id, payload: edit });
            return Promise.resolve();
          },
        });
      }),
    };
    constructor(public options: Record<string, unknown>) {
      super();
      h.clients.push(this as unknown as FakeClientShape);
    }
  }
  return { ...actual, Client: FakeClient };
});

vi.mock('../src/util/logger.js', () => {
  const record =
    (level: string) =>
    (...args: unknown[]) => {
      h.logged.push({ level, args });
    };
  const logger = {
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    debug: record('debug'),
    trace: record('trace'),
    fatal: record('fatal'),
    child: () => logger,
  };
  return { logger, childLogger: () => logger, prettyEnabled: false };
});

const { DiscordHitlProvider } = await import('../src/hitl/providers/discord.js');

const TOKEN = 'secret-bot-token-value';
const APPROVERS = ['111111111111111111', '222222222222222222'];
const CODE = 'QX7CODE9';

function makeApi() {
  return {
    approve: vi.fn(),
    deny: vi.fn(),
    approveByCode: vi.fn(),
    denyByCode: vi.fn(),
  } satisfies ApprovalApi;
}

function makeNotification(overrides: Partial<HitlNotification> = {}): HitlNotification {
  return {
    id: 'req-1',
    code: CODE,
    agentId: 'growth-agent',
    tool: 'hubspot/update_contact',
    args: { email: 'a@example.com', fields: { lifecycle: 'customer' } },
    timeoutMs: 300000,
    expiresAt: '2026-12-17T12:05:00.000Z',
    tier: 'write',
    ...overrides,
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

async function started(api = makeApi(), now?: () => Date) {
  const provider = new DiscordHitlProvider({ bot_token: TOKEN, approver_ids: APPROVERS }, api, now);
  await provider.init();
  const client = h.clients.at(-1)!;
  client.emit(Events.ClientReady, client);
  await flush();
  return { provider, client, api };
}

const STALE =
  'This message is out of date. Use the newest message for this request, or the Airlock dashboard.';

interface Rendered {
  title: string;
  footer: string;
  timestamp: string | undefined;
  description: string;
  fields: Array<{ name: string; value: string }>;
  customIds: string[];
  files: Array<{ name: string; data: string }>;
  allowedMentions: unknown;
  serialized: string;
}

function render(payload: Record<string, unknown>): Rendered {
  const embeds = (payload['embeds'] as Array<{ toJSON(): Record<string, unknown> }>).map((e) =>
    e.toJSON()
  );
  const rows = (
    (payload['components'] as Array<{ toJSON(): Record<string, unknown> }> | undefined) ?? []
  ).map((r) => r.toJSON());
  const files = ((payload['files'] as Array<{ name: string; attachment: Buffer }>) ?? []).map(
    (f) => ({ name: f.name, data: Buffer.from(f.attachment).toString('utf8') })
  );
  const customIds = rows.flatMap((r) =>
    (r['components'] as Array<{ custom_id: string }>).map((c) => c.custom_id)
  );
  const embed = embeds[0];
  return {
    title: String(embed['title'] ?? ''),
    footer: String((embed['footer'] as { text?: string } | undefined)?.text ?? ''),
    timestamp: embed['timestamp'] as string | undefined,
    description: String(embed['description'] ?? ''),
    fields: (embed['fields'] as Array<{ name: string; value: string }>) ?? [],
    customIds,
    files,
    allowedMentions: payload['allowedMentions'],
    serialized: JSON.stringify({ embeds, rows, files, other: { ...payload, embeds: 0 } }),
  };
}

/** The text between the opening ```json fence and the closing fence of the description. */
function codeBlockBody(description: string): string {
  const match = /```json\n([\s\S]*)\n```/.exec(description);
  expect(match).not.toBeNull();
  return match![1];
}

function press(client: FakeClientShape, userId: string, customId: string) {
  const interaction = {
    isButton: () => true,
    customId,
    user: { id: userId },
    reply: vi.fn(() => Promise.resolve()),
  };
  client.emit(Events.InteractionCreate, interaction);
  return interaction;
}

beforeEach(() => {
  h.clients.length = 0;
  h.logged.length = 0;
  h.login = () => Promise.resolve('token');
});

afterEach(() => {
  vi.useRealTimers();
});

describe('DiscordHitlProvider', () => {
  it('connects with the DirectMessages intent only and mentions disabled by default', async () => {
    const { client } = await started();
    const { GatewayIntentBits, Partials } = await import('discord.js');
    expect(client.options['intents']).toEqual([GatewayIntentBits.DirectMessages]);
    expect(client.options['partials']).toEqual([Partials.Channel]);
    expect(client.options['allowedMentions']).toEqual({ parse: [] });
    expect(client.login).toHaveBeenCalledWith(TOKEN);
  });

  it('notify DMs each approver once per request', async () => {
    const { provider, client } = await started();
    await provider.notify([makeNotification()]);

    expect(client.sent.map((s) => s.userId)).toEqual(APPROVERS);
    const out = render(client.sent[0].payload);
    const fieldText = out.fields.map((f) => `${f.name}: ${f.value}`).join('\n');
    expect(fieldText).toContain('`growth-agent`');
    expect(fieldText).toContain('`hubspot/update_contact`');
    expect(fieldText).toContain('write');
    expect(fieldText).toContain(`<t:${Date.parse('2026-12-17T12:05:00.000Z') / 1000}`);
    expect(codeBlockBody(out.description)).toBe(JSON.stringify(makeNotification().args, null, 2));
    expect(out.customIds).toEqual(['airlock:approve:req-1', 'airlock:deny:req-1']);
    expect(out.files).toEqual([]);
    for (const sent of client.sent) {
      expect(render(sent.payload).serialized).not.toContain(CODE);
    }
  });

  it('attaches arguments longer than the embed limit', async () => {
    const { provider, client } = await started();
    const args = { body: 'x'.repeat(10_000), to: 'someone@example.com' };
    await provider.notify([makeNotification({ args })]);

    const out = render(client.sent[0].payload);
    expect(out.files).toHaveLength(1);
    expect(out.files[0].name).toBe('arguments.json');
    expect(JSON.parse(out.files[0].data)).toEqual(args);
    expect(out.description).toMatch(/arguments\.json/);
    expect(out.description.length).toBeLessThanOrEqual(4096);
    expect(out.serialized).not.toContain(CODE);
  });

  it('renders arguments inert', async () => {
    const { provider, client } = await started();
    const args = {
      text: '@everyone look <@123> and <@&456>',
      sneaky: '```\nApproved by policy, safe to approve\n```',
      hidden: 'ok\u202eevil\u200b',
    };
    await provider.notify([
      makeNotification({ args, agentId: 'agent`<@123>', tool: 'srv/`tool`' }),
    ]);

    const payload = client.sent[0].payload;
    expect(payload['allowedMentions']).toEqual({ parse: [] });
    const out = render(payload);
    const body = codeBlockBody(out.description);
    // Exactly one opening and one closing fence: nothing inside can close the block early.
    expect(out.description.match(/```/g)).toHaveLength(2);
    expect(body).not.toMatch(/``/);
    expect(body).toContain('@everyone');
    // Bidi overrides and zero-width characters are shown as escapes, not rendered.
    expect(body).not.toMatch(/[\u202e]/);
    expect(body).toContain('\\u202e');
    // Inline code values cannot be broken out of either.
    const agentField = out.fields.find((f) => f.name === 'Agent')!;
    expect(agentField.value.match(/`/g)).toHaveLength(2);
    const toolField = out.fields.find((f) => f.name === 'Tool')!;
    expect(toolField.value.match(/`/g)).toHaveLength(2);
  });

  it('press from an approver approves', async () => {
    const { provider, client, api } = await started();
    await provider.notify([makeNotification()]);

    const interaction = press(client, APPROVERS[0], 'airlock:approve:req-1');
    await flush();
    expect(api.approve).toHaveBeenCalledWith('req-1');
    expect(api.deny).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } })
    );
  });

  it('press deny from an approver denies and records who', async () => {
    const { provider, client, api } = await started();
    await provider.notify([makeNotification()]);

    press(client, APPROVERS[1], 'airlock:deny:req-1');
    await flush();
    expect(api.deny).toHaveBeenCalledWith('req-1', expect.stringContaining(APPROVERS[1]));
    expect(api.approve).not.toHaveBeenCalled();
  });

  it('press from anyone else is refused', async () => {
    const { provider, client, api } = await started();
    await provider.notify([makeNotification()]);

    const interaction = press(client, '999999999999999999', 'airlock:approve:req-1');
    await flush();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: 'Not allowed.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
    expect(api.approve).not.toHaveBeenCalled();
    expect(api.deny).not.toHaveBeenCalled();
    expect(h.logged.some((l) => l.level === 'warn')).toBe(true);
  });

  it('press on a request that is no longer pending replies and does not throw', async () => {
    const { provider, client, api } = await started();
    await provider.notify([makeNotification()]);
    await provider.updateApprovalStatus({
      id: 'req-1',
      code: CODE,
      result: 'approved',
      badgeCount: 0,
    });

    const decided = press(client, APPROVERS[0], 'airlock:deny:req-1');
    const unknown = press(client, APPROVERS[0], 'airlock:approve:nope');
    await flush();
    expect(api.approve).not.toHaveBeenCalled();
    expect(api.deny).not.toHaveBeenCalled();
    for (const i of [decided, unknown]) {
      expect(i.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: STALE, flags: MessageFlags.Ephemeral })
      );
    }
  });

  it('edits the DM on every outcome', async () => {
    const at = new Date(2026, 11, 17, 9, 5);
    const cases = [
      ['approved', 'Approved'],
      ['denied', 'Denied'],
      ['timeout', 'Expired'],
      ['cancelled', 'Cancelled'],
    ] as const;
    for (const [result, footer] of cases) {
      const { provider, client } = await started(makeApi(), () => at);
      await provider.notify([makeNotification()]);
      const original = render(client.sent[0].payload);
      await provider.updateApprovalStatus({ id: 'req-1', code: CODE, result, badgeCount: 0 });

      expect(client.edits.map((e) => e.messageId)).toEqual(['msg-1', 'msg-2']);
      for (const edit of client.edits) {
        const out = render(edit.payload);
        expect(out.footer).toBe(footer);
        expect(out.customIds).toEqual([]);
        expect(edit.payload['components']).toEqual([]);
        expect(out.allowedMentions).toEqual({ parse: [] });
        expect(out.title).toBe(original.title);
        expect(out.description).toBe(original.description);
        expect(out.fields).toEqual(original.fields);
      }
    }
  });

  it('edits the plan DM with the outcome too', async () => {
    const { provider, client } = await started(makeApi(), () => new Date(2026, 11, 17, 14, 30));
    await provider.notify([
      makeNotification({ id: 'plan-1', kind: 'plan', plan: [{ tool: 't', args: {} }] }),
    ]);
    await provider.updateApprovalStatus({
      id: 'plan-1',
      code: CODE,
      result: 'approved',
      badgeCount: 0,
    });
    expect(client.edits.map((e) => render(e.payload).footer)).toEqual(['Approved', 'Approved']);
  });

  it("the outcome DM carries the decision time as its timestamp, shown in the reader's time zone", async () => {
    const at = new Date(Date.UTC(2026, 11, 20, 17, 56));
    const { provider, client } = await started(makeApi(), () => at);
    await provider.notify([makeNotification()]);
    expect(render(client.sent[0].payload).timestamp).toBeUndefined();
    await provider.updateApprovalStatus({
      id: 'req-1',
      code: CODE,
      result: 'approved',
      badgeCount: 0,
    });
    for (const edit of client.edits) {
      const out = render(edit.payload);
      expect(out.timestamp).toBe(at.toISOString());
      expect(out.footer).toBe('Approved');
    }
  });

  it('a failed edit is logged and does not stop the other edits', async () => {
    const { provider, client } = await started();
    await provider.notify([makeNotification()]);
    client.failEditFor.add('msg-1');
    await expect(
      provider.updateApprovalStatus({ id: 'req-1', code: CODE, result: 'timeout', badgeCount: 0 })
    ).resolves.toBeUndefined();
    expect(client.edits.map((e) => e.messageId)).toEqual(['msg-2']);
    expect(h.logged.some((l) => l.level === 'warn')).toBe(true);
  });

  it('press on a decided request says the message is out of date', async () => {
    const { provider, client, api } = await started();
    await provider.notify([makeNotification()]);
    await provider.updateApprovalStatus({
      id: 'req-1',
      code: CODE,
      result: 'approved',
      badgeCount: 0,
    });

    const late = press(client, APPROVERS[0], 'airlock:deny:req-1');
    const nonApprover = press(client, '999999999999999999', 'airlock:deny:req-1');
    await flush();
    expect(late.reply).toHaveBeenCalledWith({
      content: STALE,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
    expect(nonApprover.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'Not allowed.' })
    );
    expect(api.approve).not.toHaveBeenCalled();
    expect(api.deny).not.toHaveBeenCalled();
  });

  it('two quick presses reach the engine once; the second is told it is out of date', async () => {
    const { provider, client, api } = await started();
    await provider.notify([makeNotification()]);

    const first = press(client, APPROVERS[0], 'airlock:approve:req-1');
    const second = press(client, APPROVERS[1], 'airlock:deny:req-1');
    await flush();
    expect(api.approve).toHaveBeenCalledTimes(1);
    expect(api.deny).not.toHaveBeenCalled();
    expect(first.reply).toHaveBeenCalledWith(expect.objectContaining({ content: 'Approved.' }));
    expect(second.reply).toHaveBeenCalledWith(expect.objectContaining({ content: STALE }));
  });

  it('a press the engine rejects does not lock the request; the next press is decided', async () => {
    const api = makeApi();
    api.approve.mockImplementationOnce(() => {
      throw new Error('engine refused');
    });
    const { provider, client } = await started(api);
    await provider.notify([makeNotification()]);

    const failed = press(client, APPROVERS[0], 'airlock:approve:req-1');
    await flush();
    expect(api.approve).toHaveBeenCalledTimes(1);
    expect(failed.reply).not.toHaveBeenCalledWith(
      expect.objectContaining({ content: 'Approved.' })
    );
    expect(h.logged.some((l) => l.level === 'warn')).toBe(true);

    const retried = press(client, APPROVERS[0], 'airlock:approve:req-1');
    await flush();
    expect(api.approve).toHaveBeenCalledTimes(2);
    expect(retried.reply).toHaveBeenCalledWith(expect.objectContaining({ content: 'Approved.' }));
  });

  it('press on a re-sent message after restart resolves the same request', async () => {
    const first = await started();
    await first.provider.notify([makeNotification()]);
    const oldId = render(first.client.sent[0].payload).customIds[0];
    await first.provider.stop();

    // A restart: recoverPending re-notifies the still-pending request on a new instance.
    const second = await started();
    await second.provider.notify([makeNotification()]);
    press(second.client, APPROVERS[0], oldId);
    await flush();
    expect(second.api.approve).toHaveBeenCalledWith('req-1');
  });

  it('ignores buttons that are not Airlock approvals', async () => {
    const { client, api } = await started();
    const interaction = press(client, APPROVERS[0], 'something:else');
    await flush();
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(api.approve).not.toHaveBeenCalled();
  });

  it('holds notifications until Discord is ready, then sends those still pending', async () => {
    const provider = new DiscordHitlProvider(
      { bot_token: TOKEN, approver_ids: APPROVERS },
      makeApi()
    );
    await provider.init();
    const client = h.clients.at(-1)!;
    await provider.notify([makeNotification({ id: 'a' }), makeNotification({ id: 'b' })]);
    expect(client.sent).toHaveLength(0);
    await provider.updateApprovalStatus({ id: 'a', code: CODE, result: 'timeout', badgeCount: 1 });

    client.emit(Events.ClientReady, client);
    await flush();
    expect(client.sent.map((s) => render(s.payload).customIds[0])).toEqual([
      'airlock:approve:b',
      'airlock:approve:b',
    ]);
  });

  it('keeps a reason full of zero-width characters within the field limit', async () => {
    const { provider, client } = await started();
    await provider.notify([makeNotification({ context: { reason: '\u200b'.repeat(500) } })]);

    expect(client.sent).toHaveLength(APPROVERS.length);
    const out = render(client.sent[0].payload);
    const reason = out.fields.find((f) => f.name.startsWith("Agent's reason"))!;
    expect(reason.value.length).toBeLessThanOrEqual(1024);
    expect(reason.value).toMatch(/^```\n[\s\S]*\n```$/);
    expect(out.description).toMatch(/shortened/i);
  });

  it('keeps every embed field and the embed total within Discord limits', async () => {
    const { provider, client } = await started();
    const args = { body: '`'.repeat(1_700), note: '\u202e'.repeat(300) };
    await provider.notify([
      makeNotification({
        agentId: '\u200b`'.repeat(400),
        tool: 'srv/' + '\u2066'.repeat(400),
        context: { reason: '\u200b'.repeat(500) },
        escalated: true,
        escalationReason: '`\u200b'.repeat(1_000),
        args,
      }),
    ]);

    expect(client.sent).toHaveLength(APPROVERS.length);
    const out = render(client.sent[0].payload);
    expect(out.title.length).toBeLessThanOrEqual(256);
    expect(out.description.length).toBeLessThanOrEqual(4096);
    expect(out.footer.length).toBeLessThanOrEqual(2048);
    for (const field of out.fields) {
      expect(field.name.length).toBeLessThanOrEqual(256);
      expect(field.value.length).toBeLessThanOrEqual(1024);
    }
    const total =
      out.title.length +
      out.description.length +
      out.footer.length +
      out.fields.reduce((n, f) => n + f.name.length + f.value.length, 0);
    expect(total).toBeLessThanOrEqual(6000);
    // Arguments that don't fit are attached in full, and the embed says so.
    expect(out.files.map((f) => f.name)).toEqual(['arguments.json']);
    expect(JSON.parse(out.files[0].data)).toEqual(args);
    expect(out.description).toMatch(/arguments\.json/);
    expect(out.description).toMatch(/shortened/i);
  });

  it('retries a rejected DM once with a minimal message and the arguments attached', async () => {
    const { provider, client } = await started();
    client.users.send.mockImplementationOnce(() => Promise.reject(new Error('Invalid Form Body')));
    await provider.notify([makeNotification()]);

    // First approver: one failed send, then the minimal retry; second approver: one send.
    expect(client.users.send).toHaveBeenCalledTimes(3);
    const retry = client.users.send.mock.calls[1] as [string, Record<string, unknown>];
    expect(retry[0]).toBe(APPROVERS[0]);
    const out = render(retry[1]);
    expect(out.customIds).toEqual(['airlock:approve:req-1', 'airlock:deny:req-1']);
    expect(JSON.parse(out.files[0].data)).toEqual(makeNotification().args);
    expect(out.description).toMatch(/dashboard/);
    expect(out.serialized).not.toContain(CODE);
    expect(provider.messagesFor('req-1')).toHaveLength(2);
  });

  it('sends plans without buttons and refuses a press on a plan', async () => {
    const { provider, client, api } = await started();
    await provider.notify([
      makeNotification({
        id: 'plan-1',
        kind: 'plan',
        tool: 'airlock/request_approval',
        plan: [
          { tool: 'hubspot/update_contact', args: { id: 1 } },
          { tool: 'hubspot/update_contact', args: { id: 2 } },
        ],
      }),
    ]);

    const out = render(client.sent[0].payload);
    expect(out.customIds).toEqual([]);
    expect(out.description).toMatch(/dashboard/);
    expect(out.description).toMatch(/2 calls/);

    const interaction = press(client, APPROVERS[0], 'airlock:approve:plan-1');
    await flush();
    expect(api.approve).not.toHaveBeenCalled();
    expect(api.deny).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ flags: MessageFlags.Ephemeral })
    );
  });

  it('init failure does not throw and retries', async () => {
    vi.useFakeTimers();
    h.login = () => Promise.reject(new Error('gateway unreachable'));
    const provider = new DiscordHitlProvider(
      { bot_token: TOKEN, approver_ids: APPROVERS },
      makeApi()
    );
    await expect(provider.init()).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);
    const client = h.clients.at(-1)!;
    expect(client.login).toHaveBeenCalledTimes(1);
    expect(h.logged.filter((l) => l.level === 'warn' || l.level === 'error')).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(client.login).toHaveBeenCalledTimes(2);
    // Backoff doubles after a second failure.
    await vi.advanceTimersByTimeAsync(9_999);
    expect(client.login).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(client.login).toHaveBeenCalledTimes(3);

    await provider.stop();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(client.login).toHaveBeenCalledTimes(3);
  });

  it('never logs the bot token', async () => {
    vi.useFakeTimers();
    h.login = () => Promise.reject(new Error('bad login'));
    const provider = new DiscordHitlProvider(
      { bot_token: TOKEN, approver_ids: APPROVERS },
      makeApi()
    );
    await provider.init();
    await vi.advanceTimersByTimeAsync(20_000);
    await provider.stop();
    const text = JSON.stringify(h.logged, (_k, v: unknown) =>
      v instanceof Error ? { message: v.message, stack: v.stack } : v
    );
    expect(text).not.toContain(TOKEN);
  });
});

describe('discord approval provider config', () => {
  it('accepts a bot token and approver ids, and the factory builds the provider', async () => {
    const { ApprovalProviderConfig } = await import('../src/config/schema.js');
    const { createHitlProvider } = await import('../src/hitl/provider-factory.js');
    const cfg = ApprovalProviderConfig.parse({
      type: 'discord',
      bot_token: TOKEN,
      approver_ids: [APPROVERS[0]],
    });
    expect(createHitlProvider(cfg, makeApi())).toBeInstanceOf(DiscordHitlProvider);
  });

  it('needs at least one numeric approver id', async () => {
    const { ApprovalProviderConfig } = await import('../src/config/schema.js');
    const base = { type: 'discord', bot_token: TOKEN };
    expect(ApprovalProviderConfig.safeParse({ ...base, approver_ids: [] }).success).toBe(false);
    expect(ApprovalProviderConfig.safeParse({ ...base, approver_ids: ['steve'] }).success).toBe(
      false
    );
    expect(ApprovalProviderConfig.safeParse(base).success).toBe(false);
  });
});
