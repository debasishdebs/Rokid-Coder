"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { pairStep } = require("../dist/setup/pair-step.js");

/** A terminal: what was written, lines the test types, and a watcher it drives by hand. */
function terminal() {
  const out = [];
  const lines = [];
  let waiter;
  let lastAt = 0;
  const confirmed = [];
  let handler;
  let stopped = 0;
  return {
    out,
    confirmed,
    stopped: () => stopped,
    io: {
      write: (text) => out.push(text),
      readLine: () => {
        if (lines.length) {
          const entry = lines.shift();
          lastAt = entry.at;
          return Promise.resolve(entry.line);
        }
        return new Promise((resolve) => (waiter = resolve));
      },
      lastLineAt: () => lastAt,
      discardTyped: () => {
        lines.length = 0;
      },
    },
    type(line) {
      if (waiter) {
        const resolve = waiter;
        waiter = undefined;
        lastAt = Date.now();
        resolve(line);
      } else {
        lines.push({ line, at: Date.now() });
      }
    },
    watch: (onStatus) => {
      handler = onStatus;
      return { confirm: (attempt, ok) => confirmed.push([attempt, ok]), stop: () => (stopped += 1) };
    },
    status: (status) => handler(status),
    text: () => out.join(""),
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a_provisional_pin_is_not_reported_as_paired_until_the_phone_commits", async () => {
  const t = terminal();
  const done = pairStep(async () => 1, t.io, t.watch);
  await tick();
  t.status({ attempt: "a1", state: "AWAITING_CONFIRM", code: "123456" });
  await tick();
  t.type("y");
  await tick();
  t.status({ attempt: "a1", state: "PINNED", committed: false });
  await tick();
  assert.doesNotMatch(t.text(), /Paired with/i);
  // The phone could not store the credentials: that is a failure, never a pairing.
  t.status({ attempt: "a1", state: "ABORTED", reason: "storage" });
  await tick();
  assert.doesNotMatch(t.text(), /Paired with/i);
  assert.match(t.text(), /Not paired yet\./);
  t.type("l");
  assert.equal(await done, "later");
});

test("a_code_that_appears_at_the_prompt_is_shown_and_asked_there", async () => {
  const t = terminal();
  const done = pairStep(async () => 1, t.io, t.watch);
  await tick();
  assert.match(t.text(), /Not paired yet\. \[R\]etry/);
  t.status({ attempt: "a1", state: "AWAITING_CONFIRM", code: "123456" });
  await tick();
  assert.match(t.text(), /Pairing code: 123 456 \(123456\)\nDoes your phone show this same code\? Confirm on the phone too\. \[y\/N\] /);
  t.type("y");
  await tick();
  assert.deepEqual(t.confirmed, [["a1", true]]);
  assert.match(t.text(), /Now confirm on the phone\./);
  t.status({ attempt: "a1", state: "PINNED" });
  assert.equal(await done, "paired");
  assert.equal(t.stopped(), 1, "the watcher is released");
});

test("an_n_declines_the_code_and_the_abort_brings_the_menu_back", async () => {
  const t = terminal();
  const done = pairStep(async () => 1, t.io, t.watch);
  await tick();
  t.status({ attempt: "a1", state: "AWAITING_CONFIRM", code: "654321" });
  await tick();
  t.type("n");
  await tick();
  assert.deepEqual(t.confirmed, [["a1", false]]);
  t.status({ attempt: "a1", state: "ABORTED", reason: "mismatch" });
  await tick();
  assert.match(t.text(), /The codes did not match, so nothing was paired\.\nNot paired yet\./);
  t.type("l");
  assert.equal(await done, "later");
});

test("a_second_peer_abort_is_explained_and_a_new_code_is_asked_again", async () => {
  const t = terminal();
  const done = pairStep(async () => 1, t.io, t.watch);
  await tick();
  t.status({ attempt: "a1", state: "AWAITING_CONFIRM", code: "111111" });
  await tick();
  t.status({ attempt: "a1", state: "ABORTED", reason: "second_peer" });
  await tick();
  assert.match(t.text(), /More than one device answered — try again\./);
  t.status({ attempt: "a2", state: "AWAITING_CONFIRM", code: "222222" });
  await tick();
  assert.match(t.text(), /Pairing code: 222 222/);
  t.type("y");
  await tick();
  assert.deepEqual(t.confirmed, [["a2", true]]);
  t.status({ attempt: "a2", state: "PINNED" });
  assert.equal(await done, "paired");
});

