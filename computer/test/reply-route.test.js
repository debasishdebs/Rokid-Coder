"use strict";
/**
 * The reply router's choice between Screen (typed through the launcher) and the official channel: the
 * matrix of reply method x channel state x session state. A fake port records what each route was asked
 * to do; nothing is ever typed or pushed for real.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { SessionStates, LauncherRouter } = require("../dist/launcher/session-state.js");

const KEY = "claude:s1";
const PID = 4242;
const TIMINGS = { readyWaitMs: 200, compactLimitMs: 400, pollMs: 10 };
const SECRET_TEXT = "my private reply text 8841";

const settle = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, ms = 2000, what = "condition") {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await settle(5);
  }
}

function setup({ channel = "ready", channelResult = { ok: true }, asking = false, status = "idle", draft = false } = {}) {
  const written = [];
  const changes = [];
  const state = { channel, channelResult, method: "channel" };
  const port = {
    typed: [],
    pushed: [],
    pending: undefined,
    binding: () => ({ gen: 1, claudePid: PID, uncertain: false }),
    boundKeys: () => [KEY],
    unboundReason: () => undefined,
    send(key, cmd) {
      port.typed.push(cmd);
      return new Promise((resolve) => {
        port.pending = { cmdId: cmd.cmdId, resolve };
      });
    },
    cancel: () => undefined,
    cancelCommand: () => undefined,
    setUncertain: () => undefined,
    laptopDraft: () => draft,
    promptSubmitted: () => undefined,
    compactDone: () => undefined,
    onChange: (cb) => changes.push(cb),
    onCommandWritten: (cb) => written.push(cb),
    onLateResult: () => undefined,
    channelState: () => state.channel,
    channelSend(key, cmdId, text) {
      port.pushed.push({ key, cmdId, text });
      return Promise.resolve(state.channelResult);
    },
  };
  const file = { status, statusUpdatedAt: status === "idle" ? Date.now() - 60_000 : Date.now(), sessionId: "s1" };
  const flags = { asking, held: false, screen: undefined };
  const states = new SessionStates(
    (pid) => (pid === PID ? { ...file } : undefined),
    Date.now,
    {
      binding: () => port.binding(),
      held: () => flags.held,
      asking: () => flags.asking,
      screen: () => flags.screen,
      clearUncertain: () => undefined,
    },
  );
  const logs = [];
  const router = new LauncherRouter({
    port,
    states,
    timings: TIMINGS,
    // A phone's setting that is flipped at any time. The router must ignore it: the session's own
    // channel state (what its launcher started) decides the route.
    replyMethod: () => state.method,
    log: (event, meta) => logs.push({ event, meta }),
  });
  /** A screen route's launcher side: the typed command goes through. */
  const finishTyped = async (index = 0) => {
    await until(() => port.typed.length > index, 1000, "a typed command");
    written.forEach((cb) => cb(KEY, port.typed[index].cmdId, Date.now()));
    port.pending.resolve({ ok: true });
  };
  return { port, router, states, flags, file, logs, state, finishTyped };
}

const notHeld = () => assert.fail("not held");
const routes = (logs) => logs.filter((l) => l.event === "reply_route").map((l) => l.meta.route);
const count = (logs, event) => logs.filter((l) => l.event === event).length;

test("a_setting_flipped_to_screen_mid_channel_session_keeps_the_channel", async () => {
  // rk claude chose the channel at startup; the phone says a changed setting applies to the next session.
  const { port, router, logs, state } = setup({ channel: "ready" });
  state.method = "screen";
  assert.deepEqual(await router.followup(KEY, SECRET_TEXT, notHeld), { ok: true });
  assert.equal(port.pushed.length, 1, "still pushed through the channel");
  assert.equal(port.typed.length, 0, "nothing typed");
  assert.deepEqual(routes(logs), ["channel"]);
});

