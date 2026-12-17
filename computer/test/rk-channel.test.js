"use strict";
/**
 * `rk claude` with the reply method "channel": the argument list with and without the setting, the
 * per-session config file (0600, removed on exit), the development-channel warning accepted once and
 * only when seen, and the verdict rk reports to the hub. The fake Claude never starts the channel server
 * itself; where a test needs it, the test starts it from the generated config, as Claude would.
 */
const test = require("node:test");
const { afterEach } = test;
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { LauncherHub } = require("../dist/launcher/launcher-hub.js");
const { AttachRegistry } = require("../dist/attach-registry.js");
const { silentLogger } = require("../dist/logger.js");
const { readReplyMethod, wantsChannel, prepareChannelLaunch, ChannelScreenWatcher, squashScreen } = require("../dist/launcher/channel-launch.js");
const { withTempDir } = require("./helpers/daemon.js");
const { RK, until, rkEnv, inPty, readJson, killLive } = require("./helpers/rk.js");

afterEach(killLive);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function setReplyMethod(configDir, replyMethod) {
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(configDir, "settings.json"), JSON.stringify({ version: 1, replyMethod }));
}

async function startRk(dir, { method, args = [], extra = {} } = {}) {
  const { env, configDir, sessionsDir } = await rkEnv(dir, {
    FAKE_PIDFILE: path.join(dir, "pids.json"),
    FAKE_ARGV_FILE: path.join(dir, "argv.json"),
    ...extra,
  });
  if (method) setReplyMethod(configDir, method);
  const run = inPty(process.execPath, [RK, "claude", ...args], env);
  await run.until("fake-claude ready");
  const argv = await until(() => readJson(path.join(dir, "argv.json")), 5000, "argv");
  return { run, env, configDir, sessionsDir, argv };
}

test("arguments_are_unchanged_when_the_method_is_screen_or_unset", async () => {
  for (const method of [undefined, "screen"]) {
    await withTempDir(async (dir) => {
      const { run, argv, configDir } = await startRk(dir, { method, args: ["--model", "haiku", "a b"] });
      assert.deepEqual(argv, ["--model", "haiku", "a b"]);
      assert.equal(fs.existsSync(path.join(configDir, "channel")), false, "no channel files");
      run.write("/exit 0\r");
      await run.exited;
    });
  }
});

test("channel_arguments_config_file_mode_and_removal_on_exit", async () => {
  await withTempDir(async (dir) => {
    const { run, argv, configDir } = await startRk(dir, { method: "channel", args: ["--model", "haiku", "a b"] });
    // The user's arguments come first and untouched; the channel flags follow them.
    assert.deepEqual(argv.slice(0, 3), ["--model", "haiku", "a b"]);
    assert.equal(argv[3], "--mcp-config");
    const file = argv[4];
    assert.equal(argv[5], "--dangerously-load-development-channels");
    assert.equal(argv[6], "server:rokid-reply");
    assert.equal(argv.length, 7);
    assert.equal(path.dirname(file), path.join(configDir, "channel"));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const config = readJson(file);
    const server = config.mcpServers["rokid-reply"];
    assert.equal(server.command, process.execPath);
    assert.ok(fs.existsSync(server.args[0]) && server.args[0].endsWith(path.join("launcher", "channel-server.js")));
    assert.equal(server.env.ROKID_CHANNEL_SOCKET, path.join(configDir, "launcher.sock"));
    assert.ok(server.env.ROKID_CHANNEL_TOKEN.length >= 32);
    // The token is not on Claude's command line, where any process could list it.
    assert.equal(argv.join(" ").includes(server.env.ROKID_CHANNEL_TOKEN), false);
    run.write("/exit 0\r");
    await run.exited;
    assert.equal(fs.existsSync(file), false, "removed on exit");
  });
});

test("channel_flags_stay_clear_of_a_terminator_and_headless_runs_get_none", async () => {
  assert.equal(wantsChannel(["-p", "hi"]), false);
  assert.equal(wantsChannel(["--print"]), false);
  assert.equal(wantsChannel(["--version"]), false);
  assert.equal(wantsChannel(["--", "-p"]), true, "after the terminator it is a prompt");
  assert.equal(wantsChannel(["--model", "x"]), true);
  // Subcommands reject the channel flags ("unknown option"): no flags, Screen.
  for (const sub of [["mcp", "list"], ["doctor"], ["update"], ["upgrade"], ["plugin", "list"], ["mcp", "add", "x", "--", "npx", "srv"], ["mcp", "get", "zz"], ["--model", "x", "mcp", "list"], ["--add-dir", "a", "--verbose", "doctor"], ["--resume", "abc", "--model=m", "update"]]) {
    assert.equal(wantsChannel(sub), false, `subcommand: ${sub.join(" ")}`);
  }
  // Interactive sessions: no positional at all, or a prompt.
  for (const ok of [[], ["--resume", "abc"], ["-r", "abc"], ["--continue"], ["-c"], ["--model", "x", "--permission-mode", "plan"], ["--resume"], ["fix the bug"], ["--model", "x", "fix the bug"], ["--add-dir", "a", "b", "--verbose"]]) {
    assert.equal(wantsChannel(ok), true, `session: ${ok.join(" ")}`);
  }
  assert.equal(wantsChannel(["--brand-new-option", "mcp", "list"]), false, "an unknown option: unsure, so no flags");
  await withTempDir(async (dir) => {
    const serverFile = path.join(dir, "server.js");
    fs.writeFileSync(serverFile, "");
    const launch = prepareChannelLaunch({ configDir: dir, args: ["--model", "x", "--", "-hello"], launcherId: "L9", serverFile });
    assert.deepEqual(launch.args.slice(0, 2), ["--model", "x"]);
    assert.deepEqual(launch.args.slice(-2), ["--", "-hello"]);
    assert.ok(launch.args.indexOf("--mcp-config") < launch.args.indexOf("--"));
    launch.cleanup();
    launch.cleanup();
    assert.equal(fs.existsSync(launch.configFile), false);
    assert.throws(() => prepareChannelLaunch({ configDir: dir, args: [], launcherId: "L9", serverFile: path.join(dir, "missing.js") }));
  });
});

