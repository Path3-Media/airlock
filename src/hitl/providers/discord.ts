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
/** Longest argument JSON shown inline; Discord caps an embed description at 4096 characters. */
const INLINE_ARGS_LIMIT = 3_500;
const PREVIEW_ARGS_LIMIT = 1_000;
const FIELD_TEXT_LIMIT = 900;
const INLINE_VALUE_LIMIT = 200;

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
  /** Requests notified and not yet resolved, with the DMs sent for each. */
  private readonly pending = new Map<string, DiscordMessageRef[]>();
  /** Requests notified while the bot was not connected; sent once it is. */
  private readonly queued = new Map<string, HitlNotification>();

  constructor(
    private config: DiscordConfig,
    private approvalApi: ApprovalApi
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
      if (!this.pending.has(request.id)) this.pending.set(request.id, []);
      if (!this.ready) {
        this.queued.set(request.id, request);
        continue;
      }
      await this.send(request);
    }
  }

  updateApprovalStatus(status: {
    id: string;
    code: string;
    result: 'approved' | 'denied' | 'timeout' | 'cancelled';
    badgeCount: number;
  }): Promise<void> {
    this.queued.delete(status.id);
    // The DMs sent for this request (this.pending.get(status.id)) are where a follow-up can show
    // the outcome; for now they are just forgotten.
    this.pending.delete(status.id);
    return Promise.resolve();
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
    return this.pending.get(id);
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
      try {
        const message = await client.users.send(userId, buildMessage(djs, request));
        // Resolved while this DM was being sent: nothing left to track.
        this.pending
          .get(request.id)
          ?.push({ userId, channelId: message.channelId, messageId: message.id });
      } catch (err) {
        log.error(
          { err: errorMessage(err), approvalId: request.id, userId },
          'Failed to send Discord approval DM'
        );
      }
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

    if (!this.pending.has(id)) {
      log.info({ userId, approvalId: id, action }, 'Discord press on a request no longer pending');
      await this.replyEphemeral(interaction, 'This request is no longer pending.');
      return;
    }

    if (action === 'approve') {
      log.info({ approvalId: id, userId }, 'Approve via Discord');
      this.approvalApi.approve(id);
    } else {
      log.info({ approvalId: id, userId }, 'Deny via Discord');
      this.approvalApi.deny(id, `Denied via Discord by user ${userId}`);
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

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The DM for one request. Never carries the approval code. */
export function buildMessage(
  djs: DiscordModule,
  request: HitlNotification
): DiscordJs.MessageCreateOptions {
  const question = request.kind === 'question';
  const title =
    request.kind === 'plan'
      ? 'Approve plan?'
      : question
        ? 'Question from an agent'
        : 'Approval needed';

  const embed = new djs.EmbedBuilder()
    .setTitle(title)
    .setColor(request.escalated ? 0xe67e22 : 0x5865f2)
    .addFields(
      { name: 'Agent', value: inlineCode(request.agentId), inline: true },
      { name: 'Tool', value: inlineCode(request.tool), inline: true },
      { name: 'Tier', value: request.tier ?? 'unknown', inline: true },
      { name: 'Expires', value: expiry(request.expiresAt), inline: true }
    )
    .setFooter({ text: `Approval ${request.id}` });

  if (request.escalated) {
    embed.addFields({
      name: 'Flagged',
      value: codeBlock(request.escalationReason ?? 'flagged by a security check'),
    });
  }
  if (request.context?.reason) {
    embed.addFields({ name: "Agent's reason", value: codeBlock(request.context.reason) });
  }

  const argsValue = request.kind === 'plan' ? (request.plan ?? []) : request.args;
  const json = escapeInvisible(prettyJson(argsValue));
  const shown = neutraliseBackticks(json);
  const files: DiscordJs.AttachmentBuilder[] = [];
  if (shown.length <= INLINE_ARGS_LIMIT) {
    embed.setDescription(`**Arguments**\n\`\`\`json\n${shown}\n\`\`\``);
  } else {
    files.push(new djs.AttachmentBuilder(Buffer.from(json, 'utf8'), { name: 'arguments.json' }));
    embed.setDescription(
      `**Arguments** are too long to show here (${json.length} characters). All of them are in ` +
        'the attached arguments.json: read it before approving. The start:\n' +
        `\`\`\`json\n${neutraliseBackticks(cut(json, PREVIEW_ARGS_LIMIT))}\n\`\`\``
    );
  }

  const approve = new djs.ButtonBuilder()
    .setCustomId(`airlock:approve:${request.id}`)
    .setLabel(question ? 'Yes' : 'Approve')
    .setStyle(djs.ButtonStyle.Success);
  const deny = new djs.ButtonBuilder()
    .setCustomId(`airlock:deny:${request.id}`)
    .setLabel(question ? 'No' : 'Deny')
    .setStyle(djs.ButtonStyle.Danger);
  const row = new djs.ActionRowBuilder<DiscordJs.ButtonBuilder>().addComponents(approve, deny);

  return {
    embeds: [embed],
    components: [row],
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

function codeBlock(text: string): string {
  return `\`\`\`\n${neutraliseBackticks(escapeInvisible(cut(text, FIELD_TEXT_LIMIT)))}\n\`\`\``;
}

/** Inline code that nothing inside can close: backticks become a look-alike, lines are joined. */
function inlineCode(text: string): string {
  const clean = escapeInvisible(cut(text, INLINE_VALUE_LIMIT))
    .replace(/`/g, '\u02cb')
    .replace(/[\r\n]+/g, ' ');
  return clean.length > 0 ? `\`${clean}\`` : '(none)';
}

function cut(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = limit;
  // Don't split a surrogate pair.
  if (/[\ud800-\udbff]/.test(text.charAt(end - 1))) end -= 1;
  return `${text.slice(0, end)}…`;
}

function expiry(expiresAt: string | undefined): string {
  if (!expiresAt) return 'Never';
  const ms = Date.parse(expiresAt);
  if (Number.isNaN(ms)) return inlineCode(expiresAt);
  const seconds = Math.floor(ms / 1000);
  return `<t:${seconds}:R> (<t:${seconds}:t>)`;
}
