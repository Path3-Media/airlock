import type * as DiscordJs from 'discord.js';
import type { HitlProvider, HitlNotification, ApprovalApi } from './types.js';
import { childLogger } from '../../util/logger.js';

const log = childLogger('hitl-discord');

export interface DiscordConfig {
  bot_token: string;
  /** Discord user ids allowed to decide. Each gets every request as a DM. */
  approver_ids: string[];
}

/** Where one approval request was sent, so its DMs can be found again when it resolves. */
export interface DiscordMessageRef {
  userId: string;
  channelId: string;
  messageId: string;
}

type DiscordModule = typeof DiscordJs;

const CUSTOM_ID = /^airlock:(approve|deny):(.+)$/;
const NO_MENTIONS = { parse: [] as [] };
const LOGIN_RETRY_MIN_MS = 5_000;
const LOGIN_RETRY_MAX_MS = 5 * 60_000;
// Discord's embed limits (https://discord.com/developers/docs/resources/message#embed-object-embed-limits).
const DESCRIPTION_MAX = 4096;
const FIELD_VALUE_MAX = 1024;
const EMBED_TOTAL_MAX = 6000;
/** Kept free of the 6,000-character embed total, for rounding and future fields. */
const EMBED_TOTAL_MARGIN = 100;
/** Longest argument JSON shown inline; longer arguments are attached. */
const INLINE_ARGS_LIMIT = 3_500;
const PREVIEW_ARGS_LIMIT = 1_000;
/** Agent and tool names are short; anything longer is cut (after escaping). */
const INLINE_VALUE_MAX = 200;

/**
 * Approval requests as Discord DMs from a bot, decided with Approve/Deny buttons.
 *
 * Only users in `approver_ids` can decide; anyone else's press is refused and logged. The bot
 * connects outbound to Discord's gateway (no public interactions endpoint). If Discord is
 * unreachable, login is retried with backoff and requests stay pending for other providers;
 * requests that are still pending when the bot connects are sent then.
 */
export class DiscordHitlProvider implements HitlProvider {
  private djs?: DiscordModule;
  private client?: DiscordJs.Client;
  private ready = false;
  private stopped = false;
  private loginFailures = 0;
  private retryTimer?: NodeJS.Timeout;
  private readonly approvers: Set<string>;
  /** Requests notified and not yet resolved: their kind, and the DMs sent for each. */
  private readonly pending = new Map<
    string,
    {
      kind: HitlNotification['kind'];
      messages: DiscordMessageRef[];
      /** The sent messages and the embeds they carry, to edit when the request resolves. */
      sent: SentDm[];
      /** Set synchronously by the first press, so a second press cannot also reach the engine. */
      deciding: boolean;
    }
  >();
  /** Requests notified while the bot was not connected; sent once it is. */
  private readonly queued = new Map<string, HitlNotification>();

  constructor(
    private config: DiscordConfig,
    private approvalApi: ApprovalApi,
    /** The clock for the time in an outcome footer; injectable for tests. */
    private now: () => Date = () => new Date()
  ) {
    this.approvers = new Set(config.approver_ids);
  }

  async init(): Promise<void> {
    // Loaded here so installs that don't use Discord never load discord.js.
    const djs = await import('discord.js');
    this.djs = djs;
    const client = new djs.Client({
      intents: [djs.GatewayIntentBits.DirectMessages],
      partials: [djs.Partials.Channel],
      allowedMentions: NO_MENTIONS,
    });
    this.client = client;

    client.on(djs.Events.ClientReady, () => {
      this.ready = true;
      this.loginFailures = 0;
      log.info({ approvers: this.approvers.size }, 'Discord HITL provider connected');
      void this.flushQueue();
    });
    client.on(djs.Events.InteractionCreate, (interaction) => {
      void this.onInteraction(interaction).catch((err: unknown) =>
        log.warn({ err: errorMessage(err) }, 'Failed to handle Discord interaction')
      );
    });
    // Without a listener an emitted 'error' would crash the process.
    client.on(djs.Events.Error, (err) => {
      log.warn({ err: errorMessage(err) }, 'Discord client error');
    });

    // Not awaited: the gateway keeps serving while Discord is slow or down.
    this.login();
  }

