# Track several sessions from the phone, and choose the one on the glasses

Status: design, revised after a Codex sol 6.2 review (2026-12-12). v2 work: its own branches and release candidates,
never the 1.0.0 line. Nothing is built yet.

Decisions marked **stand-in** were made by Codex sol 6.2 acting as the wearer for 30 minutes while they were away.
The wearer confirms or overrides them on return.

## Why

The wearer often runs more than one `rk claude` at once. The phone app shows nothing about sessions today (settings and
a status line); sessions live only on the glasses' board. The wearer wants the phone to be where sessions are tracked
and controlled, and to choose which one the glasses follow, because the glasses follow one session at a time.

## What the wearer said

- The Mac side stays as it is. Every `rk claude` is a session (a resume, a new conversation in the same terminal, a
  second terminal); the Mac reports all of them and the phone listens to all of them.
- The phone lists the sessions. A toggle chooses the one the glasses show, and the glasses app restarts on the new one.
- Tapping a session opens a phone page with history, context, reply and approvals, as on the glasses.
- A session that needs an approval or question while it is not the glasses' session must notify the phone: one
  notification per approval or question of a Claude session.

## What exists today (release/1.0.0)

- agentd reports every attached session to the phone (capped at 200 per provider; stale rows included). The phone model
  is `AgentSession`; its key is `provider:id`, which does not say which computer. A same-id resume reuses the key; a
  rebind to another id (a new conversation, `/clear`) is a new key. A session end first marks the row `DONE`; the phone
  prunes old `DONE` rows later.
- The phone builds the glasses board (`BoardCards`, `BoardModel`): a windowed list of session rows, one selected by the
  wearer's navigation. Navigation and Enter read the full session store; alerts (approvals, questions, Done) reach the
  glasses for any session through their own route (`AlertCoordinator`, `AlertDirector`); approvals answer by request or
  alert id, questions by session key plus ids, and a reply uses the session captured when the interaction began.
- The trusted native-apps route can list and launch glasses apps. It **rejects launching the app's own package**
  (`NativeAppsController.launch`: `NOT_ALLOWED`), and the Rokid Coder glasses app hosts that controller. So the phone
  cannot relaunch or close the glasses app through it.
- The phone keeps one conversation slot and the daemon one open detail subscription per link: a phone history view
  would replace the glasses' history today.
- The settings screen says "Rokid Coder never alerts this phone".

## Pieces, in order

Each ships on its own with its own design pass.

1. **Sessions list and the glasses toggle** (below).
2. **Session page, read-only.** Needs its own conversation slot and detail subscription so it never replaces or closes
   the glasses' history.
3. **Reply and approvals from the phone**, for Claude and Codex, defined per provider. Replies have two paths today
   (terminal `session_input` and v2 `followup`) with different availability and results; the page says which it uses.
4. **Phone notifications** (below).

## Piece 1: the list and the toggle

### Approaches

- **A. The phone decides (chosen).** The phone keeps the choice and sends the glasses only the chosen session. No Mac or
  wire change.
- **B. The Mac decides.** agentd marks one session and routes to it. A protocol change and Mac installs. Not chosen: the
  wearer's own description (Mac reports all, phone listens to all, glasses get one) is A.
- **C. Both.** B's cost for no gain.

Piece 1 needs a phone install and a **glasses install**: the restart below can only come from inside the glasses app.

### Scope and identity

- One computer: the paired one. The saved choice is the computer's id plus the session key (`provider:id`), and every
  action the glasses take is bound to the computer that reported the session. Several computers is a later piece.
- The list shows what the phone receives, stale rows included, Claude and Codex. Both can be chosen for the glasses;
  what the phone page can do per provider is piece 3.
- A chosen session whose id changes (a `/clear`, a new conversation in the same terminal) is a different session: the
  choice becomes "ended" (below), and the new one appears in the list to be chosen.

### The choice and what the glasses show (stand-in: only the chosen session)

The choice has four states, and they are different things:

| State | Glasses show |
|---|---|
| Never chosen (also the state after an upgrade) | Today's board, all sessions |
| Chosen, session live | That session only |
| Chosen, waiting for the computer (before the first snapshot, or disconnected) | "Waiting for your computer"; never the all-session board |
| Chosen, session ended (its row is gone, or marked `done`: agentd marks a Claude session done when it exits or is cleared and keeps the row 30 minutes) | "Pick a session on your phone" (stand-in), until the wearer picks another or taps "Use the board as before", which returns to *never chosen* |

A disconnect is not an end. Only a snapshot that no longer lists the session as running ends it: it is gone, or marked
`done` (an exit or a `/clear`, which is how a new conversation starts). The device test of 12 Dec found the first
version treating a `done` row as still alive: the glasses kept its menu, reply and model options for up to 30 minutes
after the terminal was exited. When the chosen session ends, what the glasses had open for it closes at once.