test("a_setting_flipped_to_channel_with_a_screen_only_session_stays_on_screen", async () => {
  const { port, router, logs, state, finishTyped } = setup({ channel: "none" });
  state.method = "channel";
  const result = router.followup(KEY, SECRET_TEXT, notHeld);
  await finishTyped();
  assert.deepEqual(await result, { ok: true });
  assert.equal(port.typed.length, 1, "typed through the launcher");
  assert.equal(port.pushed.length, 0, "nothing sent to the channel");
  assert.deepEqual(routes(logs), ["screen"]);
  assert.equal(count(logs, "reply_route_fallback"), 0);
});

test("route_screen_unchanged_when_the_channel_is_not_started_or_not_ready_yet", async () => {
  const { port, router, logs, finishTyped } = setup({ channel: "none" });
  const result = router.followup(KEY, SECRET_TEXT, notHeld);
  await finishTyped();
  assert.deepEqual(await result, { ok: true });
  assert.equal(port.typed.length, 1);
  assert.equal(port.pushed.length, 0);
  assert.deepEqual(routes(logs), ["screen"]);
  assert.equal(count(logs, "reply_route_fallback"), 0, "today's path, not a fallback");
});

test("route_channel_when_ready_and_the_session_is_idle", async () => {
  const { port, router, logs, states } = setup({ channel: "ready" });
  assert.equal(states.state(KEY), "ready");
  assert.deepEqual(await router.followup(KEY, SECRET_TEXT, notHeld), { ok: true });
  assert.equal(port.pushed.length, 1, "one reply sent once");
  assert.equal(port.pushed[0].text, SECRET_TEXT);
  assert.equal(port.typed.length, 0, "nothing typed");
  assert.deepEqual(routes(logs), ["channel"]);
  // Claude takes it as a turn: the session is busy until it is seen idle again, as after a typed reply.
  assert.equal(states.state(KEY), "busy");
  // The log never carries the text.
  assert.equal(JSON.stringify(logs).includes("8841"), false);
});

test("channel_route_keeps_the_dialog_gate", async () => {
  for (const [name, options] of [["permission dialog", { asking: true }], ["waiting file", { status: "waiting" }]]) {
    const { port, router } = setup({ channel: "ready", ...options });
    const result = await router.followup(KEY, SECRET_TEXT, notHeld);
    assert.equal(result.ok, false, name);
    assert.equal(result.error, "busy", name);
    assert.equal(port.pushed.length, 0, `${name}: nothing pushed`);
    assert.equal(port.typed.length, 0, `${name}: nothing typed`);
  }
});

test("a_channel_reply_while_the_session_is_busy_goes_out_at_once", async () => {
  const { port, router } = setup({ channel: "ready", status: "busy" });
  const started = Date.now();
  assert.deepEqual(await router.followup(KEY, SECRET_TEXT, notHeld), { ok: true });
  assert.ok(Date.now() - started < TIMINGS.readyWaitMs / 2, "did not wait out the ready window");
  assert.equal(port.pushed.length, 1);
  assert.equal(port.typed.length, 0);
});

test("three_channel_replies_sent_while_busy_reach_the_channel_server_in_order_back_to_back", async () => {
  const { port, router, states } = setup({ channel: "ready", status: "busy" });
  const inFlight = [];
  // A slow server: the next reply must not overtake one still being pushed.
  port.channelSend = async (key, cmdId, text) => {
    inFlight.push(text);
    assert.equal(inFlight.length, 1, "one push at a time");
    await settle(30);
    port.pushed.push({ key, cmdId, text });
    inFlight.pop();
    return { ok: true };
  };
  const results = await Promise.all(["one", "two", "three"].map((text) => router.followup(KEY, text, notHeld)));
  assert.deepEqual(results, [{ ok: true }, { ok: true }, { ok: true }]);
  assert.deepEqual(port.pushed.map((p) => p.text), ["one", "two", "three"]);
  assert.equal(states.state(KEY), "busy", "the latch stays; it did not make the next reply wait");
});

