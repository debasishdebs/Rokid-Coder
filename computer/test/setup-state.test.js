const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { makeWorld, treeBytes } = require("./fixtures/plugin-cli/harness");
const {
  stateLocations,
  classify,
  newSnapshotDir,
  writeSnapshot,
  checkSnapshot,
  restoreSnapshot,
  readInventory,
} = require("../dist/setup/state.js");

const NOW = new Date("2026-11-15T10:00:00Z");

/** The program and transaction files, next to the state in the default layout. */
function writeProgramFiles(home) {
  const dir = path.join(home, ".rokid-coder");
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(dir, "bin", "agentd"), "#!/bin/sh\n");
  fs.writeFileSync(path.join(dir, "env"), "export PATH='/usr/bin'\n");
  fs.writeFileSync(path.join(dir, "install.json"), "{}\n");
  fs.writeFileSync(path.join(dir, "setup-journal.json"), "{}\n");
  fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
  fs.writeFileSync(path.join(dir, "logs", "agentd.out"), "log\n");
  fs.writeFileSync(path.join(dir, "launcher.sock"), "");
}

test("snapshot_excludes_program_and_transaction_paths_and_is_0700", async (t) => {
  const world = makeWorld(t);
  await world.seed08();
  writeProgramFiles(world.home);
  const locations = stateLocations(world.home, world.env);
  assert.equal(classify(locations, path.join(world.home, ".rokid-coder", "bin", "agentd")), "PROGRAM");
  assert.equal(classify(locations, path.join(world.home, ".rokid-coder", "backups", "x")), "TRANSACTION");
  assert.equal(classify(locations, path.join(world.home, ".rokid-coder", "tls", "steer.secret")), "STATE");
  assert.equal(classify(locations, path.join(world.home, ".nexus-agentd", "agentd.log")), "OTHER");

  const dir = newSnapshotDir(locations, "0.8.0", NOW);
  assert.equal(path.basename(dir), "20261115T100000Z-0.8.0");
  writeSnapshot(locations, dir, "0.8.0", NOW);
  const rels = readInventory(dir).paths.filter((p) => p.type === "file").map((p) => `${p.root}/${p.rel}`).sort();
  assert.deepEqual(rels, [
    "nexus/config.json",
    "state/settings.json",
    "state/tls/agentd.crt",
    "state/tls/agentd.key",
    "state/tls/phone-pins.json",
    "state/tls/steer.secret",
  ]);
  assert.equal(fs.statSync(path.join(world.home, ".rokid-coder", "backups")).mode & 0o777, 0o700);
  const walk = (p) => {
    const stat = fs.statSync(p);
    if (stat.isDirectory()) {
      assert.equal(stat.mode & 0o777, 0o700, p);
      for (const name of fs.readdirSync(p)) walk(path.join(p, name));
    } else {
      assert.equal(stat.mode & 0o777, 0o600, p);
    }
  };
  walk(dir);
});

test("state_check_is_non_destructive", async (t) => {
  const world = makeWorld(t);
  await world.seed08();
  const locations = stateLocations(world.home, world.env);
  const dir = newSnapshotDir(locations, "0.8.0", NOW);
  writeSnapshot(locations, dir, "0.8.0", NOW);
  const before = { live: world.stateBytes(), snapshot: treeBytes(dir) };
  const result = await checkSnapshot(dir);
  assert.deepEqual(result, { ok: true, pins: 1, machineId: "fixtureMachineIdT7p0q8" });
  assert.deepEqual({ live: world.stateBytes(), snapshot: treeBytes(dir) }, before, "the v3 pins migrate in a copy only");
});

test("restore_puts_back_the_bytes_behind_a_symlinked_state_folder", async (t) => {
  const world = makeWorld(t);
  await world.seed08();
  const locations = stateLocations(world.home, world.env);
  // The tls folder lives elsewhere and is linked into the state directory.
  const tlsLink = path.join(locations.stateDir, "tls");
  const elsewhere = path.join(world.home, "dotfiles-tls");
  fs.cpSync(tlsLink, elsewhere, { recursive: true });
  fs.rmSync(tlsLink, { recursive: true, force: true });
  fs.symlinkSync(elsewhere, tlsLink);
  const pins = path.join(elsewhere, "phone-pins.json");
  const before = fs.readFileSync(pins);
  const dir = newSnapshotDir(locations, "0.8.0", NOW);
  writeSnapshot(locations, dir, "0.8.0", NOW);
  // The new daemon migrates the pins in place, through the link.
  fs.writeFileSync(pins, "migrated to the new format");
  fs.writeFileSync(path.join(elsewhere, "made-by-the-new-daemon.pem"), "new");
  restoreSnapshot(locations, dir, NOW);
  assert.ok(fs.existsSync(path.join(elsewhere, "made-by-the-new-daemon.pem")), "a file added behind the link is never deleted: it may be the user's");
  assert.ok(fs.lstatSync(tlsLink).isSymbolicLink(), "the link is back");
  assert.deepEqual(fs.readFileSync(pins), before, "the bytes behind it are the 0.8.0 ones again");
});

