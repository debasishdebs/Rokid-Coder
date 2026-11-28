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
  const flags = { asking, held: false };
  const states = new SessionStates(
    (pid) => (pid === PID ? { ...file } : undefined),
    Date.now,
    {
      binding: () => port.binding(),
      held: () => flags.held,
      asking: () => flags.asking,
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
  const finishTyped = async () => {
    await until(() => port.typed.length > 0, 1000, "a typed command");
    written.forEach((cb) => cb(KEY, port.typed[0].cmdId, Date.now()));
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

test("channel_route_keeps_the_session_state_gate_busy_and_dialog", async () => {
  for (const [name, options] of [["busy turn", { status: "busy" }], ["permission dialog", { asking: true }]]) {
    const { port, router } = setup({ channel: "ready", ...options });
    const result = await router.followup(KEY, SECRET_TEXT, notHeld);
    assert.equal(result.ok, false, name);
    assert.equal(result.error, "busy", name);
    assert.equal(port.pushed.length, 0, `${name}: nothing pushed`);
    assert.equal(port.typed.length, 0, `${name}: nothing typed`);
  }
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