test("a_dialog_holds_the_reply_and_the_ones_behind_it_and_they_go_in_order_after_it_closes", async () => {
  const { port, router, flags } = setup({ channel: "ready", status: "busy" });
  flags.asking = true;
  // Staggered so that their polls are out of phase: with polling alone the later ones would see the
  // dialog close first (the 10 ms poll of "one" is the last to come round).
  const results = [];
  for (const text of ["one", "two", "three"]) {
    results.push(router.followup(KEY, text, notHeld));
    await settle(4);
  }
  assert.equal(port.pushed.length, 0, "nothing goes in while the dialog is open");
  flags.asking = false;
  assert.deepEqual(await Promise.all(results), [{ ok: true }, { ok: true }, { ok: true }]);
  assert.deepEqual(port.pushed.map((p) => p.text), ["one", "two", "three"]);
});

test("a_channel_reply_held_behind_a_dialog_is_dropped_when_its_phone_is_forgotten_meanwhile", async () => {
  const { port, router, flags } = setup({ channel: "ready", status: "busy" });
  flags.asking = true;
  let trusted = true;
  const result = router.followup(KEY, "one", notHeld, () => trusted);
  await settle(20);
  trusted = false; // forgotten while the dialog was open
  flags.asking = false;
  assert.deepEqual(await result, { ok: false, error: "phone_gone" });
  assert.equal(port.pushed.length, 0, "nothing reached Claude for a forgotten phone");
});

test("a_reply_or_command_whose_phone_is_forgotten_is_not_delivered_to_a_stop_that_opened_meanwhile", async () => {
  const delivered = [];
  const hold = (text) => { delivered.push(text); return { ok: true }; };
  for (const channel of ["ready", "none"]) {
    const { router, flags } = setup({ channel, status: "busy", asking: true });
    let trusted = true;
    const reply = router.followup(KEY, "late", () => hold("late"), () => trusted);
    await settle(20);
    trusted = false;
    flags.held = true; // a Stop opened while the reply waited
    flags.asking = false;
    const outcome = await reply;
    assert.equal(outcome.ok, false, channel);
    assert.deepEqual(delivered, [], `${channel}: nothing delivered for a forgotten phone`);
  }
});

test("a_failed_channel_reply_does_not_block_the_next", async () => {
  const { port, router } = setup({ channel: "ready", status: "busy" });
  port.channelSend = (key, cmdId, text) => {
    port.pushed.push({ key, cmdId, text });
    return Promise.resolve(text === "one" ? { ok: false, error: "not_sent" } : { ok: true });
  };
  const first = router.followup(KEY, "one", notHeld);
  const second = router.followup(KEY, "two", notHeld);
  assert.equal((await first).ok, false);
  assert.deepEqual(await second, { ok: true });
  assert.deepEqual(port.pushed.map((p) => p.text), ["one", "two"]);
});

test("a_fresh_screen_report_of_a_dialog_holds_the_channel_reply_but_a_stale_one_does_not", async () => {
  const shown = setup({ channel: "ready", status: "busy" });
  shown.flags.screen = { box: "dialog", ageMs: 100 };
  assert.deepEqual(await shown.router.followup(KEY, SECRET_TEXT, notHeld), { ok: false, error: "busy" });
  assert.equal(shown.port.pushed.length, 0, "a dialog is showing, no approval registered, file says busy");

  const stale = setup({ channel: "ready", status: "busy" });
  stale.flags.screen = { box: "dialog", ageMs: 5000 };
  assert.deepEqual(await stale.router.followup(KEY, SECRET_TEXT, notHeld), { ok: true });
  assert.equal(stale.port.pushed.length, 1, "a silent launcher's old report is no evidence");
});