  async notify(requests: HitlNotification[]): Promise<void> {
    for (const request of requests) {
      if (!this.pending.has(request.id)) {
        this.pending.set(request.id, {
          kind: request.kind,
          messages: [],
          sent: [],
          deciding: false,
        });
      }
      if (!this.ready) {
        this.queued.set(request.id, request);
        continue;
      }
      await this.send(request);
    }
  }

  async updateApprovalStatus(status: {
    id: string;
    code: string;
    result: 'approved' | 'denied' | 'timeout' | 'cancelled';
    badgeCount: number;
  }): Promise<void> {
    this.queued.delete(status.id);
    const entry = this.pending.get(status.id);
    this.pending.delete(status.id);
    if (!entry) return;
    const footer = outcomeFooter(status.result);
    const at = this.now();
    // One failed edit (message deleted, DM closed) must not stop the others.
    await Promise.all(
      entry.sent.map(async (dm) => {
        try {
          // The decision time goes in the embed's timestamp, which Discord shows next to the
          // footer in each reader's own time zone; the gateway's clock may be UTC.
          const embed = embedFrom(this.djs, dm.embed).setFooter({ text: footer }).setTimestamp(at);
          await dm.message.edit({
            embeds: [embed],
            components: [],
            allowedMentions: NO_MENTIONS,
          });
        } catch (err) {
          log.warn(
            { err: errorMessage(err), approvalId: status.id },
            'Failed to show the outcome on a Discord approval DM'
          );
        }
      })
    );
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.ready = false;
    clearTimeout(this.retryTimer);
    const client = this.client;
    this.client = undefined;
    if (client) await client.destroy().catch(() => {});
  }

  /** The DMs sent for a still-pending request. */
  messagesFor(id: string): readonly DiscordMessageRef[] | undefined {
    return this.pending.get(id)?.messages;
  }

  private login(): void {
    const client = this.client;
    if (!client || this.stopped) return;
    client.login(this.config.bot_token).catch((err: unknown) => {
      if (this.stopped) return;
      this.loginFailures += 1;
      const delay = Math.min(
        LOGIN_RETRY_MIN_MS * 2 ** (this.loginFailures - 1),
        LOGIN_RETRY_MAX_MS
      );
      // The message only: never the token, and never the request that carried it.
      log.warn(
        { err: errorMessage(err), retryInMs: delay },
        'Discord login failed; approvals stay pending until it connects'
      );
      this.retryTimer = setTimeout(() => this.login(), delay);
      this.retryTimer.unref?.();
    });
  }

  private async flushQueue(): Promise<void> {
    const queued = [...this.queued.values()];
    this.queued.clear();
    for (const request of queued) {
      if (this.pending.has(request.id)) await this.send(request);
    }
  }

  private async send(request: HitlNotification): Promise<void> {
    const djs = this.djs;
    const client = this.client;
    if (!djs || !client) return;
    for (const userId of this.approvers) {
      const sent = await this.sendOne(djs, client, userId, request);
      const entry = this.pending.get(request.id);
      // No entry when resolved while the DM was being sent: nothing left to track.
      if (sent && entry) {
        const { message, embed } = sent;
        entry.messages.push({ userId, channelId: message.channelId, messageId: message.id });
        entry.sent.push({ message, embed });
      }
    }
  }

  /** One DM; if Discord rejects it, once more as a minimal message with the arguments attached. */
  private async sendOne(
    djs: DiscordModule,
    client: DiscordJs.Client,
    userId: string,
    request: HitlNotification
  ): Promise<{ message: SentMessage; embed: Record<string, unknown> } | undefined> {
    try {
      const payload = buildMessage(djs, request);
      return { message: await client.users.send(userId, payload), embed: embedJson(payload) };
    } catch (err) {
      log.warn(
        { err: errorMessage(err), approvalId: request.id, userId },
        'Discord rejected the approval DM; retrying with a minimal message'
      );
    }
    try {
      const payload = buildMessage(djs, request, { minimal: true });
      return { message: await client.users.send(userId, payload), embed: embedJson(payload) };
    } catch (err) {
      log.error(
        { err: errorMessage(err), approvalId: request.id, userId },
        'Failed to send Discord approval DM'
      );
      return undefined;
    }
  }

