const test = require("node:test");
const assert = require("node:assert/strict");
const {
  ApprovalManager,
  MAX_PENDING_APPROVALS,
  describeTool,
} = require("../dist/approval-manager.js");
const { silentLogger } = require("../dist/logger.js");

class FakeTransport {
  connected = true;
  frames = [];

  sendApprovalRequest(request) {
    if (!this.connected) return false;
    this.frames.push({ ...request });
    return true;
  }

  sendApprovalResolved(requestId, outcome) {
    if (!this.connected) return false;
    this.frames.push({ type: "approval_resolved", v: 1, requestId, outcome });
    return true;
  }
}

function harness(options = {}) {
  const transport = new FakeTransport();
  let nextId = 0;
  const manager = new ApprovalManager({
    transport,
    logger: silentLogger,
    now: () => 1_737_000_000_000,
    requestId: () => `request-${++nextId}`,
    ...options,
  });
  return { manager, transport };
}

function bashHook(overrides = {}) {
  return {
    hook_event_name: "PreToolUse",
    session_id: "session-approval",
    tool_name: "Bash",
    tool_use_id: "tool-use-1",
    tool_input: {
      command: "cd /repo && npm test",
      description: "npm test",
    },
    ...overrides,
  };
}

test("phone allow and deny decisions return Claude's exact PermissionRequest contract", async () => {
  const { manager, transport } = harness();

  const allowed = manager.request(bashHook());
  assert.deepEqual(transport.frames[0], {
    type: "approval_request",
    v: 1,
    requestId: "request-1",
    sessionId: "session-approval",
    tool: "Bash",
    summary: "npm test",
    detail: "cd /repo && npm test",
    createdAt: 1_737_000_000_000,
  });
  manager.handleDecision("not-pending", "deny");
  assert.equal(manager.size, 1);
  manager.handleDecision("request-1", "allow");
  assert.deepEqual(await allowed, {
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: { behavior: "allow" },
    },
  });
  assert.equal(manager.size, 0);
  assert.equal(transport.frames.length, 1, "a decision must not emit approval_resolved");

  const denied = manager.request(bashHook());
  manager.handleDecision("request-2", "deny");
  assert.deepEqual(await denied, {
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: {
        behavior: "deny",
        message: "Denied by the wearer in Nexus Agents.",
      },
    },
  });
  assert.equal(transport.frames.length, 2);
});

test("an allow that arrives after the deadline is refused even before the timer has run", async () => {
  let clock = 1_737_000_000_000;
  // A long timer, so only the deadline can be what refuses the late decision.
  const { manager, transport } = harness({ now: () => clock, timeoutMs: 60_000 });
  const result = manager.request(bashHook());
  clock += 60_000; // the deadline passes; the timer callback has not run
  assert.equal(manager.handleDecision("request-1", "allow"), false, "a late allow does not win");
  assert.deepEqual(await result, {}, "the hook falls through locally, as on a timeout");
  assert.equal(transport.frames.at(-1).outcome, "timeout");
});

test("no phone, timeout, and link loss fall through locally without a decision", async () => {
  const disconnected = harness();
  disconnected.transport.connected = false;
  assert.deepEqual(await disconnected.manager.request(bashHook()), {});
  assert.equal(disconnected.manager.size, 0);
  assert.deepEqual(disconnected.transport.frames, []);

  const timed = harness({ timeoutMs: 20 });
  const timeoutResult = timed.manager.request(bashHook());
  const timeoutGuard = new Promise((_, reject) => {
    setTimeout(() => reject(new Error("approval timeout did not resolve")), 250);
  });
  assert.deepEqual(await Promise.race([timeoutResult, timeoutGuard]), {});
  assert.deepEqual(timed.transport.frames[1], {
    type: "approval_resolved",
    v: 1,
    requestId: "request-1",
    outcome: "timeout",
  });
  assert.equal(timed.manager.size, 0);

  const dropped = harness();
  const dropResult = dropped.manager.request(bashHook());
  dropped.transport.connected = false;
  dropped.manager.onLinkDisconnected();
  assert.deepEqual(await dropResult, {});
  assert.equal(dropped.manager.size, 0);
  assert.equal(dropped.transport.frames.length, 1);
});

