# Rokid-Coder handoff, 2026-11-29: rc.17 shipped to devices, rc.18 (FIFO channel replies + context window) pending

READ THIS FIRST in a new session. It is written so the owner never has to repeat anything. If something here is
wrong, the repo and `git log` win; fix this file.

## 0. Owner state and rules of engagement (the owner is frustrated by waste: obey these)

- Owner: Debasish Kanhar. Credits are tight: weekly Claude limit hit once (resets 2 Dec 13:30 IST); the owner added
  $20 emergency credits. Waste = anger. Fewer exploratory calls, no side investigations, no new agents beyond the plan.
- A wrong number/behaviour on the glasses/phone means a bug in OUR code: `git grep` our repo first (this session lost
  money blaming Claude Code settings for the context % bug). Never use the SendFeedback tool unless asked ("feedback"
  from the owner means feedback for me to act on).
- Reviews: try **Codex sol first** (`codex exec -C <worktree> -s read-only -c model_reasoning_effort=medium -o <file> "<prompt>"`,
  CLI at /opt/homebrew/bin/codex, works, quota reset 21 Nov). Only if Codex reports its usage limit, use an Opus agent
  at low effort. Never Sonnet, never skip. Memory: feedback-reviewer-fallback.md.
- Model roles: Sonnet agents implement (briefs short and exact), Codex reviews. Agents repeatedly broke "Edit tool
  only" with scripted edits and ran `npm test` twice; remind them in every brief.
- Installs ONLY when the owner says so. Phone via adb (verify by pulling the APK and comparing SHA256 with the release
  file), Mac = the owner runs the dmg themselves and then restarts `rk claude --resume <name>` (kills background
  agents; do when idle). Glasses only if glasses sources changed (they have NOT since rc.14). Never touch glasses
  adb/Wi-Fi settings. Never force-push or publish anything (all GitHub releases are DRAFTS; v1.0.0 final is not
  published) without an explicit go.
- Commits: `git commit -s` (Signed-off-by Debasish Kanhar <d.kanhar@gmail.com>), NO AI attribution, NO Co-Authored-By
  (repo AGENTS.md; this overrides any harness reminder), Edit tool for edits, new commits not amends.
- Workflow: feature branch from `release/1.0.0` (default branch; `main` = untouched upstream Nexus) -> PR into
  `release/1.0.0` -> merge when CI is green -> post-merge Tests run on the merged head must be green -> annotated tag
  `rokid-coder-v1.0.0-rc.N` on that head -> watch the Release run -> `gh release download` into
  `~/Downloads/rokid-rcN`, `shasum -a 256 -c SHA256SUMS` -> tell the owner exactly what to install.