  private async onInteraction(interaction: DiscordJs.Interaction): Promise<void> {
    if (!interaction.isButton()) return;
    const match = CUSTOM_ID.exec(interaction.customId);
    if (!match) return;
    const action = match[1] as 'approve' | 'deny';
    const id = match[2];
    const userId = interaction.user.id;

    if (!this.approvers.has(userId)) {
      log.warn(
        { userId, approvalId: id, action },
        'Refused a Discord approval press from a user who is not an approver'
      );
      await this.replyEphemeral(interaction, 'Not allowed.');
      return;
    }

    // Decided, expired, cancelled, or unknown (after a restart): the press is stale. A press that
    // arrives while another is being decided is stale too. After a restart the request may still
    // be pending: the engine sends it again as a new DM, so the reply points there.
    const pending = this.pending.get(id);
    if (!pending || pending.deciding) {
      log.info(
        { userId, approvalId: id, action },
        'Discord press on an out-of-date message (request decided, or unknown after a restart)'
      );
      await this.replyEphemeral(interaction, STALE_PRESS_REPLY);
      return;
    }

    // Discord approves one call at a time (ADR-028); a plan's DM has no buttons.
    if (pending.kind === 'plan') {
      log.warn({ userId, approvalId: id, action }, 'Refused a Discord press on a plan');
      await this.replyEphemeral(interaction, 'Plans are decided on the Airlock dashboard.');
      return;
    }

    // Marked before anything is awaited: a second press now sees it.
    pending.deciding = true;
    try {
      if (action === 'approve') {
        log.info({ approvalId: id, userId }, 'Approve via Discord');
        this.approvalApi.approve(id);
      } else {
        log.info({ approvalId: id, userId }, 'Deny via Discord');
        this.approvalApi.deny(id, `Denied via Discord by user ${userId}`);
      }
    } catch (err) {
      pending.deciding = false;
      throw err;
    }
    await this.replyEphemeral(interaction, action === 'approve' ? 'Approved.' : 'Denied.');
  }

  private async replyEphemeral(
    interaction: DiscordJs.ButtonInteraction,
    content: string
  ): Promise<void> {
    const djs = this.djs;
    if (!djs) return;
    try {
      await interaction.reply({
        content,
        flags: djs.MessageFlags.Ephemeral,
        allowedMentions: NO_MENTIONS,
      });
    } catch (err) {
      log.warn({ err: errorMessage(err) }, 'Failed to reply to a Discord interaction');
    }
  }
}

/** A DM the bot sent: what is needed to edit it. */
type SentMessage = Awaited<ReturnType<DiscordJs.Client['users']['send']>>;
interface SentDm {
  message: SentMessage;
  embed: Record<string, unknown>;
}

function embedJson(payload: DiscordJs.MessageCreateOptions): Record<string, unknown> {
  const first = payload.embeds?.[0] as { toJSON(): Record<string, unknown> } | undefined;
  return first?.toJSON() ?? {};
}

function embedFrom(
  djs: DiscordModule | undefined,
  data: Record<string, unknown>
): DiscordJs.EmbedBuilder {
  if (!djs) throw new Error('Discord is not initialised');
  return new djs.EmbedBuilder(data as DiscordJs.APIEmbed);
}

const STALE_PRESS_REPLY =
  'This message is out of date. Use the newest message for this request, or the Airlock dashboard.';

const OUTCOME_LABEL = { approved: 'Approved', denied: 'Denied' } as const;