test("a_reply_queued_behind_a_held_stop_waits_until_claude_carries_on", async () => {
  const { port, router, flags, file } = setup({ channel: "ready" });
  flags.held = true;
  const first = router.followup(KEY, "one", () => {
    flags.held = false;
    return { ok: true };
  });
  const second = router.followup(KEY, "two", notHeld);
  assert.deepEqual(await first, { ok: true });
  await settle(60);
  assert.equal(port.pushed.length, 0, "the Stop hook's response has not been taken yet");
  file.status = "busy";
  file.statusUpdatedAt = Date.now() + 1;
  assert.deepEqual(await second, { ok: true });
  assert.deepEqual(port.pushed.map((p) => p.text), ["two"]);
});

test("a_queued_channel_reply_whose_wait_ran_out_in_line_is_refused_and_sends_nothing", async () => {
  const { port, router } = setup({ channel: "ready", status: "busy" });
  port.channelSend = async (key, cmdId, text) => {
    port.pushed.push({ key, cmdId, text });
    await settle(TIMINGS.readyWaitMs + 100);
    return { ok: true };
  };
  const first = router.followup(KEY, "one", notHeld);
  const second = router.followup(KEY, "two", notHeld);
  assert.deepEqual(await first, { ok: true });
  assert.deepEqual(await second, { ok: false, error: "busy" });
  assert.deepEqual(port.pushed.map((p) => p.text), ["one"]);
});

test("a_screen_fallback_keeps_its_place_in_line_before_the_replies_behind_it", async () => {
  // Busy: the Screen fallback of "one" has to wait for idle, which the channel route of "two" would not.
  const { port, router, finishTyped, file } = setup({ channel: "ready", status: "busy" });
  port.channelSend = (key, cmdId, text) => {
    port.pushed.push({ key, cmdId, text });
    return Promise.resolve(text === "one" ? { ok: false, error: "channel_unavailable" } : { ok: true });
  };
  const first = router.followup(KEY, "one", notHeld);
  const second = router.followup(KEY, "two", notHeld);
  await settle(40);
  assert.deepEqual(port.pushed.map((p) => p.text), ["one"], "two waits for one's fallback");
  file.status = "idle";
  file.statusUpdatedAt = Date.now() - 60_000;
  await finishTyped();
  assert.deepEqual(await first, { ok: true });
  assert.deepEqual(await second, { ok: true });
  assert.deepEqual(port.pushed.map((p) => p.text), ["one", "two"]);
});

test("a_reply_sent_after_the_channel_went_away_does_not_overtake_one_still_waiting_in_line", async () => {
  // "one" waits behind a dialog on the channel route. The channel then goes away; "two" arrives. Both end up
  // on Screen, and "two" must not reach the typist before "one".
  const { port, router, finishTyped, flags, state, file } = setup({ channel: "ready", asking: true });
  state.channelResult = { ok: false, error: "channel_unavailable" };
  const first = router.followup(KEY, "one", notHeld);
  await settle(40);
  state.channel = "unavailable";
  const second = router.followup(KEY, "two", notHeld);
  await settle(40);
  assert.deepEqual(port.typed, [], "nothing is typed over the dialog");
  flags.asking = false;
  await finishTyped();
  assert.equal(port.typed[0].text, "one", "the earlier reply is typed first");
  assert.deepEqual(await first, { ok: true });
  // A typed reply keeps the session busy until Claude is seen idle again.
  file.statusUpdatedAt = Date.now() + 1;
  await finishTyped(1);
  assert.equal(port.typed[1].text, "two");
  assert.deepEqual(await second, { ok: true });
});

test("a_reply_sent_after_the_channel_came_back_does_not_overtake_a_screen_reply_still_waiting", async () => {
  // "one" took Screen while the channel was unavailable and waits for idle. The channel returns; "two" must
  // not be pushed ahead of it.
  const { port, router, finishTyped, state, file } = setup({ channel: "unavailable", status: "busy" });
  const first = router.followup(KEY, "one", notHeld);
  await settle(40);
  state.channel = "ready";
  const second = router.followup(KEY, "two", notHeld);
  await settle(40);
  assert.deepEqual(port.pushed, [], "two waits for one");
  file.status = "idle";
  file.statusUpdatedAt = Date.now() - 60_000;
  await finishTyped();
  assert.equal(port.typed[0].text, "one");
  assert.deepEqual(await first, { ok: true });
  assert.deepEqual(await second, { ok: true });
  assert.deepEqual(port.pushed.map((p) => p.text), ["two"]);
});

