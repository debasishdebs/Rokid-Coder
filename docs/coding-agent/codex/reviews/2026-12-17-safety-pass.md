# Safety pass before 1.0.0, 17 December 2026

Three area reviews by Codex sol 6.2 of the code at `fbd03f18` (typing safety, pairing/TLS/approvals, installer and
setup), read-only, static. This file keeps each report as it came back and what was done with each finding. It is a
review of the code, not an execution review of a plan (those are separate files).

## Triage

| Area | Finding (Codex severity) | Decision |
|---|---|---|
| typing | Reply can reach the wrong Claude session after /resume or /clear (P1) | **Fixed.** The channel gate waits, then ends busy, when the process reports another session than the key. |
| typing | Voice text can run as a slash command or shell line (P1) | **Fixed.** The Screen route refuses a reply that starts with / or !; the text is never logged. |
| typing | Enter after a paste can accept a dialog that opens in the last milliseconds (P1) | **Accepted.** The typist already asks agentd for a fresh check of all the evidence right before the Enter; a dialog opening after that check cannot be seen by any screen reading. The Official channel route types nothing. Release notes say so. |
| typing | A reply waiting in the queue can land on a later turn (P1) | **Accepted.** First-in-first-out delivery after the current turn is the intended behaviour, as for text typed mid-task. |
| typing | An applied reply can be applied again after the 24 h dedupe window (P1) | **Accepted.** Needs an already paired phone to replay its own frame; no new capability. |
| typing | A failed reply can drop the user's own held draft without a notice (P1) | **Open (P2 in our view).** Needs a resize or unreadable redraw during a held paste; to be handled with the Windows pass. |
| typing | Channel server ignores backpressure (P2) | Accepted: the queue is capped at 20 per session and the phone is paired. |
| setup | Windows elevates user-writable code; trusts a pre-created ProgramData directory; SID check fails open (P1, P1, P2) | **Deferred to the Windows pass.** These change elevated PowerShell and cannot be tested without the Windows laptop. Windows is not released until they are done. |
| setup | Unsigned downloads; the optional CLI setup pipes a vendor install script into a shell (P1) | **Accepted for 1.0.0.** The installers are unsigned and say so; SHA256SUMS is published; the CLI install runs the vendors' own official scripts and is only offered, never automatic. |
| setup | Hook forwarders trust whoever owns the loopback port (P1) | **Accepted, documented.** Needs another local user on the same machine to claim the port while agentd is stopped; use on a single-user computer. |
| setup | Legacy hook command embeds an unescaped path (P1) | **Fixed.** The path is one single-quoted shell word. |
| setup | Hook edits turn a 0600 Claude settings file into 0644 (P1) | **Fixed.** The mode is kept; a new file is 0600. |
| setup | Hook removal can delete an unrelated hook that uses the same file name (P2) | Accepted. |
| setup | Purge can delete the home directory or a shared folder if the state directory is misconfigured (P1) | **Fixed.** A directory that is the home, contains it, is a root or is too shallow is left alone. |
| setup | Windows uninstall removes shared firewall rules; macOS stale handoffs; legacy hooks survive uninstall (P2 x3) | Deferred to the Windows pass / accepted. |
| link | Approval band can offer Allow for a command it cut at 352 characters (P1) | **Fixed.** A body the band cuts loses Allow on the band, and an Allow pressed on it is refused; More opens the whole text. |
| link | An Allow can land after its deadline in a millisecond race (P1) | **Accepted.** The decision is the wearer's deliberate tap on a request that still exists; no capability beyond the window. |
| link | forget-all leaves a pairing attempt that restores access (P1) | **Fixed.** forget-all also cancels the window and any attempt. The wiring has no unit test. |
| link | A revoked phone can read session data until its link closes (P1) | **Accepted.** Codex notes forget-all closes established links through the trust watchers; the window is the close itself. |
| link | Concurrent SAS sessions on the phone can deadlock the pairing screen (P2) | Not fixed in 1.0.0; a retry of the pairing recovers. |

Clean areas: payload size and escape or newline breakout of replies, the launcher's Unix socket permissions, token and
steering-secret logging, cross-request replay of alert actions, and that an unpaired or revoked phone cannot get
approvals or send replies.

## Reports

### Typing safety

Reviewed HEAD `fbd03f18`. Static review only.

