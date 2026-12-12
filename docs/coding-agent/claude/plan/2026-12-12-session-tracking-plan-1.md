# Sessions list and the glasses toggle: Implementation Plan (piece 1)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The phone lists every session the computer reports; a toggle chooses the one session the glasses show, and the glasses restart on it.

**Architecture:** A small pure model (`GlassesChoice`) decides what the glasses may see; `AgentsCore` (which draws the glasses screen from the phone) and `AlertDirector` consult it at the few places that read the session list or open alerts on the glasses. The choice is saved on the phone. No wire change, no Mac change. The restart mechanism is decided by a device spike first.

**Tech Stack:** Kotlin, Jetpack Compose (`SettingsScreen`), JUnit4 + Robolectric in `mobile/app`; vendored Nexus glasses core only if the spike says so.

**Spec:** `docs/coding-agent/claude/plan/2026-12-12-session-tracking-design.md` (read it first; its "choice states" table and "Interactions" section are binding).

## Global Constraints

- Phone: `io.github.debasishdebs.rokidcoder`, package `com.anezium.rokidbus.plugin.agents`. Build/test: `./gradlew :mobile:app:testDebugUnitTest --tests '<Class>' -q` (verified on this repo); run the whole module once before the PR.
- No wire change: `contracts/rokid-coder-v2.fixtures.json` and the agentd frames stay as they are. No Mac (`computer/`) change.
- Any change in `vendor/nexus` is its own commit with a row in `vendor/nexus/PATCHES.md` (AGENTS.md).
- Commits: `git commit -s`, English, imperative, **no AI attribution, no Co-Authored-By**. Use the Edit tool; make new commits, never amend.
- Never use glasses adb or touch Wi-Fi settings. Any glasses install is the wearer's call, done through the phone.
- `local.properties`, the Gradle home and the Android SDK are not to be touched.
- Reviews: Codex sol first (`codex exec -C <worktree> -s read-only -c model_reasoning_effort=medium`); Opus at low effort only if Codex reports its limit; never Sonnet, never skip.
- Branch `feat/sessions-glasses-choice` from `origin/release/1.0.0`, one worktree. It ships as the next rc on the same footing as the channel reply (the wearer asked for it); the wearer says go before any tag or install.

## Review Focus

1. **A snapshot for one provider must not end a choice on another.** Snapshots replace per-provider buckets, so a Codex snapshot without the chosen Claude session is not that session ending. (Task 1, Task 2)
2. **Disconnect and reconnect-before-first-snapshot are "waiting", never "ended" and never the all-session board.** (Task 1)
3. **Rapid A to B to A toggles** while an approval, a question or a reply is open on A: nothing acts on the wrong session, A's request is still pending. (Task 5)
4. **An ended choice whose key comes back** (same-id `--resume`) returns to showing it. My call; the wearer chose that session. (Task 1)
5. **Two sessions with the same title or project** must be told apart in the phone list. (Task 6)

## File structure

- Create `mobile/app/src/main/java/com/anezium/rokidbus/plugin/agents/GlassesChoice.kt`: the model, the states, `resolve` and `reconcile`. Pure.
- Modify `AgentSessionStore.kt`: per-provider "a snapshot has arrived" flag.
- Modify `AgentsConfigStore.kt`: save and load the choice.
- Modify `AgentsCore.kt`, `BoardCards.kt`: use the choice for the board, navigation, Enter, empty-state cards, and the switch.
- Modify `AlertDirector.kt` (+ its construction in `AgentsRuntime`/`AgentsCore`): alerts for other sessions never open on the glasses and stay pending.
- Modify `ui/SettingsScreen.kt`, `AgentsSettingsActivity.kt`: the Sessions card.
- Tests next to the existing ones in `mobile/app/src/test/java/com/anezium/rokidbus/plugin/agents/`.

---

### Task 1: The choice model (pure)

**Files:**
- Create: `GlassesChoice.kt`
- Test: `GlassesChoiceTest.kt`

**Interfaces:**
- Produces:
  - `internal data class GlassesChoice(val machineId: String? = null, val key: String? = null, val ended: Boolean = false)` with `val NEVER = GlassesChoice()`, `fun toJson(): String`, `companion fun fromJson(raw: String?): GlassesChoice` (garbage reads as `NEVER`).
  - `internal enum class GlassesView { ALL, SESSION, WAITING, ENDED }`.
  - `internal data class GlassesVisibility(val view: GlassesView, val sessions: List<AgentSession>)`.
  - `internal fun GlassesChoice.resolve(sessions: List<AgentSession>, seen: Set<AgentProvider>, linkUp: Boolean): GlassesVisibility`; `seen` is the providers with a snapshot since the app started.
  - The chosen session's provider is read from the key's prefix (`AgentSession.key` is `"${provider.wireValue}:$id"`); a key with no known prefix reads as `NEVER`.
  - `internal fun GlassesChoice.reconcile(sessions: List<AgentSession>, seen: Set<AgentProvider>): GlassesChoice`: returns the choice with `ended` set when a snapshot of the chosen session's provider is in `seen` and no session with its key (and `machineId`, when both set) is present; returns it with `ended = false` when the key is present again.

