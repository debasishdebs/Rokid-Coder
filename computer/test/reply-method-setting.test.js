"use strict";
/** The reply method setting: parse, default, an unknown value dropped, and the round trip over settings_sync. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { PhoneSettingsStore, DEFAULT_ALERT_TIMINGS, parseReplyMethod } = require("../dist/phone-settings.js");
const { withDaemon } = require("./helpers/daemon.js");

const ackFor = (phone, msgId) => phone.waitFor("ack", (frame) => frame.msgId === msgId);

test("reply_method_parse_and_default", () => {
  assert.equal(parseReplyMethod("screen"), "screen");
  assert.equal(parseReplyMethod("channel"), "channel");
  for (const bad of ["Channel", "", "official", 1, null, undefined, {}, []]) {
    assert.equal(parseReplyMethod(bad), undefined, JSON.stringify(bad));
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reply-method-"));
  try {
    const file = path.join(dir, "settings.json");
    const store = new PhoneSettingsStore(file);
    assert.equal(store.get().replyMethod, "screen", "default");
    store.update({ replyMethod: "channel" });
    assert.equal(new PhoneSettingsStore(file).get().replyMethod, "channel", "persisted");
    // A file from before the setting existed, and one carrying a bad value, both read as the default.
    fs.writeFileSync(file, JSON.stringify({ version: 1, waitLimitMs: 600000 }));
    assert.equal(new PhoneSettingsStore(file).get().replyMethod, "screen");
    fs.writeFileSync(file, JSON.stringify({ version: 1, replyMethod: "telepathy" }));
    assert.equal(new PhoneSettingsStore(file).get().replyMethod, "screen");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("settings_sync_reply_method_round_trip_and_unknown_dropped", async () => {
  for (const transport of ["phonelink", "wshub"]) {
    await withDaemon({ transport, tls: true }, async ({ phone, coderDir }) => {
      const base = { type: "settings_sync", v: 2, timings: DEFAULT_ALERT_TIMINGS, waitLimitMs: 900_000 };
      const settingsFile = path.join(coderDir, "settings.json");
      const saved = async () => JSON.parse(await fsp.readFile(settingsFile, "utf8"));

      // Absent: applied, and the default stands.
      phone.send({ ...base, msgId: "rm-none" });
      assert.equal((await ackFor(phone, "rm-none")).result, "applied");
      assert.equal((await saved()).replyMethod, "screen");

      phone.send({ ...base, msgId: "rm-channel", replyMethod: "channel" });
      assert.equal((await ackFor(phone, "rm-channel")).result, "applied");
      assert.equal((await saved()).replyMethod, "channel");

      // Unknown value: the rest of the frame applies, the old value stays.
      phone.send({ ...base, msgId: "rm-bad", waitLimitMs: 600_000, replyMethod: "carrier-pigeon" });
      assert.equal((await ackFor(phone, "rm-bad")).result, "applied");
      const afterBad = await saved();
      assert.equal(afterBad.replyMethod, "channel", "old value stays");
      assert.equal(afterBad.waitLimitMs, 600_000, "the rest of the frame applied");

      // Absent again leaves it alone; screen switches back.
      phone.send({ ...base, msgId: "rm-absent" });
      await ackFor(phone, "rm-absent");
      assert.equal((await saved()).replyMethod, "channel");
      phone.send({ ...base, msgId: "rm-screen", replyMethod: "screen" });
      await ackFor(phone, "rm-screen");
      assert.equal((await saved()).replyMethod, "screen");
    });
  }
});