/** `Approved`, `Denied`, `Expired` or `Cancelled`; the time is the embed's timestamp. */
function outcomeFooter(result: 'approved' | 'denied' | 'timeout' | 'cancelled'): string {
  if (result === 'timeout') return 'Expired';
  if (result === 'cancelled') return 'Cancelled';
  return OUTCOME_LABEL[result];
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The DM for one request. Never carries the approval code. Every part is escaped first and then
 * fitted to Discord's limits, so nothing an agent sends can push the message over them; when
 * something is cut the embed says so, and arguments that don't fit are attached in full.
 * `minimal` is the fallback for a DM Discord rejected: names, ids and the attached arguments.
 */
export function buildMessage(
  djs: DiscordModule,
  request: HitlNotification,
  options: { minimal?: boolean } = {}
): DiscordJs.MessageCreateOptions {
  const plan = request.kind === 'plan';
  const question = request.kind === 'question';
  const title = plan
    ? 'Plan for approval'
    : question
      ? 'Question from an agent'
      : 'Approval needed';
  let shortened = false;
  const fit = (value: Fitted): string => {
    shortened ||= value.cut;
    return value.text;
  };

  const fields: Array<{ name: string; value: string; inline?: boolean }> = [
    { name: 'Agent', value: fit(inlineCode(request.agentId)), inline: true },
    { name: 'Tool', value: fit(inlineCode(request.tool)), inline: true },
  ];
  if (!options.minimal) {
    fields.push(
      { name: 'Tier', value: fit(inlineCode(request.tier ?? 'unknown')), inline: true },
      { name: 'Expires', value: expiry(request.expiresAt), inline: true }
    );
    if (request.escalated) {
      fields.push({
        name: 'Flagged',
        value: fit(codeBlock(request.escalationReason ?? 'flagged by a security check')),
      });
    }
    if (request.context?.reason) {
      fields.push({ name: "Agent's reason", value: fit(codeBlock(request.context.reason)) });
    }
  }
  // Our own id; well under the 2,048-character footer limit.
  const footer = fit(fitRendered(`Approval ${request.id}`, 200));

  const argsValue = plan ? (request.plan ?? []) : request.args;
  const json = escapeInvisible(prettyJson(argsValue));
  const shown = neutraliseBackticks(json);

  const notes: string[] = [];
  if (plan) {
    notes.push(
      `This plan covers ${request.plan?.length ?? 0} calls approved together. Discord approves ` +
        'one call at a time: decide this plan on the Airlock dashboard.'
    );
  }
  if (options.minimal) {
    notes.push(
      'Discord could not show this request in full. The arguments are attached as ' +
        'arguments.json; open the Airlock dashboard for the rest.'
    );
  }

  const used =
    title.length +
    footer.length +
    fields.reduce((n, field) => n + field.name.length + field.value.length, 0);
  const room = Math.min(DESCRIPTION_MAX, EMBED_TOTAL_MAX - EMBED_TOTAL_MARGIN - used);

  const files: DiscordJs.AttachmentBuilder[] = [];
  let argsText: string;
  const inlineArgs = `**Arguments**\n\`\`\`json\n${shown}\n\`\`\``;
  const shortenedNote =
    'Some details were shortened to fit Discord; the dashboard has them in full.';
  const fixed = [...notes, shortenedNote].join('\n\n').length + 4;
  if (!options.minimal && shown.length <= INLINE_ARGS_LIMIT && inlineArgs.length + fixed <= room) {
    argsText = inlineArgs;
  } else {
    files.push(new djs.AttachmentBuilder(Buffer.from(json, 'utf8'), { name: 'arguments.json' }));
    const header =
      `**Arguments** are too long to show here (${json.length} characters). All of them are in ` +
      'the attached arguments.json: read it before approving.';
    const previewRoom = Math.min(PREVIEW_ARGS_LIMIT, room - fixed - header.length - 30);
    if (options.minimal || previewRoom < 100) {
      argsText = header;
    } else {
      const preview = fitRendered(shown, previewRoom);
      argsText = `${header} The start:\n\`\`\`json\n${preview.text}\n\`\`\``;
    }
  }
  if (shortened) notes.push(shortenedNote);
  const description = [...notes, argsText].join('\n\n');

  const embed = new djs.EmbedBuilder()
    .setTitle(title)
    .setColor(request.escalated ? 0xe67e22 : 0x5865f2)
    .addFields(fields)
    .setDescription(description)
    .setFooter({ text: footer });

  const components: Array<DiscordJs.ActionRowBuilder<DiscordJs.ButtonBuilder>> = [];
  if (!plan) {
    const approve = new djs.ButtonBuilder()
      .setCustomId(`airlock:approve:${request.id}`)
      .setLabel(question ? 'Yes' : 'Approve')
      .setStyle(djs.ButtonStyle.Success);
    const deny = new djs.ButtonBuilder()
      .setCustomId(`airlock:deny:${request.id}`)
      .setLabel(question ? 'No' : 'Deny')
      .setStyle(djs.ButtonStyle.Danger);
    components.push(
      new djs.ActionRowBuilder<DiscordJs.ButtonBuilder>().addComponents(approve, deny)
    );
  }

  return {
    embeds: [embed],
    components,
    ...(files.length > 0 ? { files } : {}),
    allowedMentions: NO_MENTIONS,
  };
}

function prettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? 'null';
  } catch {
    return '"[arguments could not be shown]"';
  }
}

