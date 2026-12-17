const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { makeWorld } = require("./fixtures/plugin-cli/harness");
const { parseAnswers } = require("../dist/setup/answers.js");
const { pairStep } = require("../dist/setup/pair-step.js");

test("answers_cannot_confirm_pairing_and_unknown_keys_rejected", () => {
  assert.deepEqual(
    parseAnswers(JSON.stringify({ cli: { claude: "install", codex: "skip" }, legacy: { retireAutostart: true, removeInstallHooks: false }, pairing: "skip", purge: false })),
    { cli: { claude: "install", codex: "skip" }, legacy: { retireAutostart: true, removeInstallHooks: false }, pairing: "skip", purge: false },
  );
  for (const pairing of ["confirm", "yes", true, "y", { confirm: true }]) {
    assert.throws(() => parseAnswers(JSON.stringify({ pairing })), /pairing accepts only "skip"/);
  }
  assert.throws(() => parseAnswers('{"pairConfirm":true}'), /unknown key pairConfirm/);
  assert.throws(() => parseAnswers('{"cli":{"gemini":"install"}}'), /unknown key cli\.gemini/);
  assert.throws(() => parseAnswers('{"legacy":{"retireAutostart":true,"sas":"123456"}}'), /unknown key legacy\.sas/);
  assert.throws(() => parseAnswers('{"cli":{"claude":"yes"}}'), /cli\.claude must be/);
  assert.throws(() => parseAnswers("[]"), /must be an object/);
});

test("pair_step_maps_exit_status_and_offers_fallbacks", async () => {
  const io = (lines) => {
    const out = [];
    return { out, write: (text) => out.push(text), readLine: async () => lines.shift() };
  };
  const runs = (statuses) => {
    const seen = [];
    return { seen, run: async () => (seen.push("pair"), statuses.shift()) };
  };

  let pair = runs([0]);
  let screen = io([]);
  assert.equal(await pairStep(pair.run, screen), "paired");
  assert.equal(pair.seen.length, 1);

  // Not paired: Tailscale prints its steps and asks again; retry and QR re-run `agentd pair`.
  pair = runs([1, 1, 0]);
  screen = io(["t", "r", "q"]);
  assert.equal(await pairStep(pair.run, screen), "paired");
  assert.equal(pair.seen.length, 3);
  const text = screen.out.join("");
  assert.match(text, /\[R\]etry, \[T\]ailscale, \[Q\]R code, or \[L\]ater\?/);
  assert.match(text, /https:\/\/tailscale\.com\/download/);

  for (const lines of [["l"], []]) {
    pair = runs([2]);
    screen = io(lines);
    assert.equal(await pairStep(pair.run, screen), "later");
    assert.match(screen.out.join(""), /run ~\/\.rokid-coder\/bin\/agentd pair\n$/);
  }
});

test("uninstall_keeps_state_unless_purge", async (t) => {
  const world = makeWorld(t);
  await world.seed08();
  world.cli("claude");
  const bundle = world.bundle("1.0.0-test.1");
  assert.equal(world.install(bundle).status, 0);
  const state = world.stateBytes();
  world.clearCalls();

  const run = world.run(["uninstall"]);
  assert.equal(run.status, 0, run.output);
  assert.match(run.stdout, /Your pairings and settings were kept in .*\.nexus-agentd and .*\.rokid-coder/);
  const ops = world.calls().filter((c) => c.op !== "cli").map((c) => c.op);
  assert.deepEqual(ops.slice(0, 2), ["stopCurrent", "removeAutostart"]);
  assert.deepEqual(world.cliState("claude"), { marketplaces: {}, plugins: {} }, "the plugin went first, while its bundle still existed");
  const rc = path.join(world.home, ".rokid-coder");
  for (const gone of ["bin", "env", "install.json"]) assert.ok(!fs.existsSync(path.join(rc, gone)), gone);
  assert.ok(!fs.readFileSync(path.join(world.home, ".zprofile"), "utf8").includes("rokid-coder"));
  assert.deepEqual(world.stateBytes(), state, "the state is kept");
  assert.ok(fs.existsSync(bundle), "on macOS the system dir is the package's to remove");

  assert.equal(world.install(bundle).status, 0);
  const purge = world.run(["uninstall", "--purge", "--yes"]);
  assert.equal(purge.status, 0, purge.output);
  assert.ok(!fs.existsSync(path.join(world.home, ".nexus-agentd")));
  assert.ok(!fs.existsSync(path.join(rc, "tls")));
  assert.ok(!fs.existsSync(path.join(rc, "backups")));
});

