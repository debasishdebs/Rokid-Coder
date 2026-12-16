const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {
  HOOK_EVENTS,
  installHooks,
  uninstallHooks,
} = require("../dist/settings.js");

function forwarderCommands(settings) {
  const commands = [];
  for (const groups of Object.values(settings.hooks || {})) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (group && typeof group.command === "string") commands.push(group.command);
      if (group && Array.isArray(group.hooks)) {
        for (const hook of group.hooks) {
          if (hook && typeof hook.command === "string") commands.push(hook.command);
        }
      }
    }
  }
  return commands.filter((command) => command.includes("hook-forward.js"));
}

test("install creates a fresh settings file with one forwarder per event", async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "nexus-agentd-settings-"));
  const settingsPath = path.join(tempDir, ".claude", "settings.json");
  try {
    const result = installHooks("E:\\Tools\\Rokid\\wt-agentd\\agentd", { settingsPath });
    assert.equal(result.changed, true);
    assert.equal(result.backupPath, undefined);
    const settings = JSON.parse(await fsp.readFile(settingsPath, "utf8"));
    assert.deepEqual(Object.keys(settings.hooks).sort(), [...HOOK_EVENTS].sort());
    assert.ok(HOOK_EVENTS.includes("PreToolUse"));
    // The wearer is asked on PermissionRequest, which fires only when a
    // decision is needed. Holding on PreToolUse instead asks them about every
    // read and grep a session makes, which is what this install must not do.
    assert.ok(HOOK_EVENTS.includes("PermissionRequest"));
    assert.equal(forwarderCommands(settings).length, HOOK_EVENTS.length);
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test("install preserves unrelated hooks, backs up, and is idempotent; uninstall is surgical", async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "nexus-agentd-settings-"));
  const settingsPath = path.join(tempDir, "settings.json");
  const original = {
    theme: "dark",
    hooks: {
      Stop: [
        {
          matcher: "keep-me",
          hooks: [{ type: "command", command: "node other-hook.js" }],
        },
      ],
    },
  };
  await fsp.writeFile(settingsPath, `${JSON.stringify(original, null, 2)}\n`);
  const fixedNow = () => new Date("2026-07-24T12:34:56");

  try {
    const first = installHooks("E:\\agentd", { settingsPath, now: fixedNow });
    assert.equal(first.changed, true);
    assert.ok(first.backupPath);
    assert.deepEqual(JSON.parse(await fsp.readFile(first.backupPath, "utf8")), original);
    let settings = JSON.parse(await fsp.readFile(settingsPath, "utf8"));
    assert.equal(settings.theme, "dark");
    assert.equal(settings.hooks.Stop[0].hooks[0].command, "node other-hook.js");
    assert.equal(forwarderCommands(settings).length, HOOK_EVENTS.length);

    const backupsBefore = fs.readdirSync(tempDir).filter((name) => name.includes("agentd-backup"));
    const second = installHooks("E:\\agentd", { settingsPath, now: fixedNow });
    assert.equal(second.changed, false);
    const backupsAfter = fs.readdirSync(tempDir).filter((name) => name.includes("agentd-backup"));
    assert.deepEqual(backupsAfter, backupsBefore);

    const removed = uninstallHooks({ settingsPath, now: fixedNow });
    assert.equal(removed.changed, true);
    assert.ok(removed.backupPath);
    settings = JSON.parse(await fsp.readFile(settingsPath, "utf8"));
    assert.equal(settings.theme, "dark");
    assert.equal(settings.hooks.Stop[0].hooks[0].command, "node other-hook.js");
    assert.equal(forwarderCommands(settings).length, 0);
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test("malformed settings abort without writes or backups", async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "nexus-agentd-settings-"));
  const settingsPath = path.join(tempDir, "settings.json");
  const malformed = '{"hooks":';
  await fsp.writeFile(settingsPath, malformed);
  try {
    assert.throws(
      () => installHooks("E:\\agentd", { settingsPath }),
      /Cannot parse Claude settings/,
    );
    assert.equal(await fsp.readFile(settingsPath, "utf8"), malformed);
    assert.deepEqual(await fsp.readdir(tempDir), ["settings.json"]);
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test("install keeps the mode of a private settings file and makes a new one private", { skip: process.platform === "win32" }, async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "nexus-agentd-settings-"));
  const settingsPath = path.join(tempDir, ".claude", "settings.json");
  const before = process.umask(0o022);
  try {
    await fsp.mkdir(path.dirname(settingsPath), { recursive: true });
    await fsp.writeFile(settingsPath, JSON.stringify({ env: { TOKEN: "t" } }), { mode: 0o600 });
    installHooks("/opt/rokid/agentd", { settingsPath });
    assert.equal(fs.statSync(settingsPath).mode & 0o777, 0o600, "a 0600 file stays 0600 under umask 022");
    uninstallHooks({ settingsPath });
    assert.equal(fs.statSync(settingsPath).mode & 0o777, 0o600);
    const fresh = path.join(tempDir, "fresh", "settings.json");
    installHooks("/opt/rokid/agentd", { settingsPath: fresh });
    assert.equal(fs.statSync(fresh).mode & 0o777, 0o600, "a new file is private");
  } finally {
    process.umask(before);
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test("the hook command is one safe shell word even for a path with quotes and shell syntax", { skip: process.platform === "win32" }, async () => {
  const { execFileSync } = require("node:child_process");
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "nexus-agentd-settings-"));
  const settingsPath = path.join(tempDir, "settings.json");
  const root = path.join(tempDir, `it's "odd" $(touch ${path.join(tempDir, "pwned")}) \`x\``);
  try {
    installHooks(root, { settingsPath });
    const settings = JSON.parse(await fsp.readFile(settingsPath, "utf8"));
    const command = forwarderCommands(settings)[0];
    assert.ok(command.startsWith("node '"), command);
    const word = command.slice("node ".length);
    const echoed = execFileSync("sh", ["-c", `printf %s ${word}`], { encoding: "utf8" });
    assert.equal(echoed, path.resolve(root, "dist", "hook-forward.js"));
    assert.equal(fs.existsSync(path.join(tempDir, "pwned")), false, "nothing in the path ran");
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});