test("the_end_of_an_attempt_that_was_never_seen_running_is_not_announced", async () => {
  const t = terminal();
  const done = pairStep(async () => 1, t.io, t.watch);
  await tick();
  // What agentd replays on joining: the last attempt, long over.
  t.status({ attempt: "old", state: "ABORTED", reason: "timeout" });
  await tick();
  assert.equal(t.text().includes("timed out"), false);
  t.type("L");
  assert.equal(await done, "later");
});

test("typing_still_chooses_retry_and_later_and_end_of_input_leaves", async () => {
  const t = terminal();
  let runs = 0;
  const done = pairStep(async () => (runs += 1, runs === 2 ? 0 : 1), t.io, t.watch);
  await tick();
  t.type("r");
  assert.equal(await done, "paired");
  assert.equal(runs, 2);

  const eof = terminal();
  const left = pairStep(async () => 1, eof.io, eof.watch);
  await tick();
  eof.type(undefined);
  assert.equal(await left, "later");
});

test("without_a_watcher_the_prompt_behaves_as_before", async () => {
  const t = terminal();
  const done = pairStep(async () => 1, t.io);
  await tick();
  t.type("t");
  await tick();
  assert.match(t.text(), /tailscale\.com\/download/);
  t.type("l");
  assert.equal(await done, "later");
});

test("a_released_line_reader_leaves_the_terminal_to_a_child_that_inherits_it", async () => {
  const { spawn } = require("node:child_process");
  const script = `
    const { LineReader } = require(${JSON.stringify(require.resolve("../dist/launcher/pair-prompt.js"))});
    const { spawn } = require("node:child_process");
    (async () => {
      const reader = new LineReader(process.stdin);
      console.log("setup read: " + await reader.next());
      reader.close(); // what the setup's io.release() does before agentd pair
      const child = spawn("cat", [], { stdio: ["inherit", "inherit", "inherit"] });
      child.on("exit", () => process.exit(0));
    })();
  `;
  const parent = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "inherit"] });
  let out = "";
  parent.stdout.on("data", (chunk) => (out += chunk));
  parent.stdin.write("menu answer\n");
  await new Promise((resolve) => setTimeout(resolve, 600));
  parent.stdin.write("y\n");
  parent.stdin.end();
  await new Promise((resolve) => parent.on("exit", resolve));
  assert.match(out, /setup read: menu answer/);
  assert.match(out, /^y$/m, "the child got the line typed after setup let go");
});

test("a_line_typed_before_a_code_was_on_screen_never_answers_it", async () => {
  const t = terminal();
  const done = pairStep(async () => 1, t.io, t.watch);
  await tick();
  t.status({ attempt: "a1", state: "AWAITING_CONFIRM", code: "111111" });
  await tick();
  t.type("y"); // the person compares the first code
  t.type("y"); // a second y, typed ahead in the same breath and buffered
  await tick();
  t.status({ attempt: "a1", state: "ABORTED", reason: "mismatch" });
  await tick();
  await new Promise((resolve) => setTimeout(resolve, 5));
  t.status({ attempt: "a2", state: "AWAITING_CONFIRM", code: "222222" });
  await tick();
  assert.deepEqual(t.confirmed, [["a1", true]], "the buffered y did not confirm the second code");
  t.type("y");
  await tick();
  assert.deepEqual(t.confirmed, [["a1", true], ["a2", true]]);
  t.status({ attempt: "a2", state: "PINNED" });
  assert.equal(await done, "paired");
});

test("input_buffered_before_a_code_appears_is_dropped_when_it_does", async () => {
  const t = terminal();
  const done = pairStep(async () => 1, t.io, t.watch);
  await tick();
  // Two lines typed in the same breath at the menu: the first is read, the second waits in the buffer.
  t.type("x");
  t.type("y");
  await tick();
  t.status({ attempt: "a1", state: "AWAITING_CONFIRM", code: "111111" });
  await tick();
  assert.deepEqual(t.confirmed, [], "a y typed before the code was on screen confirms nothing");
  t.type("n");
  await tick();
  assert.deepEqual(t.confirmed, [["a1", false]]);
  t.status({ attempt: "a1", state: "ABORTED", reason: "mismatch" });
  await tick();
  t.type("l");
  assert.equal(await done, "later");
});