- [ ] **Step 1: Write the failing tests** (`GlassesChoiceTest`), one per row of the design's states table plus the review-focus cases:
  - `never_chosen_shows_all_sessions` (`view == ALL`, all sessions);
  - `chosen_and_live_shows_only_that_session`;
  - `chosen_before_any_snapshot_waits` and `chosen_with_the_link_down_waits` (`WAITING`, empty list, never `ALL`);
  - `a_snapshot_of_another_provider_does_not_end_a_choice` (chosen Claude key, `seen = {CODEX}`, no Claude sessions: not ended);
  - `a_snapshot_without_the_session_ends_it` and `an_ended_choice_shows_the_pick_a_session_state`;
  - `a_done_row_is_still_that_session` (status `DONE` present: `SESSION`);
  - `an_ended_choice_whose_key_returns_shows_it_again` (`reconcile` clears `ended`);
  - `garbage_json_reads_as_never` and `round_trips_through_json`.
  Use the spec's exact values: states `ALL, SESSION, WAITING, ENDED`.
- [ ] **Step 2: Run** `./gradlew :mobile:app:testDebugUnitTest --tests '*GlassesChoiceTest*' -q`. Expected: FAIL (types not defined).
- [ ] **Step 3: Implement** `GlassesChoice.kt` as specified; `resolve` order: `NEVER` returns `ALL`; else not `linkUp` or provider not in `seen` returns `WAITING`; else `ended` or key absent returns `ENDED`; else `SESSION` with the one session.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Commit** "Add the model for the session the glasses follow".

### Task 2: Remember the snapshot, save the choice

**Files:**
- Modify: `AgentSessionStore.kt`, `AgentsConfigStore.kt`
- Test: `AgentSessionStoreTest.kt`, a new `GlassesChoiceStoreTest.kt` (the `MemoryPrefs` pattern in `TailnetHostsTest.kt`)

**Interfaces:**
- Consumes: Task 1's `GlassesChoice`.
- Produces: `AgentSessionStore.snapshotSeen: StateFlow<Set<AgentProvider>>` (a provider is added when its snapshot is applied and removed when its board is cleared by a dropped link: an emptied board is not a snapshot); `AgentsConfigStore.glassesChoice(): GlassesChoice` and `saveGlassesChoice(choice: GlassesChoice)` under a new `KEY_GLASSES_CHOICE = "glasses.choice"`, following `alertSettings()`.

- [ ] **Step 1: Failing tests:** `snapshot_seen_gains_the_provider_when_its_snapshot_is_applied`, `a_cleared_board_is_not_a_snapshot`; `the_choice_is_saved_and_loaded`, `no_saved_choice_is_never`, `forgetting_the_computer_clears_the_choice` (assert where the store clears the pairing; the choice must go with it).
- [ ] **Step 2: Run** both classes; expected FAIL.
- [ ] **Step 3: Implement** in `AgentSessionStore` where snapshots replace a provider's bucket (`:232-263` region) and in `AgentsConfigStore` beside `saveAlertSettings`; clear the choice in the same place the store clears the pairing.
- [ ] **Step 4: Run; expected PASS.**
- [ ] **Step 5: Commit** "Save the glasses choice and note which providers have reported".

### Task 3: The board follows the choice

**Files:**
- Modify: `AgentsCore.kt` (`moveSelection`, `enterSelected`, `onBoardInput`, `buildCard`/board build, the places reading `AgentsRuntime.store.sessions.value` for the board), `BoardCards.kt`
- Test: `AgentsCoreTest.kt`, `BoardModelTest.kt` (or a new `BoardCardsChoiceTest.kt`)

**Interfaces:**
- Consumes: `GlassesChoice.resolve`, `configStore.glassesChoice()`, `AgentsRuntime.store.snapshotSeen`.
- Produces: `private fun glassesSessions(): GlassesVisibility` in `AgentsCore` (the one place the board, navigation and Enter read sessions); `BoardCards.choiceCard(text: String): NexusCard`, with the copy "Waiting for your computer" (WAITING) and "Pick a session on your phone" (ENDED).

