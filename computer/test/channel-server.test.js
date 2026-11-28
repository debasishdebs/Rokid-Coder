"use strict";
/**
 * The reply channel's MCP server against a fake hub socket, and the hub's side of it: the JSON-RPC
 * handshake, the notification, a wrong token, frames before the handshake, and a reply's result.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const net = require("node:net");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const { spawn, spawnSync } = require("node:child_process");
const { ChannelServer, MAX_REPLY_BYTES } = require("../dist/launcher/channel-server.js");
const { LauncherHub } = require("../dist/launcher/launcher-hub.js");
const { AttachRegistry } = require("../dist/attach-registry.js");
const { withTempDir } = require("./helpers/daemon.js");

const TOKEN = "t".repeat(43);
const KEY = "claude:s1";

async function until(check, ms = 3000, what = "condition") {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
const settle = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms));

/** A line-framed client or server side of a socket, collecting what it hears. */
function lines(socket) {
  const side = { socket, frames: [], send: (frame) => socket.write(`${JSON.stringify(frame)}\n`) };
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      side.frames.push(JSON.parse(buffer.slice(0, index)));
      buffer = buffer.slice(index + 1);
    }
  });
  socket.on("error", () => {});
  return side;
}

/** A hub stand-in: accepts one connection and lets the test play the hub. */
async function fakeHub(dir) {
  const socketPath = path.join(dir, "hub.sock");
  const hub = { connections: [], socketPath };
  const server = net.createServer((socket) => hub.connections.push(lines(socket)));
  await new Promise((resolve) => server.listen(socketPath, resolve));
  hub.close = () => {
    for (const c of hub.connections) c.socket.destroy();
    server.close();
  };
  return hub;
}

function rpcSide(server) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const out = [];
  let buffer = "";
  stdout.setEncoding("utf8");
  stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      out.push(JSON.parse(buffer.slice(0, index)));
      buffer = buffer.slice(index + 1);
    }
  });
  return { stdin, stdout, out, send: (msg) => stdin.write(`${JSON.stringify(msg)}\n`) };
}

test("channel_server_speaks_the_mcp_handshake_and_declares_the_capability", async () => {
  await withTempDir(async (dir) => {
    const hub = await fakeHub(dir);
    const rpc = rpcSide();
    const server = new ChannelServer({ stdin: rpc.stdin, stdout: rpc.stdout, socketPath: hub.socketPath, token: TOKEN, reconnectMs: 50 });
    try {
      rpc.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude" } } });
      const init = await until(() => rpc.out.find((m) => m.id === 1), 3000, "initialize result");
      assert.deepEqual(init.result.capabilities.experimental, { "claude/channel": {} });
      assert.equal(init.result.protocolVersion, "2025-06-18");
      assert.equal(init.result.serverInfo.name, "rokid-reply");
      assert.match(init.result.instructions, /wearer typed/);
      rpc.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      assert.deepEqual((await until(() => rpc.out.find((m) => m.id === 2))).result, { tools: [] });
      rpc.send({ jsonrpc: "2.0", id: 3, method: "ping" });
      assert.deepEqual((await until(() => rpc.out.find((m) => m.id === 3))).result, {});
      assert.equal(hub.connections.length, 0, "the hub is not contacted before Claude has initialised the server");
      rpc.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      const conn = await until(() => hub.connections[0], 3000, "hub connection");
      await until(() => conn.frames[0], 3000, "hello");
      assert.deepEqual(conn.frames[0], { type: "channel_hello", v: 1, token: TOKEN });
    } finally {
      server.stop();
      hub.close();
    }
  });
});