test("reconnect resends pending requests and session end resolves them locally", async () => {
  const { manager, transport } = harness();
  const result = manager.request(bashHook());
  manager.onLinkConnected();
  assert.equal(transport.frames.length, 2);
  assert.deepEqual(transport.frames[1], transport.frames[0]);

  manager.resolveSession("another-session");
  assert.equal(manager.size, 1);
  manager.resolveSession("session-approval");
  assert.deepEqual(await result, {});
  assert.deepEqual(transport.frames[2], {
    type: "approval_resolved",
    v: 1,
    requestId: "request-1",
    outcome: "local",
  });
  assert.equal(manager.size, 0);
});

test("pending approvals are bounded at 32 and dispose clears every timer and entry", async () => {
  const { manager, transport } = harness();
  assert.equal(MAX_PENDING_APPROVALS, 32);
  const held = [];
  for (let index = 0; index < MAX_PENDING_APPROVALS; index += 1) {
    held.push(manager.request(bashHook({ session_id: `session-${index}` })));
  }
  assert.equal(manager.size, 32);
  assert.equal(transport.frames.length, 32);
  assert.deepEqual(await manager.request(bashHook({ session_id: "overflow" })), {});
  assert.equal(manager.size, 32);

  manager.dispose();
  assert.equal(manager.size, 0);
  assert.equal(
    transport.frames.filter((frame) => frame.type === "approval_resolved").length,
    32,
  );
  assert.deepEqual(await Promise.all(held), Array.from({ length: 32 }, () => ({})));
});

test("tool descriptions are concise projections rather than whole hook payloads", () => {
  const described = describeTool({
    tool_name: "Edit",
    tool_input: {
      file_path: "E:/repo/src/large.ts",
      old_string: "x".repeat(300),
      new_string: "y".repeat(300),
      unrelated_secret_blob: "must-not-be-copied",
    },
  });
  assert.equal(described.tool, "Edit");
  assert.ok(described.summary.length <= 120);
  assert.ok(described.detail.length <= 400);
  assert.match(described.detail, /file_path/);
  assert.doesNotMatch(described.detail, /must-not-be-copied/);

  const custom = describeTool({
    tool_name: "mcp__example__deploy",
    tool_input: {
      environment: "staging",
      service: "agents-api",
      rollout: { percent: 25 },
    },
  });
  assert.match(custom.summary, /staging/);
  assert.match(custom.detail, /environment: staging/);
  assert.match(custom.detail, /rollout: \{"percent":25\}/);
});

test("approval timeout is the wait limit: 30 minutes by default, and the next request follows a change", async () => {
  const { manager } = harness();
  assert.equal(manager.timeoutMs, 1_800_000);
  manager.setTimeoutMs(45_000);
  assert.equal(manager.timeoutMs, 45_000);
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    manager.setTimeoutMs(bad);
    assert.equal(manager.timeoutMs, 45_000, `${bad} is not a limit`);
  }
  manager.setTimeoutMs(999_999_999_999);
  assert.equal(manager.timeoutMs, 2_147_000_000, "never past what a timer can hold");

  // A request already waiting keeps the lifetime it started with.
  const first = harness({ timeoutMs: 20 });
  const waiting = first.manager.request(bashHook());
  first.manager.setTimeoutMs(60_000);
  assert.deepEqual(await Promise.race([
    waiting,
    new Promise((_, reject) => setTimeout(() => reject(new Error("kept the old lifetime too long")), 250)),
  ]), {});
});