test("a_reply_whose_wait_ran_out_in_line_is_refused_unsent_even_when_the_channel_is_gone", async () => {
  const { port, router, file } = setup({ channel: "unavailable", status: "busy" });
  const first = router.followup(KEY, "one", notHeld);
  const second = router.followup(KEY, "two", notHeld);
  assert.deepEqual(await first, { ok: false, error: "busy" });
  // The session turns idle only now: "two" has used up its own wait while "one" held the line.
  file.status = "idle";
  file.statusUpdatedAt = Date.now() - 60_000;
  await settle(100);
  assert.deepEqual(port.typed, [], "nothing is typed for the expired reply");
  assert.deepEqual(await second, { ok: false, error: "busy" });
  assert.deepEqual(port.pushed, []);
});

test("a_reply_sent_after_the_channel_finished_connecting_does_not_overtake_one_waiting_on_screen", async () => {
  // The hub reports "none" until the channel is ready or given up on: "one" starts on Screen in that window.
  const { port, router, finishTyped, state, file } = setup({ channel: "none", status: "busy" });
  const first = router.followup(KEY, "one", notHeld);
  await settle(40);
  state.channel = "ready";
  const second = router.followup(KEY, "two", notHeld);
  await settle(40);
  assert.deepEqual(port.pushed, [], "two waits for one");
  file.status = "idle";
  file.statusUpdatedAt = Date.now() - 60_000;
  await finishTyped();
  assert.equal(port.typed[0].text, "one");
  assert.deepEqual(await first, { ok: true });
  assert.deepEqual(await second, { ok: true });
  assert.deepEqual(port.pushed.map((p) => p.text), ["two"]);
});

test("a_screen_fallback_keeps_the_replys_arrival_deadline_instead_of_starting_a_new_wait", async () => {
  const { port, router } = setup({ channel: "ready", status: "busy" });
  port.channelSend = async () => {
    await settle(150);
    return { ok: false, error: "channel_unavailable" };
  };
  const started = Date.now();
  assert.deepEqual(await router.followup(KEY, "one", notHeld), { ok: false, error: "busy" });
  assert.ok(Date.now() - started < TIMINGS.readyWaitMs + 100, "refused at its own deadline, not 150 ms later");
});

test("a_channel_attempt_that_outlasts_the_deadline_does_not_hand_the_reply_a_fresh_screen_wait", async () => {
  const { port, router } = setup({ channel: "ready", status: "idle" });
  port.channelSend = async () => {
    await settle(TIMINGS.readyWaitMs + 50);
    return { ok: false, error: "channel_unavailable" };
  };
  assert.deepEqual(await router.followup(KEY, "one", notHeld), { ok: false, error: "busy" });
  assert.deepEqual(port.typed, [], "an idle session would have typed it");
});

test("a_command_in_the_same_turn_does_not_overtake_a_reply_on_an_idle_session", async () => {
  const { port, router, finishTyped } = setup({ channel: "none", status: "idle" });
  const reply = router.followup(KEY, "one", notHeld);
  const command = router.command(KEY, { command: "model", model: "sonnet" });
  await finishTyped();
  assert.equal(port.typed[0].command, "text", "the reply is the first thing sent");
  await reply;
  command.catch(() => undefined);
});

test("a_reply_never_goes_to_a_session_the_process_has_already_left", async () => {
  // After /resume or /clear the same Claude process reports a new session id before rk rebinds: the old key
  // must not receive the reply into the new conversation.
  const { port, router, file } = setup({ channel: "ready", status: "idle" });
  file.sessionId = "some-other-session";
  assert.deepEqual(await router.followup(KEY, "for the old session", notHeld), { ok: false, error: "busy" });
  assert.deepEqual(port.pushed, []);
});