test("channel_server_pushes_one_notification_per_reply_and_reports_the_result", async () => {
  await withTempDir(async (dir) => {
    const hub = await fakeHub(dir);
    const rpc = rpcSide();
    const server = new ChannelServer({ stdin: rpc.stdin, stdout: rpc.stdout, socketPath: hub.socketPath, token: TOKEN, reconnectMs: 50 });
    try {
      rpc.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
      rpc.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      const conn = await until(() => hub.connections[0], 3000, "hub connection");
      await until(() => conn.frames[0], 3000, "hello");

      // Before the hub accepts the token, a reply frame is ignored: nothing reaches Claude, nothing answers.
      conn.send({ type: "reply", cmdId: "c0", text: "too early" });
      await settle();
      assert.equal(rpc.out.filter((m) => m.method === "notifications/claude/channel").length, 0);
      assert.equal(conn.frames.length, 1, "no result for a frame that was ignored");

      conn.send({ type: "channel_ok" });
      await until(() => server.ready, 3000, "ready");
      conn.send({ type: "reply", cmdId: "c1", text: "hello from the glasses" });
      await until(() => conn.frames.find((f) => f.type === "reply_result" && f.cmdId === "c1"), 3000, "result");
      assert.deepEqual(conn.frames.find((f) => f.cmdId === "c1"), { type: "reply_result", cmdId: "c1", ok: true });
      const notes = rpc.out.filter((m) => m.method === "notifications/claude/channel");
      assert.equal(notes.length, 1);
      assert.equal(notes[0].params.content, "hello from the glasses");
      assert.equal(notes[0].id, undefined, "a notification has no id");

      // The same command id again is answered ok and pushed no second time.
      conn.send({ type: "reply", cmdId: "c1", text: "hello from the glasses" });
      await until(() => conn.frames.filter((f) => f.cmdId === "c1").length === 2, 3000, "second result");
      assert.equal(rpc.out.filter((m) => m.method === "notifications/claude/channel").length, 1);

      // Over the cap: not sent.
      conn.send({ type: "reply", cmdId: "c2", text: "x".repeat(MAX_REPLY_BYTES + 1) });
      await until(() => conn.frames.find((f) => f.cmdId === "c2"), 3000, "oversize result");
      assert.deepEqual(conn.frames.find((f) => f.cmdId === "c2"), { type: "reply_result", cmdId: "c2", ok: false, error: "not_sent" });
      assert.equal(rpc.out.filter((m) => m.method === "notifications/claude/channel").length, 1);
    } finally {
      server.stop();
      hub.close();
    }
  });
});

async function withHub(body) {
  await withTempDir(async (dir) => {
    const configDir = path.join(dir, "rc");
    const sessionsDir = path.join(dir, "sessions");
    await fsp.mkdir(sessionsDir);
    const events = [];
    const rec = (level) => (event, meta) => events.push({ level, event, meta });
    const logger = { info: rec("info"), warn: rec("warn"), error: rec("error") };
    const registry = new AttachRegistry({ file: path.join(configDir, "attached.json"), logger });
    const hub = new LauncherHub({ configDir, claudeSessionsDir: sessionsDir, logger, registry });
    await hub.start();
    try {
      await body({ hub, sessionsDir, events });
    } finally {
      await hub.stop();
    }
  });
}

async function boundLauncher(t, hub, sessionsDir, { channelToken = TOKEN } = {}) {
  const shell = spawn("sh", ["-c", "sleep 30; :"], { stdio: "ignore" });
  t.after(() => shell.kill("SIGKILL"));
  const grandchild = await until(() => {
    const out = spawnSync("pgrep", ["-P", String(shell.pid)], { encoding: "utf8" }).stdout.trim();
    return out ? Number(out.split("\n")[0]) : undefined;
  }, 3000, "grandchild");
  fs.writeFileSync(
    path.join(sessionsDir, `${grandchild}.json`),
    JSON.stringify({ pid: grandchild, sessionId: "s1", status: "idle", statusUpdatedAt: Date.now() }),
  );
  const socket = net.createConnection(hub.socketPath);
  await new Promise((resolve) => socket.once("connect", resolve));
  const client = lines(socket);
  client.send({ type: "launcher_hello", v: 1, launcherId: "L1", provider: "claude", childPid: shell.pid, ...(channelToken ? { channelToken } : {}) });
  client.send({ type: "launcher_bind", sessionId: "s1" });
  await until(() => client.frames.find((f) => f.type === "bind_accepted"), 3000, "bind");
  return client;
}

async function channelConnection(hub, token = TOKEN) {
  const socket = net.createConnection(hub.socketPath);
  await new Promise((resolve) => socket.once("connect", resolve));
  const side = lines(socket);
  side.closed = false;
  socket.on("close", () => {
    side.closed = true;
  });
  side.send({ type: "channel_hello", v: 1, token });
  return side;
}

