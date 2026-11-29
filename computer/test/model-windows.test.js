"use strict";
/** The context window shown for a session: looked up from the record's model, corrected by what it has used. */
const test = require("node:test");
const assert = require("node:assert/strict");
const { contextWindowFor } = require("../dist/model-windows.js");
const { extractTranscriptUpdate } = require("../dist/transcript.js");

const record = (model, tokens) => ({
  type: "assistant",
  message: { role: "assistant", model, content: [{ type: "text", text: "ok" }], usage: { input_tokens: tokens } },
});
const contextOf = (model, tokens) => extractTranscriptUpdate(record(model, tokens), 1).context;

test("sonnet_5_5_with_48k_used_has_a_1m_window", () => {
  assert.deepEqual(contextOf("claude-sonnet-5-5", 48_000), { used: 48_000, window: 1_000_000 });
});

test("a_1m_suffix_means_1m", () => {
  assert.equal(contextWindowFor("claude-sonnet-5-5[1m]", 10), 1_000_000);
  assert.equal(contextWindowFor("claude-haiku-4-5[1m]", 10), 1_000_000);
});

test("the_claude_5_family_is_1m_and_haiku_4_5_and_older_are_200k", () => {
  for (const model of ["claude-opus-5", "claude-fable-5", "claude-sonnet-5-5"]) {
    assert.equal(contextWindowFor(model, 1000), 1_000_000, model);
  }
  for (const model of ["claude-haiku-4-5", "claude-haiku-4-5-20251001", "claude-sonnet-4-5", "claude-opus-4-1", "claude-3-opus"]) {
    assert.equal(contextWindowFor(model, 1000), 200_000, model);
  }
});

test("an_unknown_model_is_200k_until_its_use_says_otherwise", () => {
  assert.equal(contextWindowFor("mystery-model", 150_000), 200_000);
  assert.equal(contextWindowFor("", 150_000), 200_000);
  assert.equal(contextWindowFor("mystery-model", 278_000), 1_000_000, "self-correction");
  assert.equal(contextWindowFor("claude-haiku-4-5", 278_000), 1_000_000, "evidence beats the catalog");
});

test("beyond_the_last_tier_the_window_is_the_use_itself", () => {
  assert.equal(contextWindowFor("claude-sonnet-5-5", 1_200_000), 1_200_000);
  assert.equal(contextWindowFor("x", 1_000_000), 1_000_000);
});

test("a_model_switch_mid_transcript_changes_the_window", () => {
  const first = contextOf("claude-haiku-4-5", 60_000);
  const second = contextOf("claude-sonnet-5-5", 60_000);
  assert.equal(first.window, 200_000);
  assert.equal(second.window, 1_000_000, "the latest record's model is followed");
});

test("no_result_ever_has_used_above_the_window", () => {
  for (const model of ["claude-sonnet-5-5", "claude-haiku-4-5", "unknown", "", "claude-opus-4-1", "claude-sonnet-5-5[1m]"]) {
    for (const used of [1, 199_999, 200_000, 200_001, 278_000, 999_999, 1_000_000, 1_000_001, 3_500_000]) {
      const window = contextWindowFor(model, used);
      assert.ok(window >= used, `${model} ${used} -> ${window}`);
    }
  }
});