test("a_screen_reply_that_would_run_as_a_command_is_refused_and_nothing_is_typed", async () => {
  for (const text of ["/clear", "  /exit now", "!rm -rf ~"]) {
    const { port, router, logs } = setup({ channel: "none", status: "idle" });
    assert.deepEqual(await router.followup(KEY, text, notHeld), { ok: false, error: "command_like" }, text);
    assert.deepEqual(port.typed, []);
    assert.equal(count(logs, "reply_refused"), 1);
    assert.equal(JSON.stringify(logs).includes("rm -rf"), false, "the text is never logged");
  }
  // A reply that merely mentions a path or a command later in the line is ordinary text.
  const ok = setup({ channel: "none", status: "idle" });
  const sent = ok.router.followup(KEY, "please run /clear later", notHeld);
  await ok.finishTyped();
  assert.deepEqual(await sent, { ok: true });
});

test("the_channel_queue_is_capped_per_session_and_the_excess_fails_busy_at_once", async () => {
  const { port, router, flags } = setup({ channel: "ready" });
  flags.asking = true;
  const waiting = [];
  for (let i = 0; i < 20; i += 1) {
    waiting.push(router.followup(KEY, `r${i}`, notHeld));
  }
  const started = Date.now();
  assert.deepEqual(await router.followup(KEY, "over", notHeld), { ok: false, error: "busy" });
  assert.ok(Date.now() - started < TIMINGS.readyWaitMs / 2, "refused without waiting");
  flags.asking = false;
  const results = await Promise.all(waiting);
  assert.ok(results.every((r) => r.ok), "the 20 in line still go");
  assert.equal(port.pushed.length, 20);
  assert.equal(port.pushed.some((p) => p.text === "over"), false);
});

test("a_channel_reply_cancelled_while_waiting_does_not_block_the_next", async () => {
  const { port, router, flags } = setup({ channel: "ready" });
  flags.asking = true;
  const first = router.followup(KEY, "one", notHeld);
  await settle(30);
  router.endSession(KEY);
  assert.equal((await first).error, "cancelled");
  flags.asking = false;
  assert.deepEqual(await router.followup(KEY, "two", notHeld), { ok: true });
  assert.deepEqual(port.pushed.map((p) => p.text), ["two"]);
});

test("the_screen_route_still_waits_for_idle_and_fails_busy", async () => {
  const { port, router } = setup({ channel: "none", status: "busy" });
  assert.deepEqual(await router.followup(KEY, SECRET_TEXT, notHeld), { ok: false, error: "busy" });
  assert.equal(port.typed.length, 0);
  assert.equal(port.pushed.length, 0);
});

test("channel_route_ignores_the_screen_draft_but_screen_does_not", async () => {
  const channel = setup({ channel: "ready", draft: true });
  assert.deepEqual(await channel.router.followup(KEY, SECRET_TEXT, notHeld), { ok: true });
  assert.equal(channel.port.pushed.length, 1, "nothing is typed into the box, so a draft in it is no reason to wait");

  const screen = setup({ channel: "none", draft: true });
  const result = await screen.router.followup(KEY, SECRET_TEXT, notHeld);
  assert.deepEqual(result, { ok: false, error: "laptop_draft" });
});

test("channel_route_takes_a_held_stop_the_way_screen_does", async () => {
  const { port, router, flags } = setup({ channel: "ready" });
  flags.held = true;
  let delivered = 0;
  assert.deepEqual(await router.followup(KEY, SECRET_TEXT, () => (delivered += 1, { ok: true })), { ok: true });
  assert.equal(delivered, 1);
  assert.equal(port.pushed.length, 0);
  assert.equal(port.typed.length, 0);
});