test("hub_accepts_the_channel_with_the_right_token_and_returns_results", async (t) => {
  await withHub(async ({ hub, sessionsDir, events }) => {
    const launcher = await boundLauncher(t, hub, sessionsDir);
    assert.equal(hub.channelState(KEY), "none", "started, not connected yet");
    const channel = await channelConnection(hub);
    await until(() => channel.frames.find((f) => f.type === "channel_ok"), 3000, "channel_ok");
    await until(() => launcher.frames.find((f) => f.type === "channel_state" && f.state === "ready"), 3000, "launcher told");
    assert.equal(hub.channelState(KEY), "ready");

    const sent = hub.channelSend(KEY, "cmd-1", "reply text");
    const frame = await until(() => channel.frames.find((f) => f.type === "reply"), 3000, "reply frame");
    assert.deepEqual(frame, { type: "reply", cmdId: "cmd-1", text: "reply text" });
    channel.send({ type: "reply_result", cmdId: "cmd-1", ok: true });
    assert.deepEqual(await sent, { ok: true });

    const failed = hub.channelSend(KEY, "cmd-2", "again");
    await until(() => channel.frames.filter((f) => f.type === "reply").length === 2, 3000, "second reply");
    channel.send({ type: "reply_result", cmdId: "cmd-2", ok: false, error: "not_sent" });
    assert.deepEqual(await failed, { ok: false, error: "not_sent" });

    // A reply while one is in flight is busy; nothing goes out.
    const first = hub.channelSend(KEY, "cmd-3", "one");
    assert.deepEqual(await hub.channelSend(KEY, "cmd-4", "two"), { ok: false, error: "busy" });
    channel.send({ type: "reply_result", cmdId: "cmd-3", ok: true });
    await first;

    // Over the cap is refused before it is sent.
    assert.deepEqual(await hub.channelSend(KEY, "cmd-5", "x".repeat(16 * 1024 + 1)), { ok: false, error: "too_long" });

    const names = events.map((e) => e.event);
    assert.ok(names.includes("channel_start"));
    assert.ok(names.includes("channel_ready"));
    // Counts and classes only: neither the text nor the token is in any line.
    const logged = JSON.stringify(events);
    assert.equal(logged.includes(TOKEN), false);
    assert.equal(logged.includes("reply text"), false);

    // The server going away is "unavailable" and is logged with its class.
    channel.socket.destroy();
    await until(() => hub.channelState(KEY) === "unavailable", 3000, "unavailable");
    assert.deepEqual(await hub.channelSend(KEY, "cmd-6", "late"), { ok: false, error: "channel_unavailable" });
    assert.ok(events.some((e) => e.event === "channel_unavailable" && e.meta.reason === "not_connected"));
  });
});

test("a_channel_server_that_disconnects_with_a_reply_in_flight_settles_it_as_a_timeout", async (t) => {
  await withHub(async ({ hub, sessionsDir }) => {
    await boundLauncher(t, hub, sessionsDir);
    const channel = await channelConnection(hub);
    await until(() => channel.frames.find((f) => f.type === "channel_ok"), 3000, "channel_ok");
    const started = Date.now();
    const sent = hub.channelSend(KEY, "cmd-d1", "reply");
    await until(() => channel.frames.find((f) => f.type === "reply"), 3000, "reply frame");
    // The server may have pushed the reply before it died: the phone must not be told to resend it.
    channel.socket.destroy();
    assert.deepEqual(await sent, { ok: false, error: "timeout" });
    assert.ok(Date.now() - started < 2500, "settled at the disconnect, not by the timeout");
  });
});

test("a_replacement_channel_server_settles_the_reply_in_flight_as_a_timeout", async (t) => {
  await withHub(async ({ hub, sessionsDir }) => {
    await boundLauncher(t, hub, sessionsDir);
    const first = await channelConnection(hub);
    await until(() => first.frames.find((f) => f.type === "channel_ok"), 3000, "first channel_ok");
    const started = Date.now();
    const sent = hub.channelSend(KEY, "cmd-r1", "reply");
    await until(() => first.frames.find((f) => f.type === "reply"), 3000, "reply frame");
    // Claude restarts its server: a second one says hello while the reply is still unanswered.
    const second = await channelConnection(hub);
    await until(() => second.frames.find((f) => f.type === "channel_ok"), 3000, "second channel_ok");
    // The old server may have pushed the reply already: settled at once the way a timeout is (the router
    // spends it, consumed:true), so a retry cannot duplicate it, without waiting out the 5 s.
    assert.deepEqual(await sent, { ok: false, error: "timeout" });
    assert.ok(Date.now() - started < 2500, "settled at the replacement, not by the timeout");
    assert.equal(hub.channelState(KEY), "ready");
    const next = hub.channelSend(KEY, "cmd-r2", "again");
    await until(() => second.frames.find((f) => f.type === "reply"), 3000, "reply goes to the new server");
    second.send({ type: "reply_result", cmdId: "cmd-r2", ok: true });
    assert.deepEqual(await next, { ok: true });
  });
});