- [ ] **Step 1: Failing tests** in `AgentsCoreTest` with the existing harness: `with_a_chosen_session_the_board_lists_only_it`, `navigation_and_enter_cannot_reach_another_session`, `never_chosen_keeps_todays_board`, `waiting_and_ended_show_their_card_not_the_board`.
- [ ] **Step 2: Run; expected FAIL.**
- [ ] **Step 3: Implement.** Route the board build and the navigation/Enter reads through `glassesSessions()`; for `WAITING`/`ENDED` render `BoardCards.choiceCard`. Call `reconcile` and `saveGlassesChoice` when the stored result changes (on each sessions or snapshot change, in `start()`'s existing collectors).
- [ ] **Step 4: Run; expected PASS.** Mutation check: make `glassesSessions()` return all sessions; the first test must fail.
- [ ] **Step 5: Commit** "Show the glasses only the session that was chosen".

### Task 4: Alerts for other sessions stay off the glasses

**Files:**
- Modify: `AlertDirector.kt`, `AlertCoordinator.kt` only if the hidden path needs a flag; construct the director with the predicate where `AgentsRuntime`/`AgentsCore` builds it.
- Test: `AlertDirectorTest.kt`

**Interfaces:**
- Produces: an `onGlasses: (sessionKey: String) -> Boolean` predicate given to `AlertDirector` (default `{ true }`). When it is false for an alert's session, the alert never shows a band, opens a decision or question card, or plays a sound on the glasses, and it is kept exactly as a hidden alert is (`coordinator.hiddenAlerts()` and the director's `pending` flow include it).

- [ ] **Step 1: Failing tests:** `an_alert_for_another_session_is_not_shown_and_stays_pending`, `an_alert_for_the_chosen_session_is_shown_as_before`, `switching_back_lets_the_pending_alert_reopen_through_the_menu`.
- [ ] **Step 2: Run; expected FAIL.**
- [ ] **Step 3: Implement** at the point in `applyEffects` where `Show`/`OpenDecision`/`OpenQuestion` would reach the glasses: route a not-on-glasses alert the way a hidden alert is routed. Read `AlertCoordinator.onAlert`, `hidden` and `reopen` first and reuse them; do not add a second pending store. `AlertDirector.onBoard(keys)` keeps receiving **all** the store's keys.
- [ ] **Step 4: Run; PASS.** Mutation check: make the predicate always true; test 1 fails.
- [ ] **Step 5: Commit** "Keep alerts of other sessions off the glasses and pending".

### Task 5: Switching: old interactions die, requests stay pending

**Files:**
- Modify: `AgentsCore.kt`
- Test: `AgentsCoreTest.kt`

**Interfaces:**
- Consumes: Tasks 3 and 4.
- Produces: `fun chooseGlassesSession(key: String?)` on `AgentsCore` (null returns to the old board): saves the choice, then ends every glasses interaction open on the previous session (screen card, `screen.stopVoice()`, `awaitingReplyForKey`, `pendingReplyRequestId`, an open conversation, `AlertDirector.invalidateSession(previousKey)` for its glasses cards only), then triggers the restart of Task 6.

- [ ] **Step 1: Failing tests:** `a_switch_closes_a_reply_open_on_the_old_session`, `a_switch_invalidates_an_approval_card_but_the_request_stays_pending`, `a_late_voice_result_after_a_switch_acts_on_nothing`, `a_to_b_to_a_in_quick_succession_ends_with_a_clean_state_on_a`, `choosing_null_returns_to_the_old_board`.
- [ ] **Step 2: Run; FAIL.** **Step 3: Implement.** **Step 4: Run; PASS.**
- [ ] **Step 5: Commit** "Make a switch end the glasses interactions of the old session".

### Task 6: The restart spike, then the restart (S0)

**Files:**
- Create: a short result appended to the design doc under "S0 result".
- Then modify per the result.

This task needs the wearer: phone and glasses debug installs are theirs to authorise; never use glasses adb.