test("a hook that hangs up ends its request locally and tells the phone", async () => {
  const { manager, transport } = harness();
  const closed = new AbortController();
  const result = manager.request(bashHook(), closed.signal);
  assert.equal(manager.size, 1);
  closed.abort("cancelled");
  assert.deepEqual(await result, {});
  assert.equal(manager.size, 0);
  assert.deepEqual(transport.frames.at(-1), {
    type: "approval_resolved",
    v: 1,
    requestId: "request-1",
    outcome: "local",
  });

  const already = new AbortController();
  already.abort("cancelled");
  const fresh = harness();
  assert.deepEqual(await fresh.manager.request(bashHook(), already.signal), {});
  assert.deepEqual(fresh.transport.frames, [], "nothing is asked of the phone for a hook that is gone");

  // An answered request no longer reacts to its hook closing.
  const answered = harness();
  const signal = new AbortController();
  const decided = answered.manager.request(bashHook(), signal.signal);
  answered.manager.handleDecision("request-1", "allow");
  await decided;
  signal.abort("cancelled");
  assert.equal(answered.transport.frames.filter((f) => f.type === "approval_resolved").length, 0);
});

test("provider-native approvals share timeout and link-loss handling without Claude responses", async () => {
  const { manager, transport } = harness({ timeoutMs: 20 });
  const request = {
    type: "approval_request",
    v: 1,
    requestId: "codex:n:NDI",
    sessionId: "codex-thread",
    tool: "Command",
    summary: "npm test",
    detail: "npm test",
    createdAt: 1_737_000_000_000,
  };
  const timed = manager.requestDecision(request);
  assert.deepEqual(transport.frames[0], request);
  assert.equal(await timed, undefined);
  assert.deepEqual(transport.frames[1], {
    type: "approval_resolved",
    v: 1,
    requestId: request.requestId,
    outcome: "timeout",
  });

  const dropped = manager.requestDecision({ ...request, requestId: "codex:n:NDM" });
  transport.connected = false;
  manager.onLinkDisconnected();
  assert.equal(await dropped, undefined);
  assert.equal(transport.frames.length, 3, "link loss must not send a provider decision");
});

test("policy_allow_skips_phone", async () => {
  const { ApprovalPolicy } = require("../dist/approval-policy.js");
  const policy = new ApprovalPolicy();
  const { manager, transport } = harness({ policy });
  const request = (approvalKind) => ({
    type: "approval_request",
    v: 1,
    requestId: `policy-${approvalKind}`,
    sessionId: "session-policy",
    provider: "claude",
    sessionKey: "claude:session-policy",
    approvalKind,
    tool: "Bash",
    summary: "s",
    detail: "d",
    createdAt: 1,
  });

  policy.set("claude:session-policy", "approveAll", true);
  assert.equal(await manager.requestDecision(request("command")), "allow");
  assert.equal(transport.frames.length, 0);
  assert.equal(manager.size, 0);

  // Allowed even with no phone: the wearer already chose to stop being asked.
  transport.connected = false;
  assert.equal(await manager.requestDecision(request("tool")), "allow");

  // A mode that does not cover the request still goes to the phone.
  transport.connected = true;
  policy.set("claude:session-policy", "acceptEdits", false);
  const pending = manager.requestDecision(request("command"));
  assert.equal(transport.frames.length, 1);
  manager.handleDecision("policy-command", "deny");
  assert.equal(await pending, "deny");
});

test("claude_hook_requests_carry_provider_session_key_and_kind_but_not_on_the_wire", async () => {
  const { manager, transport } = harness();
  const edit = manager.request(bashHook({ tool_name: "Edit", tool_input: { file_path: "/repo/a.ts" } }));
  assert.equal("approvalKind" in transport.frames[0], false);
  assert.equal("sessionKey" in transport.frames[0], false);
  assert.equal("provider" in transport.frames[0], false);
  manager.handleDecision("request-1", "allow");
  await edit;
});

test("claude_hook_edit_is_auto_allowed_under_accept_edits_but_bash_is_not", async () => {
  const { ApprovalPolicy } = require("../dist/approval-policy.js");
  const policy = new ApprovalPolicy();
  const { manager, transport } = harness({ policy });
  policy.set("claude:session-approval", "acceptEdits", false);
  const edit = await manager.request(bashHook({ tool_name: "Write", tool_input: { file_path: "/repo/a.ts", content: "x" } }));
  assert.equal(edit.hookSpecificOutput.decision.behavior, "allow");
  assert.equal(transport.frames.length, 0);
  const bash = manager.request(bashHook());
  assert.equal(transport.frames.length, 1);
  manager.handleDecision("request-2", "deny");
  await bash;
});