test("a_reply_whose_json_frame_exceeds_the_server_line_cap_is_refused_with_too_long", async (t) => {
  await withHub(async ({ hub, sessionsDir }) => {
    await boundLauncher(t, hub, sessionsDir);
    const channel = await channelConnection(hub);
    await until(() => channel.frames.find((f) => f.type === "channel_ok"), 3000, "channel_ok");
    // 16 KiB of control characters is within the text cap and 96 KiB once JSON-escaped.
    const text = "\u0001".repeat(16 * 1024);
    assert.equal(Buffer.byteLength(text), 16 * 1024);
    assert.deepEqual(await hub.channelSend(KEY, "cmd-big", text), { ok: false, error: "too_long" });
    assert.equal(channel.frames.some((f) => f.type === "reply"), false, "nothing was written");
    // A plain text of the same length still goes.
    const ok = hub.channelSend(KEY, "cmd-fine", "x".repeat(16 * 1024));
    await until(() => channel.frames.find((f) => f.type === "reply"), 3000, "fine reply");
    channel.send({ type: "reply_result", cmdId: "cmd-fine", ok: true });
    assert.deepEqual(await ok, { ok: true });
  });
});

test("hub_rejects_a_wrong_token_and_a_launcher_without_a_channel", async (t) => {
  await withHub(async ({ hub, sessionsDir, events }) => {
    const launcher = await boundLauncher(t, hub, sessionsDir);
    const wrong = await channelConnection(hub, "w".repeat(43));
    await until(() => wrong.closed, 3000, "closed");
    assert.equal(wrong.frames.length, 0, "nothing is said to a peer that fails the token");
    assert.equal(hub.channelState(KEY), "none");
    assert.equal(events.some((e) => e.event === "channel_ready"), false);
    assert.deepEqual(await hub.channelSend(KEY, "x1", "hi"), { ok: false, error: "channel_unavailable" });

    // A reply_result before any hello is not a hello: dropped.
    const early = lines(await new Promise((resolve) => { const s = net.createConnection(hub.socketPath); s.once("connect", () => resolve(s)); }));
    early.send({ type: "reply_result", cmdId: "c", ok: true });
    await until(() => early.socket.destroyed, 3000, "early dropped");

    // rk's own report: 10 s without the server is a class, and replies fall back.
    launcher.send({ type: "channel_unavailable", reason: "blocked_banner" });
    await until(() => hub.channelState(KEY) === "unavailable", 3000, "unavailable");
    assert.ok(events.some((e) => e.event === "channel_unavailable" && e.meta.reason === "blocked_banner"));
    launcher.send({ type: "channel_unavailable", reason: "free text with the user's words" });
    await until(() => launcher.socket.destroyed, 3000, "bad reason dropped");
  });
});

test("the_built_channel_server_runs_as_a_process", async (t) => {
  await withHub(async ({ hub }) => {
    const file = path.join(__dirname, "..", "dist", "launcher", "channel-server.js");
    const child = spawn(process.execPath, [file], { env: { ...process.env, ROKID_CHANNEL_SOCKET: hub.socketPath, ROKID_CHANNEL_TOKEN: TOKEN }, stdio: ["pipe", "pipe", "ignore"] });
    t.after(() => child.kill("SIGKILL"));
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    await until(() => out.includes("claude/channel"), 3000, "initialize answer");
    // Without its environment it refuses to start.
    const bare = spawnSync(process.execPath, [file], { env: { PATH: process.env.PATH }, encoding: "utf8" });
    assert.equal(bare.status, 2);
  });
});
