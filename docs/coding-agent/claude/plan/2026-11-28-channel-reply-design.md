# Two ways to reply: screen typing or the official channel

Status: design, for review. Target: 1.0.0 rc.17, off by default.

## Why

Replies from the glasses are typed into Claude's prompt box after reading the terminal screen. That works, but it
depends on what Claude's UI looks like, and every Claude Code update can break it (see KI-2 in the roadmap).
Claude Code has an official way to push a message into a running session: a **channel**, an MCP server that declares
the `claude/channel` capability and sends `notifications/claude/channel`. The message reaches Claude as a normal user
turn, with no screen reading. Some accounts cannot use it (an organisation can block channels; ServiceNow's does), so
the screen route stays, and the wearer picks between them in the phone app.

## What the spike showed (2026-11-28, `~/Desktop/rokid/channel-spike`)

- A stdio MCP server that declares `experimental: { "claude/channel": {} }` and sends one
  `notifications/claude/channel` was loaded with `--dangerously-load-development-channels server:spike`.
- In an interactive session on a personal Claude Pro account the message arrived as a user turn and Claude answered it.
- `claude -p` (headless) ignored the push. Channels need the interactive session, which is what `rk claude` runs.
- Claude shows a warning screen the first time the development flag is used, and a banner "Channels (experimental)
  messages from server:... inject directly in this session". The launcher has to get past the warning.
- On the ServiceNow account the organisation blocked channels (the earlier spike result).

## Goals and non-goals

- Goal: a "Reply method" setting, **Screen** (default) or **Official channel**, toggled on the phone.
- Goal: in channel mode a voice reply never touches the typist or the screen probe.
- Goal: when the channel is not available, say so and fall back to Screen. Never type blindly, never drop a reply.
- Non-goal: Remote Control (`--remote-control`). It hands the session to claude.ai; there is no local interface to
  send a reply through.
- Non-goal: approvals and questions. They stay on the hook route that works today.
- Non-goal: Codex. Codex has no channel; its replies stay as they are.
- Non-goal: a plain `--channels` approved-plugin route. Not available to us; revisit when a channel can be published.

## Design

### 1. Setting

`replyMethod: "screen" | "channel"` joins `PhoneSettings` (`computer/src/phone-settings.ts`) and its wire form in
`protocol-v2.ts`, with the same parse-or-drop rule as the other fields: an unknown value is dropped and the old value
stays. Default `screen`. The phone keeps it in its settings screen (a two-option row with a one-line explanation:
"Channel needs Claude Code's channels feature on your account") and sends it with `settings_sync`.

The setting is read when `rk claude` starts a session, because the channel server is a child of Claude and is chosen on
its command line. Changing it mid-session applies to the next `rk claude`; the phone says so under the row.

### 2. The channel server

A small stdio MCP server, `computer/src/launcher/channel-server.ts`, built with the computer package (no new
dependencies; it speaks the few JSON-RPC methods the spike used: `initialize`, `tools/list`, `ping`, plus the
notification). It declares `claude/channel`, and gives `instructions` that say a channel message is a message the
wearer typed, to be answered like any prompt.

It does not talk to the phone. It connects back to the launcher over the launcher's existing local socket (the one the
hub already uses to reach `rk claude`, same user, same permissions), authenticates with a random per-session token the
launcher puts in the server's environment, and waits for `reply` frames. On a frame it sends one
`notifications/claude/channel` with the text.

### 3. Launcher

When `replyMethod` is `channel`, `rk claude` adds `--mcp-config <generated file>` and
`--dangerously-load-development-channels server:rokid-reply` to Claude's arguments, and accepts the development-channel
warning screen once. The generated config file lives in the session's state directory, mode 0600, and is removed on
exit. The launcher reports to the hub whether the server connected within 10 s: `channel_ready` or
`channel_unavailable` with a reason class (`not_connected`, `blocked_banner`, `spawn_failed`).

The warning-screen handling is the one part that reads the screen. It runs once at start, matches Claude's own
wording, and if it does not see the screen it does nothing; the channel is then simply not ready and the session runs on
Screen.

### 4. Routing a reply

In `LauncherHub`, before a follow-up reaches the typist:

1. `replyMethod` is `screen`, or the session's channel is not ready: today's path, unchanged.
2. Otherwise: a `reply` frame to the channel server, with the existing command id, as soon as the route is chosen.
   The session does not have to be idle: a reply sent mid-turn behaves like text typed into Claude's prompt box, and
   Claude Code's own queue takes it between tool calls. It still waits (up to `readyWaitMs`, from its arrival, then
   `busy`) while a dialog is open or announced, a command is in flight, or a held Stop is taken as before.
3. Replies for one session are delivered strictly first-in-first-out through a per-session promise chain; a reply that
   fails, times out or is cancelled does not block the ones behind it. The idle latch a push leaves does not hold the
   next reply. The whole job, a Screen fallback included, keeps its place in line; at most 20 replies per session are
   outstanding (more fail `busy` at once), and a reply whose wait ran out while in line is refused unsent. A fresh
   launcher screen report of a dialog also holds a reply, and so does a reply given to a held Stop, until Claude is
   seen at work again. A reply that arrives while others wait in line joins the line even if the channel has gone away
   meanwhile, and judges its route at its own turn, so a Screen fallback never overtakes an earlier reply.
   Known limit: the guard after a reply given to a held Stop expires after 10 s (`STOP_CONSUME_MS`) when Claude is
   never seen at work, so a reply queued behind it may then go out early; it fails safe (Claude queues or ignores it).

The screen probe's draft check does not apply in channel mode, because nothing is typed into the box. The dialog gate
stays, because an injected message should not arrive in the middle of a permission dialog. Whether Claude Code really
queues a channel message mid-turn is verified on device (check C1, rc.18): a reply sent during a running turn is accepted at once and Claude takes it in order once the turn ends.

The result goes back as the same `ok` / `not_sent` frames the typist uses, so the phone and glasses code does not
change. `channel_unavailable` after a reply was chosen routes that one reply through Screen and logs
`reply_route_fallback`; the phone shows "Channel unavailable, used screen" once.

### 5. Logging

Single logger, as elsewhere. New lines: `channel_start`, `channel_ready`, `channel_unavailable reason=…`,
`reply_route route=channel|screen`, `reply_route_fallback`. Counts and classes only; never message text.

### 6. Safety

- Only an authenticated phone reaches the hub, and only the launcher's own socket reaches the channel server. The
  token is per session and never logged.
- A channel message is user input to Claude by design. The server relays only text that the hub's reply command
  carried, size-capped like today's 16 KiB paste; it adds no instructions of its own beyond the fixed `instructions`
  string.
- Nothing in the project's `.mcp.json` changes. The config is passed with `--mcp-config` for that session only.

## Tests

- Setting: parse, default, unknown value dropped, round trip over `settings_sync`.
- Channel server: the JSON-RPC handshake, the notification, rejects a wrong token, ignores frames before the handshake.
- Router: the matrix of `replyMethod` × channel ready/unavailable × session state; a fallback never types over a
  dialog; one reply is sent once. Each branch has a mutation check (remove the branch, a test fails).
- Launcher: the argument list with and without the setting; the config file is mode 0600 and removed on exit; the
  warning screen is accepted once and only when seen.
- Phone: the row, the default, the "next session" note.

## Device checks

- **C1:** channel reply while Claude is idle, while a turn runs, and at a permission dialog. Record what Claude does
  with each; the gate may need to tighten.
- **C2:** the warning screen is accepted without a keystroke from the wearer, on a fresh machine.
- **C3:** on the ServiceNow account the session starts, the banner or silence is classified `channel_unavailable`,
  and the reply goes through Screen.
- **C4:** toggle on the phone, start `rk claude`, reply from the glasses on the personal account.

## Open questions

1. Can the development-channel warning be skipped by a setting instead of reading it? (Looked for none; the launcher
   handles the screen until one is found.)
2. Does a channel message wait behind a running turn? (C1.)
3. Can channels answer permission dialogs? Assumed no; those stay on hooks.
4. Does the development flag keep working in later Claude Code versions? It is an experimental feature, so the
   Screen route stays the default and the fallback.

## Order of work

1. Setting and wire field (computer + phone row), with tests.
2. Channel server and its tests.
3. Launcher arguments, config file, warning-screen handling.
4. Router and fallback, logging.
5. Device checks C1 to C4, then rc.17.