test("channel_unavailable_reply_goes_through_screen_and_logs_the_fallback", async () => {
  const { port, router, logs, finishTyped } = setup({ channel: "unavailable" });
  const result = router.followup(KEY, SECRET_TEXT, notHeld);
  await finishTyped();
  assert.deepEqual(await result, { ok: true });
  assert.equal(port.typed.length, 1, "typed once");
  assert.equal(port.pushed.length, 0);
  assert.equal(count(logs, "reply_route_fallback"), 1);
  assert.deepEqual(routes(logs), ["screen"]);
  assert.equal(JSON.stringify(logs).includes("8841"), false);
});

test("a_channel_lost_at_the_moment_of_sending_falls_back_once_and_types_once", async () => {
  const { port, router, logs, finishTyped } = setup({
    channel: "ready",
    channelResult: { ok: false, error: "channel_unavailable" },
  });
  const result = router.followup(KEY, SECRET_TEXT, notHeld);
  await finishTyped();
  assert.deepEqual(await result, { ok: true });
  assert.equal(port.pushed.length, 1, "tried the channel once");
  assert.equal(port.typed.length, 1, "then typed once");
  assert.equal(count(logs, "reply_route_fallback"), 1);
  assert.deepEqual(routes(logs), ["channel", "screen"]);
});

test("a_fallback_never_types_over_a_dialog", async () => {
  // Unavailable channel, permission dialog open: the Screen gate refuses, nothing is typed.
  const unavailable = setup({ channel: "unavailable", asking: true });
  const first = await unavailable.router.followup(KEY, SECRET_TEXT, notHeld);
  assert.deepEqual(first, { ok: false, error: "busy" });
  assert.equal(unavailable.port.typed.length, 0);
  assert.equal(count(unavailable.logs, "reply_route_fallback"), 1);

  // A channel that fails at the moment of sending, with a dialog up: the gate was passed before the dialog
  // opened, and nothing was typed on top of it afterwards either.
  const lost = setup({ channel: "ready", channelResult: { ok: false, error: "channel_unavailable" } });
  lost.port.channelSend = () => {
    lost.flags.asking = true;
    return Promise.resolve({ ok: false, error: "channel_unavailable" });
  };
  const second = await lost.router.followup(KEY, SECRET_TEXT, notHeld);
  assert.deepEqual(second, { ok: false, error: "busy" });
  assert.equal(lost.port.typed.length, 0);
});

test("a_channel_failure_after_sending_is_not_retried_on_screen", async () => {
  for (const [error, consumed] of [["timeout", true], ["exited", true], ["not_sent", undefined]]) {
    const { port, router, logs } = setup({ channel: "ready", channelResult: { ok: false, error } });
    const result = await router.followup(KEY, SECRET_TEXT, notHeld);
    assert.equal(result.ok, false, error);
    assert.equal(result.error, error);
    assert.equal(result.consumed, consumed, `${error}: consumed`);
    assert.equal(port.pushed.length, 1, `${error}: sent once`);
    assert.equal(port.typed.length, 0, `${error}: never typed as well`);
    assert.equal(count(logs, "reply_route_fallback"), 0);
  }
});

test("a_channel_reply_waits_out_a_dialog_a_hook_announced_before_the_approval_manager_knows", async () => {
  // PermissionRequest has arrived, asking() is still false: the gap the idle gate alone does not see.
  const { port, router } = setup({ channel: "ready" });
  router.onHook(KEY, "PermissionRequest", { tool_name: "Bash", tool_input: { command: "ls" } });
  assert.deepEqual(await router.followup(KEY, SECRET_TEXT, notHeld), { ok: false, error: "busy" });
  assert.equal(port.pushed.length, 0, "nothing pushed while the dialog is open");
  assert.equal(port.typed.length, 0);
  // Its Post hook closes the dialog: the reply goes.
  router.onHook(KEY, "PostToolUse", { tool_name: "Bash", tool_input: { command: "ls" } });
  assert.deepEqual(await router.followup(KEY, SECRET_TEXT, notHeld), { ok: true });
  assert.equal(port.pushed.length, 1);
});