- [ ] **Step 1: Spike.** Read from the code (2026-12-12): the phone opens the glasses app with `BusHubService.openGlassesApp(context)`, which sends the Rokid link's `appStart(MAIN_ACTIVITY)` (`BusHubShellService.kt:1805`, `HubCore.kt:2823`). The glasses `MainActivity` is `launchMode="singleTask"` (`vendor/nexus/glasses-core/src/main/AndroidManifest.xml:58`), so a second start while it runs goes to `onNewIntent` and does **not** recreate it: candidate (a) is expected to only bring the old screen forward. The wearer's other app (PCA) restarts by letting the glasses app die and having the phone open it again (`GlassesRelauncher`, `android-companion/phone/.../hub/GlassesRelauncher.kt`). So the working candidate is (b): on a `session_changed` message the glasses `MainActivity` ends itself (finish and remove its task, or exit its process), then the phone calls `openGlassesApp`. Candidate (c), closing the surface from the phone (`AgentsCore.close()`) and opening it again, is the fallback. **A device test of any of these needs a CI-signed build** (a local debug build cannot replace the installed app: the signatures differ, and a reinstall wipes the pairing), so it is not run separately: it is the first device check of the real build (Step 3), with (b) built first and (c) behind it if (b) fails. A glasses install is the wearer's call through the phone; never glasses adb.
- [ ] **Step 2: Write the code-reading result and the order above** into the design doc ("S0 result") and commit it. The device result is added after the first real build.
- [ ] **Step 3: Implement the chosen mechanism** behind `AgentsCore.restartGlassesSurface()`, called by `chooseGlassesSession`. If (a): phone-only, with a test that a switch calls it once and a null choice calls it once. If (b) or (c): the glasses-core change is its own commit with a `vendor/nexus/PATCHES.md` row, a phone message gated on the glasses app's version so an old glasses install still gets the filtered board and the phone shows "update the glasses app", and tests for both sides.
- [ ] **Step 4: Run** the touched test classes; PASS. **Step 5: Commit.**

### Task 7: The Sessions card on the phone

**Files:**
- Modify: `ui/SettingsScreen.kt` (`SettingsUiState`, `SettingsActions`, a `SessionsCard` between `MonitoringCard` and `ComputersCard`), `AgentsSettingsActivity.kt`
- Create: `SessionRows.kt` (pure mapping)
- Test: `SessionRowsTest.kt`

**Interfaces:**
- Produces: `internal data class SessionRow(val key: String, val title: String, val detail: String, val status: String, val context: String?, val waiting: Boolean, val onGlasses: Boolean, val tag: String)`; `internal fun sessionRows(sessions: List<AgentSession>, choice: GlassesChoice, pendingKeys: Set<String>): List<SessionRow>`. `tag` is a short stable id suffix (first 4 characters of the session id) shown beside the title so two sessions with the same title differ. `SettingsUiState.sessions: List<SessionRow>` and `glassesChoice: GlassesChoice`; `SettingsActions.onChooseGlassesSession: (String?) -> Unit`.

- [ ] **Step 1: Failing tests** (`SessionRowsTest`): `one_row_per_session_with_its_status_and_context`, `two_sessions_with_one_title_get_different_tags`, `the_chosen_row_is_on_glasses_and_only_one_is`, `a_pending_request_marks_the_row_waiting`, `an_ended_choice_marks_no_row_and_the_card_says_so`.
- [ ] **Step 2: Run; FAIL. Step 3: Implement** the mapping and the card: one row per session (title, project, status, context use, "1 waiting"), a switch per row, a line "Showing on glasses: <title>" or "Pick a session for your glasses", and a "Use the board as before" action that calls `onChooseGlassesSession(null)`. Wire the activity to `AgentsCore.chooseGlassesSession`. Copy follows the app's plain style; no message text appears in a row.
- [ ] **Step 4: Run; PASS. Step 5: Commit** "Add the Sessions card with a toggle for the glasses".

### Task 8: Docs, full test run, review

**Files:** `ROADMAP.md` ("Toward 2.0": a "Sessions on the phone" row, status in progress), `mobile/README.md` (one paragraph), the design doc (mark piece 1 built).

- [ ] **Step 1:** Update the three docs; run `node scripts/check-versions.mjs` if the roadmap names a version.
- [ ] **Step 2:** Run the whole module once: `./gradlew :mobile:app:testDebugUnitTest :mobile:app:assembleDebug`. Expected: BUILD SUCCESSFUL, report the real tail.
- [ ] **Step 3:** Codex sol review of the diff against `origin/release/1.0.0`; fix every real finding with a test that fails on the old code; repeat until it reports none, or only items recorded in the design as known limits.
- [ ] **Step 4:** Push the branch and open the PR into `release/1.0.0` with the review history and "not device-tested: S1 to S5".

### Task 9: Device checks (the wearer, with the agent reading logs)

Run only after the wearer says go to an install. The agent installs the phone APK by adb, verified by pulling it back and comparing SHA256, and never touches glasses adb.

- [ ] **S1:** two `rk claude` in two terminals, a resume and a new conversation all appear in the list.
- [ ] **S2:** switch A to B to A rapidly with an approval, a question, a typed and a dictated reply open on A: nothing acts on the wrong session; A's request is still usable on the phone.
- [ ] **S3:** the chosen session ends; `/clear` in its terminal; a same-id resume; a reconnect before the first snapshot: each lands in the right row of the states table.
- [ ] **S4:** the computer is re-paired while a session is chosen.
- [ ] **S5:** an unchanged v1 glasses install against the new phone (skip if Task 6 chose a phone-only restart).
- [ ] Record each result in the design doc.