- **P1 · Reply can reach the wrong Claude session.** During a `/resume` or `/clear`, the same Claude process can switch sessions before `rk` updates its binding. The Channel route detects the session-ID mismatch but still permits delivery. A reply addressed to the old session can enter the new conversation. [session-state.ts:858](/Users/debasishkanhar/Desktop/rokid/Rokid-Coder-sessions/computer/src/launcher/session-state.ts:858) · [rk.ts:557](/Users/debasishkanhar/Desktop/rokid/Rokid-Coder-sessions/computer/src/rk.ts:557)
- **P1 · A voice reply’s Enter can accept a permission dialog.** If Claude activates a modal after the paste echo but before `rk` receives the redraw, the screen check still sees the pasted text. The typist sends an unconditional Enter, which can select the modal’s default approval. [typist.ts:722](/Users/debasishkanhar/Desktop/rokid/Rokid-Coder-sessions/computer/src/launcher/typist.ts:722) · [typist.ts:751](/Users/debasishkanhar/Desktop/rokid/Rokid-Coder-sessions/computer/src/launcher/typist.ts:751)
- **P1 · Voice text can invoke a Claude slash command.** Short command-shaped text survives sanitization, passes the echo check, and gets submitted with Enter. Claude can dispatch a visible bracketed paste as a command, so a wearer dictating a command name as text can change session state. [paste-text.ts:15](/Users/debasishkanhar/Desktop/rokid/Rokid-Coder-sessions/computer/src/launcher/paste-text.ts:15) · [typist.ts:751](/Users/debasishkanhar/Desktop/rokid/Rokid-Coder-sessions/computer/src/launcher/typist.ts:751) · [Claude Code CLI behavior report](https://github.com/anthropics/claude-code/issues/85654)
- **P1 · A reply can land on a later turn.** The queue tracks the session and a deadline, but carries no prompt identity. A laptop submission cancels only a dispatched, unwritten command. A reply still waiting in the queue can survive that submission and be sent on the next turn. [session-state.ts:1278](/Users/debasishkanhar/Desktop/rokid/Rokid-Coder-sessions/computer/src/launcher/session-state.ts:1278) · [session-state.ts:1412](/Users/debasishkanhar/Desktop/rokid/Rokid-Coder-sessions/computer/src/launcher/session-state.ts:1412)
- **P1 · An old reply can be applied twice.** Deduplication expires after 24 hours, and follow-up frames carry no expiry. If a paired phone replays an already-applied frame after that window while the session remains attached, the computer accepts it again. [applied-ids.ts:27](/Users/debasishkanhar/Desktop/rokid/Rokid-Coder-sessions/computer/src/applied-ids.ts:27) · [daemon.ts:86](/Users/debasishkanhar/Desktop/rokid/Rokid-Coder-sessions/computer/src/daemon.ts:86) · [protocol-v2.ts:276](/Users/debasishkanhar/Desktop/rokid/Rokid-Coder-sessions/computer/src/protocol-v2.ts:276)
- **P1 · A failed reply can silently discard laptop input.** If the user pastes their own draft while the voice reply holds the keyboard, and a resize or unreadable redraw prevents cleanup from being confirmed, the timeout flushes the held draft without replaying it or notifying the user. [typist.ts:791](/Users/debasishkanhar/Desktop/rokid/Rokid-Coder-sessions/computer/src/launcher/typist.ts:791) · [typist.ts:838](/Users/debasishkanhar/Desktop/rokid/Rokid-Coder-sessions/computer/src/launcher/typist.ts:838)
- **P2 · Queue depth is capped, but there is no reply rate limit.** The channel server acknowledges as soon as it writes to stdout, ignoring backpressure. A malfunctioning paired phone can keep sending fresh replies while Claude is slow to read, growing the server’s output buffer despite the 20-reply queue cap. [channel-server.ts:69](/Users/debasishkanhar/Desktop/rokid/Rokid-Coder-sessions/computer/src/launcher/channel-server.ts:69) · [channel-server.ts:209](/Users/debasishkanhar/Desktop/rokid/Rokid-Coder-sessions/computer/src/launcher/channel-server.ts:209) · [session-state.ts:1462](/Users/debasishkanhar/Desktop/rokid/Rokid-Coder-sessions/computer/src/launcher/session-state.ts:1462)

**Payload size and embedded escape/newline breakout:** no findings. Phone replies are capped at 16 KiB. Screen replies are additionally capped at 600 code points, reject line breaks, and strip the control characters needed to end a bracketed paste. [phone-v2.ts:727](/Users/debasishkanhar/Desktop/rokid/Rokid-Coder-sessions/computer/src/phone-v2.ts:727) · [paste-text.ts:2](/Users/debasishkanhar/Desktop/rokid/Rokid-Coder-sessions/computer/src/launcher/paste-text.ts:2)

### Pairing, TLS and approvals

Static review of HEAD `0bdaf88d`. Five findings.

- **P1 — The glasses can approve a command whose end is hidden.** The approval band cuts text at 352 characters and still offers Allow when the daemon’s `truncated` flag is false. A 500-character command can therefore run with its final operation unseen. `AlertNotices.kt:202`, `AlertNotices.kt:224`, `AlertCoordinator.kt:373`
- **P1 — An Allow can land after the deadline.** If a socket callback handles an answer after the wait limit but before the expiry tick or timeout callback runs, both records still exist and the decision is accepted. Neither decision handler checks the deadline directly. `computer/src/alerts.ts:125`, `computer/src/phone-v2.ts:693`, `computer/src/approval-manager.ts:452`
- **P1 — Forget-all can leave a pairing that restores access.** If the computer has confirmed the SAS and is waiting for the phone, `phones forget --all` clears the pins but leaves that attempt alive. The phone’s later confirmation can write a new pin and receive credentials without another confirmation on the computer. `computer/src/daemon.ts:228`, `computer/src/pairing/attempt.ts:226`, `computer/src/pairing/coordinator.ts:350`
- **P1 — A revoked phone can still read session data until disconnect.** The frame gate allows `refresh` and `detail_open` after trust is lost, and snapshot and detail delivery rely on the old authenticated state. A phone already connected when forgotten can still receive conversation text during that window. `computer/src/protocol-v2.ts:449`, `computer/src/ws-server.ts:451`, `computer/src/ws-server.ts:697`, `computer/src/phone-link.ts:1467`
- **P2 — Concurrent SAS sessions can deadlock pairing.** A second peer can hold the pairing-model lock while waiting for the first responder’s lock, as the first responder holds its lock while publishing to the model. A concurrent pairing attempt and wearer confirmation can freeze the pairing UI. `SasPairing.kt:173`, `SasPairing.kt:185`, `SasPairing.kt:285`, `SasPairing.kt:363`

Ordinary admission blocks unpaired phones, and live trust gates new approvals and replies. Both SAS implementations require local confirmation and the peer’s confirmation. I found no token or steering-secret logging in the reviewed paths and no cross-request replay of v2 `alert_action` after settlement. CLI forget-all closes established links through the trust watchers. The phone’s **Turn off approve-all everywhere** control resets approval modes and keeps links open.

### Installer and setup

Static review of HEAD `fbd03f18`. I did not run either platform installer.

### Installer and privilege

- **P1 — Windows elevates user-writable code.** The UAC helper runs `machine.ps1` and imports its module from the unelevated installer’s files. Malware running as that user can replace either file before an administrator approves the firewall prompt, gaining administrator execution. `computer/installer/windows/lib/RokidCoder.psm1:743`, `computer/installer/windows/machine.ps1:20`
- **P1 — Windows trusts a pre-created machine-state directory.** The elevated helper checks the path lexically and sets no ACL. If an unprivileged user pre-creates a writable `ProgramData\RokidCoder` directory, forged state can make an approved uninstall delete unrelated firewall rules. `computer/installer/windows/lib/RokidCoder.psm1:573`, `:601`, `:637`, `:719`
- **P1 — Downloads can execute without publisher verification.** Both release installers are unsigned, so a substituted download can execute when the user follows the documented bypass. Separately, optional CLI setup pipes HTTPS responses directly into a shell. A compromised download endpoint can run code as the setup user. `README.md:24`, `computer/src/launcher/cli-install.ts:46`
- **P2 — Windows SID check fails open.** If Explorer is absent or its owner lookup returns no SID, an installer launched under another account can pass the check and bind the logon task to that account. `computer/installer/windows/lib/RokidCoder.psm1:757`, `:765`, `:979`

### Hooks and file permissions

- **P1 — Both forwarders trust whoever owns the loopback port.** Another local user can claim the port while agentd is stopped, receive prompts and tool inputs, and return a forged Claude approval. `plugin/claude-code/bin/hook-forward.js:156`, `:181`, `:191`, `plugin/codex/bin/hook-forward.js:156`
- **P1 — Legacy Claude hook embeds an unescaped path in shell code.** Running `install-hooks` from a checkout whose directory name contains shell syntax can persist a command that executes on later Claude events. `computer/src/settings.ts:136`
- **P1 — Hook edits can expose private Claude settings.** The replacement file uses the process umask instead of preserving permissions. With umask `022` and a traversable `.claude` directory, a `0600` settings file containing tokens becomes `0644`. `computer/src/settings.ts:121`
- **P2 — Hook removal can delete unrelated hooks.** Migration and `uninstall-hooks` treat any command containing `hook-forward.js` as Rokid-owned. An unrelated integration using that filename loses its hook. `computer/src/setup/legacy.ts:34`, `computer/src/settings.ts:48`, `:193`

### Uninstall and persistence

- **P1 — Purge can delete unrelated data.** A misconfigured `rokidCoder.stateDir` or `NEXUS_AGENTD_STATE_DIR` pointing at a shared folder makes `--purge` recursively delete that folder. The Windows uninstall checkbox supplies `--yes`. `computer/src/setup/state.ts:71`, `:79`, `computer/src/setup/uninstall.ts:83`, `computer/installer/windows/uninstall.ps1:48`
- **P2 — Windows uninstall removes machine rules other users still need.** A second account can reuse existing firewall rules. Uninstalling either account removes all recorded rules and can disconnect the other account’s phone. `computer/installer/windows/lib/RokidCoder.psm1:666`, `computer/installer/windows/uninstall.ps1:62`
- **P2 — macOS leaves stale handoffs.** After another user uninstalls, their surviving handoff is counted as pending again because their manifest is gone. `--system` can then refuse even after everyone has uninstalled. `computer/installer/macos/lib/references.sh:45`, `computer/installer/macos/uninstall.sh:59`
- **P2 — Legacy Claude hooks survive product uninstall.** If the user skipped migration, uninstall can report success while Claude still runs the old checkout’s forwarder. `computer/src/setup/orchestrator.ts:640`, `computer/src/setup/uninstall.ts:44`

**Launcher Unix socket permissions:** no findings.
