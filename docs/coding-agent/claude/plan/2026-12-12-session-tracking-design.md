# Track several sessions from the phone, and choose the one on the glasses

Status: design, for review. v2 work: it goes on its own branches and ships in its own release candidates, never into
the 1.0.0 line. Nothing here is built yet.

## Why

The wearer often runs more than one `rk claude` at once (this repo's session and another project's). Today the phone
app shows nothing about sessions: it holds settings and a status line, and the sessions live only on the glasses'
board. The wearer wants the phone to be where sessions are tracked and controlled, and to choose which one the glasses
follow, because the glasses can follow one session at a time.

## What the wearer said (2026-12-12)

- The Mac side stays as it is. Every `rk claude` is a session: a resume of an old conversation, a new conversation in
  the same terminal, or a second terminal each appear in the phone's list. The Mac keeps reporting all of them and the
  phone listens to all of them.
- The phone lists the sessions. A toggle chooses which one the glasses show. The glasses show only that one. When the
  toggle moves, the glasses app restarts on the new session.
- Tapping a session opens a page on the phone with its history, context, reply and approvals, the same as on the
  glasses, so a session can be controlled from either.
- A session that needs an approval or asks a question while it is not the glasses' session needs the wearer on the
  phone. It must notify the phone: **one notification per approval or question from a Claude session.**

## What exists today (release/1.0.0, read 2026-12-12)

- agentd already reports every session to the phone. The phone's model is `AgentSession` (provider, id, title,
  project, status, context, pending request, v2 fields); its key is `provider:id`.
- The phone builds the board cards the glasses draw (`BoardCards.kt`, `BoardModel.kt`): a windowed list of session
  rows with one row selected by the wearer's navigation, plus quiet, start and pair rows. So the glasses show a
  board of all sessions today, and the wearer moves between them on the glasses.
- The phone reaches the glasses over Nexus. The trusted native-apps route (`NativeAppContract`) can list and launch
  glasses apps. It has no close or stop.
- The settings screen says "Rokid Coder never alerts this phone". Notifications reverse that.

## Pieces, in order

Each piece ships on its own and gets its own design pass.

1. **Sessions list, glasses toggle** (this document, below).
2. **Session page, read-only:** history, context, status, the same data the glasses show.
3. **Reply and approvals from the phone,** for any session, reusing what the phone already relays for the glasses.
4. **Phone notifications** for approvals and questions of sessions not on the glasses.

## Piece 1: the list and the toggle

### Approaches considered

- **A. The phone decides (chosen).** The phone keeps the choice and sends the glasses only the chosen session. No Mac
  or protocol change; a phone install, and a glasses install only if the glasses need a change.
- **B. The Mac decides.** agentd marks one session as the glasses' and routes approvals and replies to it only, so
  the choice survives the phone restarting. Needs a protocol change and Mac, phone and glasses installs. Not chosen:
  the wearer's own description (Mac reports all, phone listens to all, glasses get one) is A.
- **C. Both.** The cost of B for no extra benefit here.

### Behaviour

- A Sessions screen on the phone: one row per session the Mac reports, with its name, project, status and context
  use. A toggle on each row; at most one is on. The choice is saved on the phone as the session key
  (`provider:id`) and survives the app restarting.
- With a session chosen, the phone builds the glasses board from that one session only. The glasses show no other
  rows. Switching the toggle changes which session the phone renders to the glasses.
- With nothing chosen the board is what it is today (all sessions), so an upgrade changes nothing until the wearer
  toggles.
- When the chosen session ends, the glasses show "Pick a session on your phone" and nothing else. My call, and the
  reason: silently moving the glasses to another session would send the wearer's next approval or reply to a session
  they did not choose.
- Approvals and questions of other sessions are not shown on the glasses and are never answered automatically. They
  stay pending and the session's row on the phone says so ("1 waiting").

### The restart

The wearer asked for the glasses app to restart on a switch. The phone can launch the glasses app through the
trusted route but cannot close it, and the phone already draws the board, so the plan is:

1. Switch live: the phone sends the new session's board and the glasses redraw. No restart.
2. Only if a device check shows the glasses keep stale state after a live switch: the phone launches the glasses app
   again (the launch route exists) so it comes to the front fresh. A real close would need a change on the glasses
   (the app finishing itself on a "session changed" message), which is a glasses install and is decided after the
   device check, not before.

### Not in piece 1

The session page, replying, approving and notifying from the phone (pieces 2 to 4); a Mac change; any change to how
Codex sessions are shown beyond listing them.

## Piece 4, recorded now so it is not lost

- One notification per approval or question request of a Claude session that is not the glasses' session, keyed by the
  request, so it is not repeated while the request is open and not lost when the phone reconnects.
- The notification names the session and says "needs approval" or "has a question". It never carries the request's
  text, the command or the reply.
- It needs the Android notification permission and a setting. It reverses the settings screen's "never alerts this
  phone", so that text changes with it.

## Tests

- Choice: saved and restored; at most one on; an ended session clears it; a session key that never existed is
  ignored.
- Board: with a choice, only that session's rows; with none, today's board; the empty state when the chosen session
  has ended.
- The wire is untouched: the existing frame fixtures must not change.
- Each branch has a mutation check (remove the filter, a test fails).

## Device checks

- **S1:** two `rk claude` in two terminals both appear in the phone's list; a resume and a new conversation too.
- **S2:** toggling moves the glasses to the other session with no stale rows, and approvals and replies go to the
  session on the glasses only.
- **S3:** the chosen session ending leaves the glasses on the empty state.
- **S4:** a switch while an approval is pending on the old session leaves that approval pending and visible on the
  phone row.

## Questions for the wearer

1. The glasses board lets the wearer move between sessions today. With a chosen session, should the glasses show only
   that one (my reading of what you said), or should the toggle only choose which session the board opens on?
2. When the chosen session ends: the empty state above, or the most recently active session?
3. Is a live switch with no restart acceptable if the device check shows a clean redraw?