/**
 * Characters that render invisibly or reorder text (zero-width, bidi controls, tag characters,
 * variation selectors) become JSON \u escapes. In JSON output they can only sit inside strings,
 * where the escape decodes to the same value, so the text stays valid, equivalent JSON.
 */
const INVISIBLE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x7f, 0x9f], // DEL and C1 controls
  [0xad, 0xad], // soft hyphen
  [0x34f, 0x34f], // combining grapheme joiner
  [0x61c, 0x61c], // Arabic letter mark
  [0x115f, 0x1160], // Hangul fillers
  [0x17b4, 0x17b5], // Khmer inherent vowels
  [0x180b, 0x180f], // Mongolian variation selectors
  [0x200b, 0x200f], // zero-width characters, LRM/RLM
  [0x2028, 0x202e], // line/paragraph separators, bidi embeddings and overrides
  [0x2060, 0x206f], // word joiner, invisible operators, bidi isolates
  [0x3164, 0x3164], // Hangul filler
  [0xfe00, 0xfe0f], // variation selectors
  [0xfeff, 0xfeff], // zero-width no-break space
  [0xffa0, 0xffa0], // halfwidth Hangul filler
  [0xfff0, 0xfffb], // specials, interlinear annotation
  [0xe0000, 0xe01ef], // tag characters, variation selectors supplement
];

function isInvisible(codePoint: number): boolean {
  return INVISIBLE_RANGES.some(([lo, hi]) => codePoint >= lo && codePoint <= hi);
}

function escapeInvisible(text: string): string {
  let out = '';
  for (const ch of text) {
    if (!isInvisible(ch.codePointAt(0) ?? 0)) {
      out += ch;
      continue;
    }
    for (let i = 0; i < ch.length; i++) {
      out += `\\u${ch.charCodeAt(i).toString(16).padStart(4, '0')}`;
    }
  }
  return out;
}

/** A zero-width space after each backtick that precedes another: no run can form a fence. */
function neutraliseBackticks(text: string): string {
  return text.replace(/`(?=`)/g, '`\u200b');
}

interface Fitted {
  text: string;
  cut: boolean;
}

/** Cut already-rendered text to `max` characters (ellipsis included), never splitting a pair. */
function fitRendered(rendered: string, max: number): Fitted {
  if (rendered.length <= max) return { text: rendered, cut: false };
  let end = max - 1;
  if (/[\ud800-\udbff]/.test(rendered.charAt(end - 1))) end -= 1;
  return { text: `${rendered.slice(0, end)}\u2026`, cut: true };
}

/** A code block field value: escaped and neutralised first, then fitted to 1,024 characters. */
function codeBlock(text: string): Fitted {
  const fence = '```';
  const body = fitRendered(
    neutraliseBackticks(escapeInvisible(text)),
    FIELD_VALUE_MAX - 2 * (fence.length + 1)
  );
  return { text: `${fence}\n${body.text}\n${fence}`, cut: body.cut };
}

/** Inline code that nothing inside can close: backticks become a look-alike, lines are joined. */
function inlineCode(text: string): Fitted {
  const clean = escapeInvisible(text)
    .replace(/`/g, '\u02cb')
    .replace(/[\r\n]+/g, ' ');
  if (clean.length === 0) return { text: '(none)', cut: false };
  const body = fitRendered(clean, INLINE_VALUE_MAX - 2);
  return { text: `\`${body.text}\``, cut: body.cut };
}

function expiry(expiresAt: string | undefined): string {
  if (!expiresAt) return 'Never';
  const ms = Date.parse(expiresAt);
  if (Number.isNaN(ms)) return inlineCode(expiresAt).text;
  const seconds = Math.floor(ms / 1000);
  return `<t:${seconds}:R> (<t:${seconds}:t>)`;
}
