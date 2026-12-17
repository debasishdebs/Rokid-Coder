const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { LauncherHub } = require("../dist/launcher/launcher-hub.js");
const { AttachRegistry } = require("../dist/attach-registry.js");
const { silentLogger } = require("../dist/logger.js");
const { withTempDir } = require("./helpers/daemon.js");
const { RK, until, waitDead, rkEnv, inPty, readJson } = require("./helpers/rk.js");

/** rk claude, with the fake behind it, bound to a real hub; everything is killed afterwards. */
async function withBoundRk(dir, extra, body) {
  const { env, sessionsDir, configDir } = await rkEnv(dir, { FAKE_PIDFILE: path.join(dir, "pids.json"), ...extra });
  const registry = new AttachRegistry({ file: path.join(configDir, "attached.json"), logger: silentLogger });
  const hub = new LauncherHub({ configDir, claudeSessionsDir: sessionsDir, logger: silentLogger, registry });
  // Nothing is pending in these end-to-end runs: agentd says yes to the Enter of an ordinary reply.
  hub.onWriteCheck((key, cmdId, phase) => phase === "enter");
  await hub.start();
  let run;
  let pids;
  try {
    run = inPty(process.execPath, [RK, "claude"], env);
    await run.until("fake-claude ready");
    pids = await until(() => readJson(path.join(dir, "pids.json")), 5000, "the fake's pid file");
    await until(() => hub.binding("claude:sess-e2e"), 5000, "the bind");
    await body({ hub, run, key: "claude:sess-e2e" });
  } finally {
    if (pids) {
      try {
        process.kill(pids.pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
    if (run) {
      run.child.kill("SIGKILL");
      await run.exited;
    }
    if (pids) await waitDead(pids.pid);
    await hub.stop();
  }
}

test("rk_claude_types_glasses_text_and_compact_through_the_hub", async () => {
  await withTempDir(async (dir) => {
    await withBoundRk(dir, { FAKE_SESSION_ID: "sess-e2e", FAKE_BOX: "1" }, async ({ hub, run, key }) => {
      assert.deepEqual(await hub.send(key, { command: "text", text: "hello glasses" }), { ok: true });
      await run.until("reply: hello glasses");
      assert.deepEqual(await hub.send(key, { command: "compact" }), { ok: true });
      await run.until("Compacted");
    });
  });
});

// The fake stays busy long enough for the 100 ms submit check to see it (R145).
test("rk_claude_reports_laptop_draft_to_the_hub", async () => {
  await withTempDir(async (dir) => {
    await withBoundRk(dir, { FAKE_SESSION_ID: "sess-e2e", FAKE_BUSY_MS: "600", FAKE_BOX: "1" }, async ({ hub, run, key }) => {
      assert.equal(hub.laptopDraft(key), false);
      run.write("half");
      await until(() => hub.laptopDraft(key), 3000, "laptop_state draft:true");
      run.write("\r");
      await until(() => !hub.laptopDraft(key), 3000, "laptop_state draft:false");
    });
  });
});

test("rk_claude_hub_cancel_while_waiting_types_nothing", async () => {
  await withTempDir(async (dir) => {
    await withBoundRk(dir, { FAKE_SESSION_ID: "sess-e2e", FAKE_BUSY_MS: "600", FAKE_BOX: "1" }, async ({ hub, run, key }) => {
      run.write("draft");
      await until(() => hub.laptopDraft(key), 3000, "the draft");
      const pending = hub.send(key, { command: "text", text: "never typed" });
      // The socket keeps order: the launcher sees type_command, then cancel_command.
      hub.cancel(key, "cancelled");
      assert.deepEqual(await pending, { ok: false, error: "cancelled" });
      // With the draft submitted the prompt is ready again; a live command would type now.
      run.write("\r");
      await run.until("reply: draft");
      await until(() => !hub.laptopDraft(key), 3000, "the submitted draft to clear");
      await new Promise((resolve) => setTimeout(resolve, 1500));
      assert.equal(run.out.includes("never typed"), false);
      // And the typist is free for the next one.
      assert.deepEqual(await hub.send(key, { command: "text", text: "next one" }), { ok: true });
      await run.until("reply: next one");
    });
  });
});

// R161: the fake shows no dialog, so the model command fails dialog_not_seen
// and Claude's file never moves. A restarted agentd knows nothing of that.
test("uncertainty_survives_agentd_restart_and_blocks_next_command", async () => {
  await withTempDir(async (dir) => {
    await withBoundRk(dir, { FAKE_SESSION_ID: "sess-e2e", FAKE_NO_DIALOG: "1" }, async ({ hub, run, key }) => {
      assert.deepEqual(await hub.send(key, { command: "model", model: "haiku" }), { ok: false, error: "dialog_not_seen" });
      await hub.stop();
      const sessionsDir = path.join(dir, "sessions");
      const configDir = path.join(dir, "rokid-coder");
      const registry = new AttachRegistry({ file: path.join(configDir, "attached.json"), logger: silentLogger });
      const restarted = new LauncherHub({ configDir, claudeSessionsDir: sessionsDir, logger: silentLogger, registry });
      await restarted.start();
      try {
        const binding = await until(() => restarted.binding(key), 8000, "the rebind after the restart");
        assert.equal(binding.uncertain, true, "the launcher said so in its launcher_bind");
        assert.deepEqual(await restarted.send(key, { command: "text", text: "never typed" }), { ok: false, error: "uncertain" });
        // agentd's own false does not clear the launcher's true.
        restarted.setUncertain(key, false);
        assert.deepEqual(await restarted.send(key, { command: "text", text: "never typed" }), { ok: false, error: "uncertain" });
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.equal(run.out.includes("never typed"), false);
      } finally {
        await restarted.stop();
      }
    });
  });
});
