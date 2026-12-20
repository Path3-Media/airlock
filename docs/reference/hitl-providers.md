# HITL Providers

Airlock supports several approval backends. Configure one in the `approvals.provider` block.

## stdio

Prints approval requests to stderr and reads responses from stdin. Simplest option for local dev and testing.

```yaml
approvals:
  provider:
    type: stdio
  timeout_ms: 300000
```

## TUI

Terminal UI rendered on stderr via `/dev/tty`. Navigate with `j/k`, approve with `a`, deny with `d`. Supports multiple pending requests simultaneously.

```yaml
approvals:
  provider:
    type: tui
  timeout_ms: 300000
```

## Dashboard

Browser UI with live SSE updates, syntax-highlighted argument inspection,
keyboard shortcuts, browser notifications, and optional sound alerts. In
combined mode it is served from the Airlock process as an approval provider. In
split deployments, run `airlock dashboard` as a standalone admin UI that talks
to the gateway management API. See [Dashboard guide](/guides/dashboard) for
details.

```yaml
approvals:
  provider:
    type: dashboard
    host: 127.0.0.1
    port: 4112
  timeout_ms: 300000
```

`host` defaults to `127.0.0.1`. For container deployments where a reverse proxy
needs to reach the dashboard port, set `host: 0.0.0.0` and protect that route at
the proxy layer.

## macOS dialog

Native approve/deny popup via `osascript`. Best for local dev on Mac — the dialog appears even when the terminal is in the background.

```yaml
approvals:
  provider:
    type: macos
  timeout_ms: 300000
```