### Interactions: what a switch must do

Filtering the board is not enough, because the glasses can reach other sessions by other routes. On a switch (and
while a session is chosen):

- The glasses show no alerts, cards, threads or navigation for any other session; those routes are filtered at the
  source on the phone, not on the glasses.
- Every glasses interaction already open on the old session is invalidated: approval and question cards, a reply being
  dictated or typed. Delayed input from it cannot act on either session.
- The old session's pending requests stay pending and actionable. They are not cancelled and not auto-answered. The
  phone's alert tracking keeps all sessions (the filtered list must not be fed to `AlertDirector.onBoard`, which would
  invalidate them); the old session's row on the phone says "1 waiting".

### The restart (stand-in: required on every switch)

The phone can already open the glasses app over the Rokid link (`BusHubService.openGlassesApp`, which calls
`core.openOnGlasses(MAIN_ACTIVITY)`), and the wearer's PCA app relies on the same idea: when the glasses app dies (a
phone call kills it) and the link is up, the phone reopens it (`GlassesRelauncher`). So a restart is: the glasses app
ends, the phone opens it again, and it comes up on the board of the chosen session. What ends, and whether the
glasses app needs a small change to end itself on a `session_changed` message, is settled by a short on-device spike
before the plan fixes it. The native-apps launch route cannot be used: it rejects the app's own package. A glasses app that does not understand `session_changed` (an old
install) still gets the filtered board, and the phone says the glasses app needs updating.

### Not in piece 1

The phone page, replying, approving and notifying from the phone; several computers; a Mac change.

## Piece 4: notifications (recorded now, designed in its own pass)

- One notification per approval or question request of a Claude session, keyed by the request id, so it is not repeated
  while the request is open and not lost across reconnects. It is posted for a session not on the glasses, and also
  for one the wearer switched away from while its request was pending.
- Today the session summary carries no request id and v2 alert delivery has one display slot, so the source of "this
  request exists" must be settled first: the existing alert frames, how queued requests, retries and reconnects reach the
  phone, and when a notification clears (resolved or expired). Hiding off-session alerts on the glasses must not delay
  a later request.
- The notification names the session and says "needs approval" or "has a question"; never the request's text, a
  command or a reply. It needs the notification permission and a setting, and it changes the settings text
  "never alerts this phone".

## Tests

- Choice: saved and restored; the four states and their transitions; at most one chosen; an id change ends the choice;
  a disconnect does not.
- Board and routes: with a choice, only that session's rows, alerts, cards and navigation; none chosen, today's board;
  the wire fixtures do not change. Each branch has a mutation check.
- A switch with an approval, a question and a reply open on the old session: old interactions are invalid, requests
  stay pending, the phone's row says so.
- Old glasses install with a new phone: the filtered board, and the "update the glasses app" message.

## Device checks

- **S0 (before the plan):** the restart spike: which glasses lifecycle can be restarted from inside the app, and that it
  reopens on the chosen session.
- **S1:** two `rk claude` in two terminals, a resume and a new conversation all appear in the phone's list.
- **S2:** rapid A to B to A switches with an approval, a question, a typed and a dictated reply open on A: nothing acts
  on the wrong session, delayed input does nothing, A's request is still usable from the phone.
- **S3:** the chosen session ending, `/clear` in its terminal, a same-id resume, and a reconnect before the first
  snapshot each land in the right state of the table.
- **S4:** a computer replaced or re-paired while a session is chosen.
- **S5:** an unchanged v1 glasses install against the new phone.

## Known limits in piece 1 (found in review, kept on purpose)

- **One computer.** The choice pins the computer's id, but `snapshotSeen` records providers only and the alert gate
  compares `provider:id`, so a second paired computer that reports the same key could be mistaken for the chosen
  session, and one computer's snapshot can mark the choice ended while another is connected. Several computers is a
  later piece.
- **Start an agent** is blocked while a session is chosen (it would list other sessions' threads); the glasses say to
  switch back on the phone.
- **Off-glasses alerts** are acknowledged to agentd as taken so its single alert slot moves on, and stay pending on
  the phone. agentd then reminds them again later; each reminder is acknowledged again. They do not reach the glasses
  and, until piece 4, they do not notify the phone either: the session's row says "1 waiting".
- **An approval of a session not on the glasses expires like any unanswered alert** (agentd counts from the first time
  it was taken) and Claude's own terminal prompt stays; the phone cannot answer it until piece 3.
- **A wearer's close during a restart** (within about two seconds of a switch) is read as the restart's own close, and
  the screen reopens.

## Calls made, for the wearer to check

1. Only the chosen session on the glasses (stand-in).
2. The "ended" state is its own state, with an explicit way back to the old board (stand-in; the way back is my call).
3. A restart on every switch, not a redraw (stand-in); the restart's exact scope is left to the spike.
4. One computer in piece 1; Claude and Codex both selectable.