test("purge_refuses_a_state_directory_that_is_the_home_or_above_it", async (t) => {
  const { purgeRefusal } = require("../dist/setup/uninstall.js");
  const home = path.join(os.tmpdir(), "someone");
  assert.match(purgeRefusal(home, home), /home directory/);
  assert.match(purgeRefusal(path.dirname(home), home), /contains your home/);
  assert.match(purgeRefusal(path.parse(home).root, home), /filesystem root/);
  assert.match(purgeRefusal(path.join(path.parse(home).root, "data"), home), /too close/);
  assert.equal(purgeRefusal(path.join(home, ".rokid-coder"), home), undefined);
  assert.equal(purgeRefusal(path.join(home, "Documents", "rokid-state"), home), undefined);

  // End to end: a config that points the state at the home directory loses nothing but our own state.
  const world = makeWorld(t);
  await world.seed08();
  world.cli("claude");
  assert.equal(world.install(world.bundle("1.0.0-test.1")).status, 0);
  const keep = path.join(world.home, "keep-me.txt");
  fs.writeFileSync(keep, "mine");
  const configPath = path.join(world.home, ".nexus-agentd", "config.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  config.rokidCoder = { ...(config.rokidCoder || {}), stateDir: world.home };
  fs.writeFileSync(configPath, JSON.stringify(config));
  const purge = world.run(["uninstall", "--purge", "--yes"]);
  assert.equal(purge.status, 0, purge.output);
  assert.match(purge.stdout, /alone: it is your home directory/);
  assert.equal(fs.readFileSync(keep, "utf8"), "mine");
});

test("purge_of_a_custom_state_directory_removes_only_what_is_rokid_coders", async (t) => {
  const world = makeWorld(t);
  await world.seed08();
  world.cli("claude");
  assert.equal(world.install(world.bundle("1.0.0-test.1")).status, 0);
  // The state directory was pointed at a folder that holds the user's own files too.
  const shared = path.join(world.home, "Documents");
  // Generic names (a tls or logs folder) could be the user's own: they are never deleted from such a directory.
  fs.mkdirSync(path.join(shared, "tls"), { recursive: true });
  fs.writeFileSync(path.join(shared, "tls", "server.pem"), "maybe mine");
  fs.mkdirSync(path.join(shared, "logs"), { recursive: true });
  fs.writeFileSync(path.join(shared, "logs", "app.log"), "mine");
  fs.writeFileSync(path.join(shared, "phone-pins.json"), "ours");
  // A folder that happens to carry one of our file names is the user's, whatever it holds.
  fs.mkdirSync(path.join(shared, "agentd.log"), { recursive: true });
  fs.writeFileSync(path.join(shared, "agentd.log", "keep.txt"), "mine");
  fs.writeFileSync(path.join(shared, "notes.txt"), "mine");
  const configPath = path.join(world.home, ".nexus-agentd", "config.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  config.rokidCoder = { ...(config.rokidCoder || {}), stateDir: shared };
  fs.writeFileSync(configPath, JSON.stringify(config));
  const purge = world.run(["uninstall", "--purge", "--yes"]);
  assert.equal(purge.status, 0, purge.output);
  assert.equal(fs.readFileSync(path.join(shared, "notes.txt"), "utf8"), "mine", "the user's file survives");
  assert.ok(!fs.existsSync(path.join(shared, "phone-pins.json")), "a file only Rokid Coder names is gone");
  assert.equal(fs.readFileSync(path.join(shared, "tls", "server.pem"), "utf8"), "maybe mine", "a generic name stays");
  assert.equal(fs.readFileSync(path.join(shared, "logs", "app.log"), "utf8"), "mine", "a generic name stays");
  assert.equal(fs.readFileSync(path.join(shared, "agentd.log", "keep.txt"), "utf8"), "mine", "a folder named like our file stays");
  assert.match(purge.stdout, /Left .*Documents: it also holds files that are not Rokid Coder's/);
});

test("uninstall_stops_and_stays_retryable_when_plugin_removal_fails", async (t) => {
  const world = makeWorld(t);
  await world.seed08();
  const cli = world.cli("claude");
  const bundle = world.bundle("1.0.0-test.1");
  assert.equal(world.install(bundle).status, 0);
  const working = fs.readFileSync(cli, "utf8");
  // The CLI answers its help and list, but refuses to remove anything.
  fs.writeFileSync(
    cli,
    working.replace(/^exec /m, 'case " $* " in *" uninstall "*|*" remove "*) echo "permission denied" >&2; exit 1;; esac\nexec '),
  );
  const state = world.stateBytes();

  const run = world.run(["uninstall"]);
  assert.equal(run.status, 1, run.output);
  assert.match(run.output, /The claude plugin could not be removed: .*permission denied/);
  assert.match(run.output, /Nothing else was removed.*run rokid-setup uninstall again/s);
  assert.doesNotMatch(run.output, /Rokid Coder was removed/);
  assert.ok(world.cliState("claude").plugins["rokid@rokid-coder"], "the plugin is still registered");
  const rc = path.join(world.home, ".rokid-coder");
  for (const kept of ["bin", "env", "install.json"]) assert.ok(fs.existsSync(path.join(rc, kept)), `${kept} is kept`);
  assert.ok(world.manifest(), "the manifest still names the CLIs and bundles to retry with");
  assert.ok(fs.readFileSync(path.join(world.home, ".zprofile"), "utf8").includes("rokid-coder"), "the PATH block is kept");
  assert.deepEqual(world.stateBytes(), state);

  // Once the CLI can remove it again, the same command finishes the job.
  fs.writeFileSync(cli, working);
  const retry = world.run(["uninstall"]);
  assert.equal(retry.status, 0, retry.output);
  assert.deepEqual(world.cliState("claude"), { marketplaces: {}, plugins: {} });
  for (const gone of ["bin", "env", "install.json"]) assert.ok(!fs.existsSync(path.join(rc, gone)), gone);
});

test("uninstall_purge_requires_confirmation", async (t) => {
  const world = makeWorld(t);
  await world.seed08();
  assert.equal(world.install(world.bundle("1.0.0-test.1")).status, 0);
  const refused = world.run(["uninstall", "--purge"]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /confirm with --yes/);
  assert.ok(world.manifest(), "nothing was removed");
  assert.ok(fs.existsSync(path.join(world.home, ".nexus-agentd", "config.json")));
  assert.ok(!world.calls().some((c) => c.op === "removeAutostart"));
});

test("refuses_to_run_as_root", (t) => {
  const world = makeWorld(t);
  for (const args of [["install", "--platform", "darwin", "--bundle", world.bundle("1.0.0-test.1")], ["uninstall"], ["plugins", "sync"]]) {
    const run = world.run(args, { extraEnv: { ROKID_SETUP_FAKE_UID: "0" } });
    assert.equal(run.status, 1);
    assert.equal(run.stderr, "Run Rokid Coder setup as yourself, not as root\n");
    assert.equal(run.stdout, "");
  }
  assert.deepEqual(fs.readdirSync(world.home), [], "nothing was written");
  // The uid seam is a test hook only.
  const real = world.run(["no-such-command"], { extraEnv: { ROKID_SETUP_FAKE_UID: "0", ROKID_SETUP_TEST: "" } });
  assert.match(real.stderr, /^Usage: rokid-setup/);
});

test("purge_refuses_an_alias_of_the_home_directory_that_differs_only_in_case_or_by_a_link", async (t) => {
  const world = makeWorld(t);
  const { purgeRefusal } = require("../dist/setup/uninstall.js");
  const link = path.join(path.dirname(world.home), `home-link-${process.pid}`);
  fs.symlinkSync(world.home, link);
  t.after(() => fs.rmSync(link, { force: true }));
  assert.match(purgeRefusal(link, world.home), /home directory/);
  assert.match(purgeRefusal(path.dirname(link), world.home), /contains your home directory/);
  if (process.platform === "darwin") {
    assert.match(purgeRefusal(world.home.toUpperCase(), world.home), /home directory/);
  }
});

test("a_second_setup_refuses_while_the_first_is_running_and_takes_over_a_stale_lock", async () => {
  const { acquireSetupLock } = require("../dist/setup/setup-lock.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "lock-home-"));
  try {
    const release = acquireSetupLock(home);
    // The same process counts as "running" only for another pid: simulate another process by a live child.
    const { spawnSync } = require("node:child_process");
    const second = spawnSync(process.execPath, ["-e", `
      const { acquireSetupLock } = require(${JSON.stringify(require.resolve("../dist/setup/setup-lock.js"))});
      try { acquireSetupLock(${JSON.stringify(home)}); console.log("acquired"); } catch (e) { console.log("refused: " + e.message); }
    `], { encoding: "utf8", env: { ...process.env, TMPDIR: path.join(home, "other-tmp") } }); // a different TMPDIR changes nothing
    assert.match(second.stdout, /refused: Another Rokid Coder setup is already running/);
    release();
    const third = spawnSync(process.execPath, ["-e", `
      const { acquireSetupLock } = require(${JSON.stringify(require.resolve("../dist/setup/setup-lock.js"))});
      acquireSetupLock(${JSON.stringify(home)}); console.log("acquired");
    `], { encoding: "utf8" });
    assert.match(third.stdout, /acquired/, "a lock whose process has exited is stale and taken over");
    // A lock file that exists but is still empty belongs to a setup that is starting.
    fs.writeFileSync(path.join(home, ".rokid-setup.lock"), "");
    assert.throws(() => acquireSetupLock(home), /is starting/);
    fs.rmSync(path.join(home, ".rokid-setup.lock"));
    // third exited without releasing: the next run must take it over.
    const again = acquireSetupLock(home);
    again();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the_daemon_env_file_carries_a_custom_state_directory_to_the_login_start", () => {
  const { renderEnvFile } = require("../dist/setup/resolve-cli.js");
  assert.match(renderEnvFile("/usr/bin:/bin", "/Users/me/my state"), /^export NEXUS_AGENTD_STATE_DIR='\/Users\/me\/my state'$/m);
  assert.doesNotMatch(renderEnvFile("/usr/bin:/bin"), /NEXUS_AGENTD_STATE_DIR/);
});