For a richer experience, see the [macOS Companion app](https://github.com/airlock-dev/airlock/releases/latest) — a native Swift menu bar app that connects to the mobile management API stream with notifications, approval history, live countdown timers, snapshot reconciliation, and auto-reconnect.

## iOS companion

Native APNs notifications for the Airlock iOS companion app. The iPhone registers
its APNs token through the mobile management API, and this provider sends each
approval request to all active registered devices.

```yaml
approvals:
  provider:
    - type: dashboard
    - type: ios
      team_id: ${APPLE_TEAM_ID}
      key_id: ${APNS_KEY_ID}
      key_path: /config/AuthKey_XXXXXXXXXX.p8
      bundle_id: bot.airlock.companion
      production: true
      interruption_level: time-sensitive
```

The phone must be able to call the Airlock management API when a notification
action is tapped. For private deployments, Tailscale is a good fit: APNs delivers
the notification, then the iOS app posts the decision back to the VPS over the
tailnet.

When an approval is approved, denied, cancelled, or times out, Airlock sends a
silent `approval_resolved` APNs update. The iOS companion matches its approval ID
or code against delivered notification payloads and removes the matching system
notification identifiers. It also fetches the current pending queue to clean up
other stale approvals and refresh the badge. Successful pending-queue syncs on
launch, resume, and refresh perform the same reconciliation, even if history or
activity cannot be loaded. Failed queue fetches do not clear unrelated notifications.

Cleanup is best effort: [Apple may delay, throttle, or discard background pushes](https://developer.apple.com/documentation/usernotifications/pushing-background-updates-to-your-app),
including after force quit. APNs collapse IDs do not recall delivered alerts.
An old notification action checks the pending queue before submitting; the server
also rejects already-resolved approvals before changing a decision or remembered
permissions. Device validation steps are in the
[iOS companion QA checklist](https://github.com/airlock-dev/airlock/blob/main/ios-companion/README.md#notification-cleanup-qa).

## Telegram bot

Long-polls for replies. The bot sends approval requests to the configured chat and waits for `approve <code>` or `deny <code>` replies.

```yaml
approvals:
  provider:
    type: telegram
    bot_token: ${TELEGRAM_BOT_TOKEN}
    chat_id: ${TELEGRAM_CHAT_ID}
  timeout_ms: 300000
  batch_window_ms: 10000
```

## Discord bot

Sends each approval request as a direct message from your Discord bot to every user in
`approver_ids`, with **Approve** and **Deny** buttons. Only those users can decide: a press from
anyone else gets "Not allowed." and is logged as a warning. The bot connects out to Discord's
gateway, so Airlock needs no public URL or interactions endpoint.

```yaml
approvals:
  provider:
    type: discord
    bot_token: ${DISCORD_APPROVALS_BOT_TOKEN}
    approver_ids:
      - '123456789012345678' # your Discord user id (Developer Mode > Copy User ID)
  timeout_ms: 300000
```

Setup:

1. Create an application in the [Discord Developer Portal](https://discord.com/developers/applications),
   add a bot, and copy its token. The bot needs no privileged intents.
2. Invite it to a server you share with each approver, so it can open a DM with them.
   Approvers must allow direct messages from that server's members.
3. List each approver's numeric user id in `approver_ids`.

Each message shows the agent, tool, tier, expiry and the full arguments as JSON. Arguments too
long for a Discord embed are attached as `arguments.json`, with the start shown inline. The text
is rendered inert: no message the bot sends can ping anyone (`allowed_mentions` is empty),
arguments sit in a code block that their contents cannot close, and invisible or
direction-changing characters are shown as `\uXXXX` escapes. The approval code is never sent to
Discord; buttons carry the request id.

Every part of the message is fitted to Discord's embed limits after escaping; anything cut is
marked, and the message says the dashboard has it in full. If Discord still rejects a DM, it is
sent once more as a minimal message (agent, tool, request id, buttons) with the arguments
attached.

Discord approves one call at a time. A plan (several calls approved together) is sent for
information only, without buttons, and must be decided on the dashboard.

If Discord is unreachable, Airlock keeps serving: login is retried with backoff (5 seconds,
doubling to 5 minutes), requests stay pending for your other providers, and requests still
pending when the bot connects are sent then.

When a request is decided, expires or is cancelled, each DM sent for it is edited: the buttons
go, the footer says `Approved`, `Denied`, `Expired` or `Cancelled`, and the message carries the
time of the outcome, which Discord shows in each reader's own time zone. Requests still pending
when Airlock restarts are sent again as new DMs; the old DMs keep their buttons. A press on a
button whose request is decided, or on an old DM from before a restart, replies "This message
is out of date. Use the newest message for this request, or the Airlock dashboard." and changes
nothing. Denials are recorded with the approver's Discord user id as the reason.

## Slack webhook

Sends approval requests via an incoming webhook. Fire-and-forget — pair with slash commands or a separate integration for approvals.

```yaml
approvals:
  provider:
    type: slack
    webhook_url: ${SLACK_WEBHOOK_URL}
  timeout_ms: 300000
  batch_window_ms: 10000
```

## Generic webhook

POSTs `{requests, text}` JSON to a URL. Configurable headers. Use for custom integrations.

```yaml
approvals:
  provider:
    type: webhook
    url: https://hooks.example.com/airlock
    headers:
      Authorization: 'Bearer ${WEBHOOK_SECRET}'
  timeout_ms: 300000
```

## OpenClaw

WebSocket RPC to the OpenClaw gateway. Approval requests are routed into your chat session. See [OpenClaw Setup](/guides/openclaw) for the full walkthrough.

```yaml
approvals:
  provider:
    type: openclaw
    gateway_url: ws://localhost:18789
    token: ${OPENCLAW_TOKEN}
    session_key: 'agent:main:telegram:channel:YOUR_CHAT_ID'
  timeout_ms: 300000
```

## Common options

These options work with all providers:

| Option                  | Description                                                                                                                 | Default               |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| `timeout_ms`            | How long to wait for approval before auto-denying                                                                           | `300000` (5 min)      |
| `batch_window_ms`       | Group requests within this window into one notification with approve all                                                    | `250`                 |
| `mode`                  | `sync` holds the call open; `async` returns "pending" and the agent retries                                                 | `sync`                |
| `denial_memory_ms`      | Async mode: how long a denial is remembered so the agent's retries get it back without re-prompting (`0` = off)             | `300000` (5 min)      |
| `max_pending_per_agent` | Most approvals one agent may have pending at once; a new request past it is refused, while a retry of a pending call is not | unset (no cap)        |
| `grants.*`              | Grant durations: `default_duration_ms`, `max_duration_ms`, `plan_ttl_ms`, `async_ttl_ms`                                    | 15m / 24h / 30m / 30m |

See [Reducing approval fatigue](/concepts/approvals-and-audit#reducing-approval-fatigue).

## Recommendation

- Use `stdio` or `tui` for local dev
- Use `dashboard` when you want a browser-based approval queue
- Use `macos` (or the Companion app) for native Mac notifications
- Use Telegram, Discord or OpenClaw for interactive approval from an existing chat
- Use Slack or a generic webhook for notifications, paired with a slash command or another decision route