test("state_check_reads_the_pins_when_both_state_locations_are_one_folder", async (t) => {
  const world = makeWorld(t);
  await world.seed08();
  const before = stateLocations(world.home, world.env);
  // One folder holds both the agentd config and the Rokid Coder state.
  fs.cpSync(path.join(before.stateDir, "tls"), path.join(before.nexusDir, "tls"), { recursive: true });
  const configFile = path.join(before.nexusDir, "config.json");
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  config.rokidCoder = { ...(config.rokidCoder || {}), stateDir: before.nexusDir };
  fs.writeFileSync(configFile, JSON.stringify(config));
  const locations = stateLocations(world.home, world.env);
  assert.equal(locations.stateDir, locations.nexusDir);
  const dir = newSnapshotDir(locations, "0.8.0", NOW);
  writeSnapshot(locations, dir, "0.8.0", NOW);
  const result = await checkSnapshot(dir);
  assert.equal(result.ok, true);
  assert.ok(result.pins >= 1, "the pins in the shared folder were read, not an empty folder");
});

test("state_check_never_writes_through_a_symlink_in_the_snapshot", async (t) => {
  const world = makeWorld(t);
  await world.seed08();
  const locations = stateLocations(world.home, world.env);
  const dir = newSnapshotDir(locations, "0.8.0", NOW);
  writeSnapshot(locations, dir, "0.8.0", NOW);
  // A config kept in a dotfiles repo and linked into place: the check re-points its state directory into the
  // scratch copy, which must never be the real file.
  const inSnapshot = path.join(dir, "files", "nexus", "config.json");
  const real = path.join(world.home, "dotfiles-config.json");
  fs.copyFileSync(inSnapshot, real);
  fs.rmSync(inSnapshot);
  fs.symlinkSync(real, inSnapshot);
  const before = fs.readFileSync(real);
  const result = await checkSnapshot(dir);
  assert.equal(result.ok, true);
  assert.deepEqual(fs.readFileSync(real), before, "the real config behind the link is untouched");
});

test("state_check_without_a_config_in_the_snapshot_never_touches_the_live_state_directory", async (t) => {
  const world = makeWorld(t);
  await world.seed08();
  const locations = stateLocations(world.home, world.env);
  const dir = newSnapshotDir(locations, "0.8.0", NOW);
  writeSnapshot(locations, dir, "0.8.0", NOW);
  // A config that was a dangling link: nothing of it reaches the copy.
  fs.rmSync(path.join(dir, "files", "nexus", "config.json"), { force: true });
  const liveHome = fs.mkdtempSync(path.join(world.root, "live-home-"));
  const savedHome = process.env.HOME;
  process.env.HOME = liveHome; // where an unpointed ensureConfig would put its state
  try {
    await checkSnapshot(dir);
  } finally {
    process.env.HOME = savedHome;
  }
  assert.deepEqual(fs.readdirSync(liveHome), [], "the check wrote nothing into the live home");
});

test("restore_with_default_overlapping_layout_keeps_program_and_transaction_paths", async (t) => {
  const world = makeWorld(t);
  await world.seed08();
  const locations = stateLocations(world.home, world.env);
  assert.equal(locations.stateDir, path.join(world.home, ".rokid-coder"));
  const dir = newSnapshotDir(locations, "0.8.0", NOW);
  writeSnapshot(locations, dir, "0.8.0", NOW);
  const snapshotState = world.stateBytes();

  // What the new version did afterwards: program and setup files, a changed pin file, new state.
  writeProgramFiles(world.home);
  const rc = path.join(world.home, ".rokid-coder");
  fs.writeFileSync(path.join(rc, "tls", "phone-pins.json"), '{"version":4,"phones":[]}\n');
  fs.writeFileSync(path.join(rc, "attached.json"), "[]\n");
  fs.mkdirSync(path.join(rc, "sessions"));
  fs.writeFileSync(path.join(rc, "sessions", "a.json"), "{}\n");
  const untouched = (rel) => treeBytes(path.join(rc, rel));
  const program = { bin: untouched("bin"), backups: untouched("backups"), logs: untouched("logs") };
  const files = ["env", "install.json", "setup-journal.json", "launcher.sock"].map((f) => fs.readFileSync(path.join(rc, f), "utf8"));

  const { discarded } = restoreSnapshot(locations, dir, NOW);
  assert.deepEqual(world.stateBytes(), snapshotState, "the state is the snapshot's again");
  assert.deepEqual({ bin: untouched("bin"), backups: treeBytes(path.join(rc, "backups"), { skip: (rel) => rel.includes("discarded") }), logs: untouched("logs") }, program);
  assert.deepEqual(["env", "install.json", "setup-journal.json", "launcher.sock"].map((f) => fs.readFileSync(path.join(rc, f), "utf8")), files);
  assert.match(path.basename(discarded), /-discarded$/);
  assert.deepEqual(Object.keys(treeBytes(discarded)).sort(), ["state/attached.json", "state/sessions/a.json"]);
  assert.ok(!fs.readdirSync(path.join(rc, "tls")).some((name) => name.includes("rokid-")), "no swap leftovers");
});