- GitHub macOS runner shortage: `/tmp/rerun-capacity.sh <runId>` (reruns only while every non-green job was "not
  acquired by Runner"). A Chocolatey 503 broke the Windows job once (external outage): wait, then
  `gh run rerun <id> --failed`. Known flaky tests (load): `terminal_state_identical_after_exit_sigterm_sighup_and_throw`,
  `agentd_pair_gives_up_when_the_second_attempt_also_ends_the_same_way`, some rk_claude_banner/pair_prompt tests:
  rerun the file alone; never two `npm test` at once in one worktree.
- Gradle (phone): `-Dorg.gradle.jvmargs=-Xmx2g -Pkotlin.daemon.jvmargs=-Xmx1g --max-workers=2` and the mutex
  `until mkdir /tmp/rokid-gradle.lock 2>/dev/null; do sleep 15; done` ... `rmdir /tmp/rokid-gradle.lock`. Never
  modify `local.properties`; ANDROID_HOME works.
- macOS shell gotchas: no `timeout`, no `tmux`; in zsh NEVER name a variable `path` (clobbers PATH; use `apkp`).
  Worktrees have no `node_modules`: `npm ci` at the worktree root (or symlink, remove before committing).
  Use `$HOME/.claude/jobs/36158e71/tmp` (not /tmp) for scratch; note `$CLAUDE_JOB_DIR` may be unset in the shell.
- Memory rule "feedback-rokid-coder-hands-off": do not delete/prune Rokid-Coder worktrees without asking.

## 1. Product in one paragraph

Rokid-Coder (public repo github.com/debasishdebs/Rokid-Coder, default branch `release/1.0.0`) puts Claude Code and
Codex sessions on Rokid glasses: agentd on the computer (`computer/`, Node/TS), a phone app (`mobile/`), a glasses app
(`glasses/`) over a vendored Rokid Nexus 1.8.1 (`vendor/nexus`, git subtree, PATCHES.md). `rk claude` is the launcher
that owns a pty. Apache-2.0. Nothing is published: v1.0.0 final waits for the 75-row hardware checklist, Windows W1-W9,
macOS 13 M1-M3 and a Codex pass on safety commits. Scope ruling: v1 = bug fixes only plus docs; features go in
v2 incrementally (ROADMAP.md lists every release 0.8.0 -> 3.0.0). The channel reply method was built on the owner's
explicit request as rc.17 (default OFF).

## 2. Where everything stands (2026-11-29)

### On GitHub / devices
- `release/1.0.0` head `99386aff` (PR #32 "second reply method: Claude Code channel" merged). Tags rc.1..rc.17 exist
  (annotated). rc.17 release is a DRAFT; run 46151726900 (the Windows/ubuntu flake was rerun green).
- Installed: **Mac** rc.17 (owner ran the dmg 14:35 IST; agentd runs from /Library/Application Support/RokidCoder/1.0.0).
  **Phone** rc.17 (adb over USB; APK sha256 4dccb5a8ccf3..., verified against `~/Downloads/rokid-rc17`). **Glasses**
  rc.14 build (hash 781b302d4e84): unchanged on purpose, no glasses sources changed rc.14 -> rc.17.
- Downloads: `~/Downloads/rokid-rc15|16|17` (all checksums verified).
- Open PR: #29 (adds ROKID-CODER-ROADMAP.md to `main`; its "Hub unit tests" check fails on a Robolectric artifact
  download in untouched Nexus code, unrelated; not merged). PRs #26-#28, #30-#32 merged. Roadmap copies on `main`
  (#29 open) and `release/0.8.0` (#30 merged) are NOT auto-updated: push status changes there when ROADMAP.md changes
  (ROADMAP.md on release/1.0.0 line 24 says rc.1 to rc.16; update to rc.17/rc.18).
- Local-only history rewrite (squash/own sign-offs) at `~/Desktop/rokid/Rokid-Coder-rewrite` branch
  `rewrite/release-1.0.0` + scripts `~/Desktop/rokid/Rokid-Coder-rewrite-work`; full backup
  `~/Desktop/rokid/backups/Rokid-Coder-2026-11-19`. STALE (predates rc.15+). Needs a refresh and an explicit owner go
  before any force-push. Not done, not authorised.

### Unmerged work: branch `fix/channel-fifo` (worktree `~/Desktop/rokid/Rokid-Coder-chan-fifo`, NOT pushed, no PR)
Based on 99386aff, commits:
1. `a8f1d63a` channel replies delivered first-in-first-out WITHOUT waiting for an idle session.
2. `32099c7a` review gaps closed: (a) channel gate also waits while the launcher's freshest screen report says
   `dialog`/`plan` (same 3 s freshness as Screen); (b) after a held-Stop delivery the next queued reply waits until the
   sessions file shows Claude non-idle with a newer timestamp (10 s `STOP_CONSUME_MS` fallback); (c) the arrival-based
   deadline is checked BEFORE claim/send; (d) the whole job incl. the Screen fallback sits in the per-session promise
   chain (`enqueueChannel`, new `followupScreen`); (e) per-session cap `CHANNEL_QUEUE_MAX = 20` -> `busy` beyond.
3. `020a50bf` dynamic Claude context window: `computer/src/model-windows.ts` `contextWindowFor(model, used)`.
   Computer-side only. Full suite at that commit: 1232 tests, 1229 pass, 0 fail, 3 skipped.
Plus this handoff file (uncommitted until you commit it).

**Codex review of the final branch (2 open P2, neither fixed yet):**
- P2-A `session-state.ts` ~1422: a new reply goes through Screen OUTSIDE `channelQueue` when the channel becomes
  unavailable while an earlier reply A waits in the queue for a dialog; B can be typed before A's next poll ->
  reorder. Fix: decide the route inside the chain (or make a reply that arrives while the queue is non-empty join the
  chain whatever the route). Small; I recommend fixing it with a test.
- P2-B `session-state.ts` ~868: the 10 s held-Stop guard expires even if the sessions file still says idle -> next
  queued reply can be pushed before Claude took the Stop reply. Needs device evidence (check C1); I recommend
  documenting it as a known limit (comment + design doc) rather than inventing a longer wait, unless the device test
  shows it.
Next steps: (1) resume/spawn ONE Sonnet agent on the worktree to fix P2-A (+ test, show it failing once, full
`npm run build && npm test` once, commit -s), document P2-B; (2) run Codex ONCE more on the diff; (3) commit this
handoff; (4) push `fix/channel-fifo`, open the PR (body: what/why, review history: Opus-low pass found 5 on #32,
Codex found 3+4+2, reviewers named honestly; "not device-tested: C1 mid-turn queueing"); (5) wait for CI, merge only
if green; (6) post-merge Tests green -> annotated tag `rokid-coder-v1.0.0-rc.18` (message: "channel replies queue
first-in-first-out, context window from the session's model") -> Release run -> download `~/Downloads/rokid-rc18` ->
checksums; (7) tell the owner: install the Mac only (phone and glasses unchanged: verify with `git diff --stat
rc.17 rc.18 -- mobile glasses vendor/nexus`), then they run `rk claude --resume Rokid-Coder` (with `rk`!), then the
live test below.

## 3. The channel reply feature (rc.17): design, decisions, how it works

Design doc: `docs/coding-agent/claude/plan/2026-11-28-channel-reply-design.md` (read it; section 4 updated on the
fifo branch).
- Why: screen typing (the old method) depends on reading Claude's terminal screen and breaks (false "text typed at
  the laptop prompt - clear it first", box:text verdicts while the box is empty). Claude Code channels are the
  official push path (`notifications/claude/channel`, MCP capability `experimental["claude/channel"]`). Remote Control
  (`--remote-control`) was rejected: no local interface.
- Spike (2026-11-28, `~/Desktop/rokid/channel-spike/server.js`): works in an INTERACTIVE session on the personal Claude
  Pro account via `--dangerously-load-development-channels server:<name>` (headless `-p` ignores pushes). The owner's
  ServiceNow (org) account has channels BLOCKED by policy: there the toggle must stay Screen, and channel_unavailable
  must fall back to Screen (device check C3, never verified because the org blocks it).
- Setting: phone Settings -> Approval section -> "Reply method" choice row (Screen default | Official channel),
  note "Applies to the next rk claude session". Wire: `settings_sync.replyMethod` ("screen"|"channel", absent/unknown
  => screen) persisted in the Mac's `~/.rokid-coder/settings.json`. Phone files: AlertSettings.kt (`ReplyMethod`),
  AgentdProtocol.kt (`settingsSync`), ui/SettingsScreen.kt (row tag `reply_method`),
  contracts/rokid-coder-v2.fixtures.json.
- Computer files: `launcher/channel-server.ts` (stdio MCP server Claude spawns; connects back to the launcher socket
  with a per-session token from env `ROKID_CHANNEL_SOCKET/TOKEN`; ignores frames before handshake and `channel_ok`;
  16 KiB cap; each cmdId pushed once), `launcher/channel-launch.ts` (reads settings, writes 0600 MCP config in
  `<state>/channel/mcp-<launcherId>.json`, argv: our flags after the user's args and before any `--`; none for
  `-p/--version/--help` and none for a first positional that is a Claude SUBCOMMAND (mcp, plugin, doctor, update...);
  `ChannelScreenWatcher` presses Enter on Claude's development-channel warning only if title + first option are on
  the live screen right before writing, once, within 30 s), `rk.ts` (adds flags, sends `channel_unavailable` after
  10 s if not ready, removes the config on every exit path), `launcher-hub.ts` (token check constant-time, `reply` /
  `reply_result`, `channelState`, `channelSend`, logs), `session-state.ts` (`LauncherRouter.followup`: route fixed per
  session by `port.channelState(key)`: "ready" -> channel; "unavailable" -> Screen + `reply_route_fallback`;
  "none" -> Screen. The live `replyMethod` is NOT consulted per reply, only at rk start).
- Logs (`~/.nexus-agentd/agentd.log`): `channel_start`, `channel_ready`, `channel_unavailable reason=`,
  `reply_route {route:channel|screen}`, `reply_route_fallback`, `phone_v2_steering {type:followup,result:...}`.
  Never message text or the token.
- Device results so far (owner's personal account, 2026-11-29): C4 passed (toggle on phone, new `rk claude`, voice
  reply from glasses arrived as `<channel source="rokid-reply">`); C1-idle passed; channel_ready came 2 s after start,
  warning screen handled without a keystroke from the owner (not proven who pressed Enter).
- **Observed bug that triggered the FIFO work:** replies sent while Claude was busy waited the 60 s `READY_WAIT_MS`
  then failed `busy` (glasses showed "Reply not sent, busy"; text lost). Owner ruling: replies must queue
  first-in-first-out like text typed into the prompt box mid-task and go in as soon as Claude can take them even
  between tool calls, never fail after 60 s. Implemented on fix/channel-fifo (section 2). **UNVERIFIED on device:**
  whether Claude Code actually queues a channel notification that arrives mid-turn (rather than dropping/interleaving
  it). Live test plan: owner runs the new rc.18 `rk claude --resume Rokid-Coder`; Claude runs a ~75 s `sleep`; the
  owner sends 2-3 voice replies during it; check they arrive in order, when (between tool calls or after), and read the
  log. If Claude does not queue them, add our own hub-level FIFO released on idle.
- Not built / known: phone toast "Channel unavailable, used screen" has no computer signal (needs an additive ack
  field); a new `rk` in Channel mode against an OLD running agentd is dropped (partial upgrade only; installer
  restarts agentd); a reply timing out after 5 s or losing the channel mid-send is "consumed" (rare loss accepted
  over duplicates); the org-block banner wording was never captured (BLOCKED regex is a loose guess; failure => the
  `not_connected` verdict => Screen).

## 4. Context-window bug (found and fixed on fix/channel-fifo)

Symptom: glasses showed 139% (278k of 200k) on a Sonnet 5.5 session whose real window is 1M. Root cause: our
`computer/src/transcript.ts` `contextFrom()` used window = 1M only if the model id ended with `[1m]`; the transcript
model id is plain `claude-sonnet-5-5`. Fix: `model-windows.ts` `contextWindowFor(model, used)`: `[1m]` suffix -> 1M;
prefix catalog claude-sonnet-5 / claude-opus-5 / claude-fable-5 -> 1M, everything else (claude-haiku-4-5, claude-4-x,
older, unknown) -> 200k; evidence wins: if `used` > window, return the next tier [200k, 1M] holding `used`, above 1M
return `used` rounded up; never less than `used` (so % never > 100). The model comes from the latest assistant record,
so `/model` switches are followed (`session-store.ts` overwrites `session.context` per record). Phone/glasses code
unchanged (ControlMenu.kt 179 and AgentdProtocol.kt 742 pass used/window through). Codex path (rollout
`model_context_window`) untouched. Risk: a future 1M model missing from the catalog shows 200k until use passes 200k,
then jumps to 1M. Claude Code writes no window size anywhere readable (sessions file keys checked), so a catalog is
the only source. The owner's `~/.claude/settings.json` `"model"` was changed from "sonnet" to "claude-sonnet-5-5"
on request (harmless, unrelated to the glasses number; revert by setting it back).

## 5. Environment facts

- Paths: repo `~/Desktop/rokid/Rokid-Coder` (primary clone, branch fix/1.0-top-column0 left checked out; do not
  disturb), worktrees `Rokid-Coder-chan-fifo` (current), `-channel`, `-chan-computer`, `-chan-phone` (merged, can go
  after asking), `-roadmap*`, `-width`, `-linkretry`, `-screenready`. State dir on the Mac `~/.rokid-coder/`
  (settings.json, install.json, launcher.sock, attached.json, logs); agentd log `~/.nexus-agentd/agentd.log`.
- Devices: phone Samsung S25 (serial RZCY902F76K): wireless-debugging PAIRING FAILED repeatedly ("protocol fault"; the
  phone log showed "Pairing failed" with codes that did not match what was typed; unresolved) -> use a USB cable and
  accept the RSA prompt ("always allow"). Glasses (serial 1901092545029120) on USB; the Mac has ONE usable USB port
  so phone and glasses cannot both be on USB. `adb mdns services` is the check for wireless. Two adb builds exist
  (/opt/homebrew/bin 37.0.1 and ~/Desktop/rokid/android-sdk/platform-tools 37.0.0).
- Phone app: Settings screen sections Monitoring, Computers, Glasses, Connectors, Security, Alerts, History, Sound,
  Approval (Reply method row is here), Mode limits, Background, About, Plugin. "Computers" showed the Mac "last seen
  12 days ago" (grey dot) while monitoring showed sessions: unexplained, check pairing if replies fail.
- Link log: Glass app screen section "Link log" (collapsed, Copy button), tag `RokidCoder-Link`.

## 6. Other open items (not started, owner knows)

- PR #29 (main roadmap) decision; keep roadmap copies in sync.
- Link retry review finding NOT fixed: if Hi Rokid's service connects ~7 s after a tap, the second bind restarts the
  wait; an attempt a single 14 s wait would catch can fail at 14 s (GlassesLinkHealer.kt, `CXRLink.connect`
  retires a pending bind). Revisit only if the owner still needs 2-3 taps on rc.17+.
- Hardware checklist (75 rows), Windows W1-W9, macOS 13 M1-M3, Codex pass on safety commits, then publish v1.0.0 (only
  on the owner's go). PCA coexistence (PCA app also uses the glasses link; no conflict seen; yield contract proposed,
  owner said no change needed now).
- Stale docs: mobile/app/README.md, computer/README.md Windows text, AGENTS.md `:mobile:agents` module name,
  docs/coding-agent/HANDOFF.md (add rc.15-rc.18 lessons), NOTICE name confirmation ("Debasish Kanhar"), SSH signing
  key + DCO hook (owner installs).
- v2 backlog (scope ruling): self-hosted relay, Nexus 2.x sync (1.12-1.15), competitor features (see
  docs/coding-agent/claude/plan/2026-11-19-roadmap-v1-to-v2.md on local branch docs/roadmap-v2 only: contains
  competitor analysis, do NOT push publicly).

## 7. Lessons from this stretch (do not repeat)

1. Try Codex before Opus for reviews (cost the owner tokens and trust).
2. Read the owner's report literally; when a number on the glasses is wrong, trace it in OUR code first.
3. Never end a turn with "I'll do X" and then stop: do it, or say what blocks it.
4. Do not mix up "dmg installer is finished" vs "in the list": say what exists NOW.
5. Agents: give exact briefs, forbid scripted edits and double test runs, check their worktree for left-over
   mutations after a rate-limit death (this happened once; they restored it).
6. Audit before claiming installed: pull the APK from the device and compare SHA256 to the release file.

## 8. Added after a gap check (things sections 0-7 did not say)

- **Screen mode is still not 100%.** The owner's words: "the hacking thing we did still doesn't work 100%". On the
  Screen route the probe logged `box:"text"` twice (15:04 and 15:11 IST on 29 Nov) while the owner said the prompt box
  was empty, producing the glasses message "text typed at the laptop prompt - clear it first", and
  `screen_unsettled`/`unknown_layout` verdicts. Not fixed; the channel route is the workaround, Screen stays the
  default and the fallback. Evidence lives in `launcher_screen_verdict` / `launcher_screen_shape` log lines (row
  classes only, no screen text: macOS Screen Recording is denied, so automatic screenshots are impossible). Layout
  fixes already merged in rc.15/rc.16: per-cell width marks (PR #26), dialog read by its own chrome, screen-ready
  route for auto/bypassPermissions.
- **What recent releases contained:** rc.11-rc.14 reply-typing/link fixes; rc.15 screen-ready route, dialog-hook
  guard, MCP Elicitation/ElicitationResult hooks, field layout log; rc.16 glasses link retried once on a voice tap
  + copyable Link log (PR #28, with `LinkLog` ring and redaction), per-cell width marks, dialogs by their own chrome
  (PR #26), ROADMAP.md rewrite (PR #27); rc.17 channel reply method (PR #32).
- **CI facts:** CI runs on PRs and pushes to `release/**` only; the heavy suites (macOS/Windows/emulator installers)
  run on rc tags (the Release workflow). `scripts/check-versions.mjs` forbids "0.8.0" outside an allowlist: ROADMAP.md
  was added to `LEGACY_MENTIONS` for that reason (PR #27); any new doc that names 0.8.0 needs the same.
- **The running session is this one:** the owner works inside `rk claude --resume Rokid-Coder` (Claude session id
  36158e71-...). Restarting it kills background agents and ends the conversation, so ask first and finish handoffs
  first. A plain `claude --resume` (without `rk`) has NO launcher and NO channel: glasses replies cannot reach it.
- **Org vs personal Claude account:** ServiceNow account = channels blocked (stay on Screen); personal Claude Pro =
  channels work. Mixed use on one Mac is possible: the choice is per `rk claude` start (settings.json read at
  start).
- **A queued SendFeedback draft** (about the /context denominator) exists locally; the owner did not want it. Ignore
  it; do not send it.
- **Credits/limits:** weekly Claude limit resets 2 Dec 13:30 IST; $20 emergency credits added 29 Nov; Codex has
  its own credits (used for reviews, still available).
- **Branch hygiene:** `docs/channel-reply-design`, `feat/channel-reply-computer`, `feat/channel-reply-phone` are
  merged (PR #32) and may be deleted after asking; `docs/roadmap-*` branches likewise.