test("reply_method_is_read_from_the_settings_file_and_anything_else_is_screen", async () => {
  await withTempDir(async (dir) => {
    assert.equal(readReplyMethod(dir), "screen");
    fs.writeFileSync(path.join(dir, "settings.json"), "{ not json");
    assert.equal(readReplyMethod(dir), "screen");
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ replyMethod: "channel" }));
    assert.equal(readReplyMethod(dir), "channel");
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ replyMethod: "Channel" }));
    assert.equal(readReplyMethod(dir), "screen");
  });
});

test("the_warning_screen_is_accepted_once_and_only_when_seen", async () => {
  await withTempDir(async (dir) => {
    const { run } = await startRk(dir, { method: "channel", extra: { FAKE_CHANNEL_WARNING: "1" } });
    await run.until("channel warning accepted", 5000);
    // Once: a second look at the same screen does not press Enter again.
    await sleep(600);
    assert.equal(run.out.split("channel warning accepted").length - 1, 1);
    run.write("/exit 0\r");
    await run.exited;
  });
  await withTempDir(async (dir) => {
    const ack = path.join(dir, "ack.txt");
    const { run } = await startRk(dir, { method: "channel", extra: { FAKE_INPUT_ACK_FILE: ack } });
    await sleep(1200);
    assert.equal(fs.existsSync(ack), false, "no screen seen, no key pressed");
    run.write("/exit 0\r");
    await run.exited;
  });
  // The watcher on its own: wording matched after escapes and spacing are stripped, window honoured.
  const pressed = [];
  const timers = [];
  let now = 0;
  const watcher = new ChannelScreenWatcher({ accept: () => pressed.push(1), setTimer: (fn) => timers.push(fn), now: () => now });
  watcher.push("\x1b[1mWARNING:\x1b[0m Loading development ");
  watcher.push("channels\r\n--dangerously-load-development-channels is for local channel development\r\n");
  assert.equal(timers.length, 0, "the option has not been seen");
  watcher.push("\x1b[36m❯ 1. I am using this for local development\x1b[0m");
  watcher.push("❯ 1. I am using this for local development");
  assert.equal(timers.length, 1, "armed once");
  timers.forEach((fn) => fn());
  assert.equal(pressed.length, 1);
  now = 31_000;
  const late = new ChannelScreenWatcher({ accept: () => pressed.push(1), setTimer: (fn) => timers.push(fn), now: () => (now += 40_000) });
  late.push("Loading development channels I am using this for local development");
  assert.equal(late.acceptedWarning, false, "past the window nothing is pressed");
  assert.equal(squashScreen("\x1b[2K a\x1b[1;2H b\n c"), "abc");
});

test("the_warning_watcher_does_not_press_enter_at_a_live_prompt_that_quotes_the_warning", async () => {
  const pressed = [];
  const timers = [];
  const watcher = new ChannelScreenWatcher({ accept: () => pressed.push(1), setTimer: (fn) => timers.push(fn), now: () => 0 });
  const quoted = "Loading development channels\r\n  1. I am using this for local development\r\n";
  // The phrases are in the transcript, without the dialog's cursor on the option.
  watcher.push(quoted);
  timers.forEach((fn) => fn());
  assert.deepEqual(pressed, [], "no cursor on the option: not the dialog");
});

test("the_warning_watcher_rechecks_the_live_screen_before_it_presses_enter", async () => {
  const phrases = "Loading development channels\r\n❯ 1. I am using this for local development\r\n";
  // A resumed transcript that merely contains both phrases, then the screen moves on within the 300 ms.
  {
    const pressed = [];
    const timers = [];
    const watcher = new ChannelScreenWatcher({ accept: () => pressed.push(1), setTimer: (fn) => timers.push(fn), now: () => 0 });
    watcher.push(phrases);
    assert.equal(timers.length, 1, "armed by the phrases");
    watcher.push("\x1b[2J\x1b[H> an ordinary prompt\r\n");
    timers.forEach((fn) => fn());
    assert.deepEqual(pressed, [], "the warning is no longer on screen: no Enter");
    assert.equal(watcher.acceptedWarning, false);
    // The real warning then arrives, and is accepted exactly once.
    watcher.push(phrases);
    assert.equal(timers.length, 2);
    timers[1]();
    timers[1]();
    assert.equal(pressed.length, 1);
    assert.equal(watcher.acceptedWarning, true);
    watcher.push(phrases);
    assert.equal(timers.length, 2, "never armed again after the first accept");
  }
  // The window passing between the match and the Enter drops it.
  {
    const pressed = [];
    const timers = [];
    let now = 0;
    const watcher = new ChannelScreenWatcher({ accept: () => pressed.push(1), setTimer: (fn) => timers.push(fn), now: () => now });
    watcher.push(phrases);
    now = 31_000;
    timers[0]();
    assert.deepEqual(pressed, []);
  }
});

test("rk_reports_the_verdict_the_hub_logs_ready_not_connected_and_spawn_failed", async (t) => {
  // Ready: the channel server (started from the generated config, as Claude would) connects within the window.
  await withTempDir(async (dir) => {
    const events = [];
    const rec = (level) => (event, meta) => events.push({ level, event, meta });
    const logger = { info: rec("info"), warn: rec("warn"), error: rec("error") };
    const { env, configDir, sessionsDir } = await rkEnv(dir, {
      FAKE_ARGV_FILE: path.join(dir, "argv.json"),
      ROKID_RK_CHANNEL_READY_MS: "800",
    });
    setReplyMethod(configDir, "channel");
    const registry = new AttachRegistry({ file: path.join(configDir, "attached.json"), logger: silentLogger });
    const hub = new LauncherHub({ configDir, claudeSessionsDir: sessionsDir, logger, registry });
    await hub.start();
    t.after(() => hub.stop());
    const run = inPty(process.execPath, [RK, "claude"], env);
    await run.until("fake-claude ready");
    const argv = await until(() => readJson(path.join(dir, "argv.json")), 5000, "argv");
    await until(() => events.some((e) => e.event === "channel_start"), 3000, "channel_start");
    const server = readJson(argv[argv.indexOf("--mcp-config") + 1]).mcpServers["rokid-reply"];
    const child = spawn(server.command, server.args, { env: { ...process.env, ...server.env }, stdio: ["pipe", "ignore", "ignore"] });
    t.after(() => child.kill("SIGKILL"));
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    await until(() => events.some((e) => e.event === "channel_ready"), 3000, "channel_ready");
    await sleep(1200);
    assert.equal(events.some((e) => e.event === "channel_unavailable"), false, "connected inside the window: no verdict against it");
    assert.equal(JSON.stringify(events).includes(server.env.ROKID_CHANNEL_TOKEN), false, "the token is never logged");
    run.write("/exit 0\r");
    await run.exited;
  });

  // Never connects: not_connected, after the window.
  await withTempDir(async (dir) => {
    const events = [];
    const rec = (level) => (event, meta) => events.push({ level, event, meta });
    const { env, configDir, sessionsDir } = await rkEnv(dir, { ROKID_RK_CHANNEL_READY_MS: "400" });
    setReplyMethod(configDir, "channel");
    const registry = new AttachRegistry({ file: path.join(configDir, "attached.json"), logger: silentLogger });
    const hub = new LauncherHub({ configDir, claudeSessionsDir: sessionsDir, logger: { info: rec("info"), warn: rec("warn"), error: rec("error") }, registry });
    await hub.start();
    t.after(() => hub.stop());
    const run = inPty(process.execPath, [RK, "claude"], env);
    await run.until("fake-claude ready");
    await until(() => events.find((e) => e.event === "channel_unavailable"), 4000, "channel_unavailable");
    assert.equal(events.find((e) => e.event === "channel_unavailable").meta.reason, "not_connected");
    run.write("/exit 0\r");
    await run.exited;
  });

  // The config cannot be written: spawn_failed, the session still starts, on its own arguments.
  await withTempDir(async (dir) => {
    const events = [];
    const rec = (level) => (event, meta) => events.push({ level, event, meta });
    const { env, configDir, sessionsDir } = await rkEnv(dir, { FAKE_ARGV_FILE: path.join(dir, "argv.json") });
    setReplyMethod(configDir, "channel");
    fs.writeFileSync(path.join(configDir, "channel"), "in the way");
    const registry = new AttachRegistry({ file: path.join(configDir, "attached.json"), logger: silentLogger });
    const hub = new LauncherHub({ configDir, claudeSessionsDir: sessionsDir, logger: { info: rec("info"), warn: rec("warn"), error: rec("error") }, registry });
    await hub.start();
    t.after(() => hub.stop());
    const run = inPty(process.execPath, [RK, "claude", "--model", "x"], env);
    await run.until("fake-claude ready");
    assert.deepEqual(readJson(path.join(dir, "argv.json")), ["--model", "x"]);
    await until(() => events.find((e) => e.event === "channel_unavailable"), 4000, "channel_unavailable");
    assert.equal(events.find((e) => e.event === "channel_unavailable").meta.reason, "spawn_failed");
    run.write("/exit 0\r");
    await run.exited;
  });
});
