const test = require("node:test");
const assert = require("node:assert/strict");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const tls = require("node:tls");
const { configPath, ensureConfig, saveConfig } = require("../dist/config.js");
const { SessionStore } = require("../dist/session-store.js");
const { agentCert, phoneCert } = require("./helpers/tls.js");
const { PinStore } = require("../dist/tls.js");
const {
  buildPhoneDialTargets,
  MAX_PHONE_SESSIONS_PER_PROVIDER,
  PhoneLink,
  REFUSAL_RECONNECT_DELAY_MS,
} = require("../dist/phone-link.js");

const config = {
  token: "phone-link-token",
  wsPort: 8792,
  httpPort: 8791,
  machineId: "machine-phone-link",
  machineName: "phone-link-pc",
  phoneHosts: [],
  tailnetDiscovery: false,
};

function loggerHarness() {
  const entries = [];
  return {
    entries,
    logger: {
      info(event, meta) { entries.push({ level: "info", event, meta }); },
      warn(event, meta) { entries.push({ level: "warn", event, meta }); },
      error(event, meta) { entries.push({ level: "error", event, meta }); },
    },
  };
}

function collectLines(socket) {
  const lines = [];
  const waiters = [];
  let buffer = "";
  socket.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) {
        const message = JSON.parse(line);
        lines.push(message);
        for (let index = waiters.length - 1; index >= 0; index -= 1) {
          if (waiters[index].predicate(message)) {
            const [{ resolve, timer }] = waiters.splice(index, 1);
            clearTimeout(timer);
            resolve(message);
          }
        }
      }
      newline = buffer.indexOf("\n");
    }
  });
  lines.waitFor = (predicate, timeoutMs = 1000) => {
    const existing = lines.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("timed out waiting for phone-link frame")),
        timeoutMs,
      );
      waiters.push({ predicate, resolve, timer });
    });
  };
  return lines;
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

async function waitUntil(predicate, message, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(message);
}

async function closeServer(server, sockets) {
  for (const socket of sockets) socket.destroy();
  await new Promise((resolve) => server.close(resolve));
}

// Teardown of the fake phone servers can race a in-flight frame promise; a
// stray rejection then fails the whole file with no diagnostic at all. Keep
// the noise visible in the output without letting it kill the process.
process.on("unhandledRejection", (reason) => {
  console.error("phone-link test unhandled rejection:", reason);
});

/** The test phone paired earlier (by SAS): a window no longer pins a phone on its hello. */
let phoneFingerprint;
test.before(async () => {
  phoneFingerprint = (await phoneCert("phone")).fingerprint256;
});
function pairingPins() {
  const pins = new PinStore();
  pins.add(phoneFingerprint);
  return pins;
}

function createLink(overrides = {}) {
  const logs = loggerHarness();
  const store = new SessionStore(config, logs.logger);
  const link = new PhoneLink({
    pins: pairingPins(),
    config,
    store,
    logger: logs.logger,
    detailProvider: async () => [],
    // Never the real discovery port: announcing on 8793 makes any actual
    // phone on the LAN answer mid-test and dial into the assertions.
    discoveryPort: 48793,
    ...overrides,
  });
  return { link, store, logs };
}

test("discovered targets are deduplicated by host against static and backing-off targets", () => {
  const discovered = ["100.64.1.2:8792", "100.64.1.2:8792"];

  assert.deepEqual(
    buildPhoneDialTargets(["100.64.1.2"], discovered),
    [{ host: "100.64.1.2", port: 8792, name: "100.64.1.2" }],
  );
  assert.deepEqual(
    buildPhoneDialTargets(["100.64.1.2:18792"], discovered),
    [{ host: "100.64.1.2", port: 18792, name: "100.64.1.2" }],
  );
  assert.deepEqual(buildPhoneDialTargets([], discovered), [
    { host: "100.64.1.2", port: 8792, name: "100.64.1.2" },
  ]);
  assert.deepEqual(buildPhoneDialTargets([], discovered, new Set(["100.64.1.2"])), []);
});

test("disabled tailnet discovery does not invoke the peer scanner", async () => {
  let scans = 0;
  const { link, store } = createLink({
    config: { ...config, tailnetDiscovery: false },
    tailnetDiscovery: {
      async discover() {
        scans += 1;
        return ["100.64.1.2:8792"];
      },
    },
  });
  try {
    await link.refreshTargets();
    assert.equal(scans, 0);
  } finally {
    link.stop();
    store.dispose();
  }
});

test("phone target refresh picks up disk changes and keeps the last good list on corruption", async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "nexus-agentd-phone-link-"));
  const sockets = [];
  let connections = 0;
  const server = tls.createServer(await phoneCert("phone"), (socket) => {
    sockets.push(socket);
    connections += 1;
    collectLines(socket);
  });
  const port = await listen(server);
  const diskConfig = ensureConfig(tempDir);
  diskConfig.tailnetDiscovery = false;
  saveConfig(diskConfig, tempDir);
  let now = 30_000;
  let scans = 0;
  const { link, store } = createLink({
    config: diskConfig,
    configFilePath: configPath(tempDir),
    now: () => now,
    reconnectDelayMs: 10_000,
    tailnetDiscovery: {
      async discover() {
        scans += 1;
        return [];
      },
    },
  });

  try {
    link.start();
    await link.refreshTargets();
    diskConfig.phoneHosts = [`127.0.0.1:${port}`];
    saveConfig(diskConfig, tempDir);

    await link.refreshTargets();
    await waitUntil(() => connections === 1, "hot-reloaded target was not dialed");
    sockets[0].destroy();
    await waitUntil(() => !link.socket, "first hot-reload connection did not close");

    now += 10_000;
    await fsp.writeFile(configPath(tempDir), "{partial");
    await link.refreshTargets();
    await waitUntil(() => connections === 2, "last good target was not retained");
    assert.equal(scans, 0);
  } finally {
    link.stop();
    store.dispose();
    await closeServer(server, sockets);
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test("static phone targets dial and complete the existing handshake", async () => {
  const sockets = [];
  let acceptConnection;
  const accepted = new Promise((resolve) => { acceptConnection = resolve; });
  const server = tls.createServer(await phoneCert("phone"), (socket) => {
    sockets.push(socket);
    acceptConnection({ socket, lines: collectLines(socket) });
  });
  const port = await listen(server);
  const { link, store } = createLink({
    config: { ...config, phoneHosts: [`127.0.0.1:${port}`] },
  });

  try {
    link.start();
    const { socket, lines } = await accepted;
    const hello = await lines.waitFor((frame) => frame.type === "hello");
    assert.equal(hello.machineId, config.machineId);
    assert.equal(hello.token, config.token);
    socket.write('{"type":"hello_ack","v":1}\n');
    await waitUntil(() => link.connected, "static target did not authenticate");
    await lines.waitFor((frame) => frame.type === "snapshot");
  } finally {
    link.stop();
    store.dispose();
    await closeServer(server, sockets);
  }
});

test("static phone refusal backoff prevents an immediate redial", async () => {
  const sockets = [];
  let connections = 0;
  const server = tls.createServer(await phoneCert("phone"), (socket) => {
    sockets.push(socket);
    connections += 1;
    const lines = collectLines(socket);
    void lines.waitFor((frame) => frame.type === "hello").then(() => {
      socket.write('{"type":"hello_reject","v":1,"reason":"unknown_machine"}\n');
    }).catch(() => undefined);
  });
  const port = await listen(server);
  let now = 20_000;
  const { link, store } = createLink({
    config: { ...config, phoneHosts: [`127.0.0.1:${port}`] },
    now: () => now,
    reconnectDelayMs: 0,
    operatorMessage() {},
  });

  try {
    link.start();
    await waitUntil(() => connections === 1 && !link.socket, "static target did not refuse");
    link.announce();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(connections, 1, "static refusal backoff allowed an immediate redial");

    now += REFUSAL_RECONNECT_DELAY_MS;
    link.announce();
    await waitUntil(() => connections === 2, "static target did not retry after backoff");
  } finally {
    link.stop();
    store.dispose();
    await closeServer(server, sockets);
  }
});

test("TCP stays dialling until hello_ack, then sends data and accepts decisions", async () => {
  const sockets = [];
  let acceptConnection;
  const accepted = new Promise((resolve) => { acceptConnection = resolve; });
  const server = tls.createServer(await phoneCert("phone"), (socket) => {
    sockets.push(socket);
    const lines = collectLines(socket);
    acceptConnection({ socket, lines });
  });
  const port = await listen(server);
  const decisions = [];
  let connectedCallbacks = 0;
  let disconnectedCallbacks = 0;
  const { link, store, logs } = createLink({
    onApprovalDecision: (requestId, decision) => decisions.push({ requestId, decision }),
    onConnected: () => { connectedCallbacks += 1; },
    onDisconnected: () => { disconnectedCallbacks += 1; },
  });

  try {
    link.connectToPhone({ host: "127.0.0.1", port, name: "test phone" });
    const { socket, lines } = await accepted;
    const hello = await lines.waitFor((frame) => frame.type === "hello");
    assert.equal(hello.token, config.token);
    assert.equal(link.connected, false);
    assert.equal(
      logs.entries.some((entry) => entry.event === "phone_link_connected"),
      false,
    );
    assert.equal(lines.some((frame) => frame.type === "snapshot"), false);

    socket.write('{"type":"hello_ack","v":1}\n');
    await waitUntil(() => link.connected, "link did not authenticate");
    assert.equal(connectedCallbacks, 1);
    assert.equal(
      logs.entries.filter((entry) => entry.event === "phone_link_connected").length,
      1,
    );
    await lines.waitFor((frame) => frame.type === "snapshot");

    const request = {
      type: "approval_request",
      v: 1,
      requestId: "phone-request",
      sessionId: "phone-session",
      tool: "Bash",
      summary: "npm test",
      detail: "cd /repo && npm test",
      createdAt: 123,
    };
    assert.equal(link.sendApprovalRequest(request), true);
    assert.deepEqual(
      await lines.waitFor((frame) => frame.type === "approval_request"),
      request,
    );
    socket.write(
      '{"type":"approval_decision","v":1,"requestId":"phone-request","decision":"allow"}\n',
    );
    await waitUntil(() => decisions.length === 1, "decision was not delivered");
    assert.deepEqual(decisions, [{ requestId: "phone-request", decision: "allow" }]);

    socket.destroy();
    await waitUntil(() => disconnectedCallbacks === 1, "disconnect callback was not delivered");
    assert.equal(link.connected, false);
  } finally {
    link.stop();
    store.dispose();
    await closeServer(server, sockets);
  }
});

test("the TLS dial presents agentd's own cert as the client certificate (R114)", async () => {
  const sockets = [];
  let acceptConnection;
  const accepted = new Promise((resolve) => { acceptConnection = resolve; });
  // The phone asks for a client cert and checks it by pin, not by CA.
  const server = tls.createServer(
    { ...(await phoneCert("phone")), requestCert: true, rejectUnauthorized: false },
    (socket) => {
      sockets.push(socket);
      acceptConnection({ socket, lines: collectLines(socket) });
    },
  );
  const port = await listen(server);
  const identity = await agentCert();
  const { link, store } = createLink({ clientCert: { key: identity.key, cert: identity.cert } });

  try {
    link.connectToPhone({ host: "127.0.0.1", port, name: "test phone" });
    const { socket, lines } = await accepted;
    await lines.waitFor((frame) => frame.type === "hello");
    assert.equal(socket.getPeerCertificate().fingerprint256, identity.fingerprint256);
  } finally {
    link.stop();
    store.dispose();
    await closeServer(server, sockets);
  }
});

test("authenticated fs_list frames validate ids and return filesystem listings", async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "nexus-agentd-fs-list-"));
  const missingPath = path.join(tempDir, "missing");
  const sockets = [];
  let acceptConnection;
  const accepted = new Promise((resolve) => { acceptConnection = resolve; });
  const server = tls.createServer(await phoneCert("phone"), (socket) => {
    sockets.push(socket);
    acceptConnection({ socket, lines: collectLines(socket) });
  });
  const port = await listen(server);
  const { link, store } = createLink();

  try {
    link.connectToPhone({ host: "127.0.0.1", port, name: "test phone" });
    const { socket, lines } = await accepted;
    await lines.waitFor((frame) => frame.type === "hello");
    socket.write('{"type":"hello_ack","v":1}\n');
    await lines.waitFor((frame) => frame.type === "snapshot");

    socket.write(`${JSON.stringify({ type: "fs_list" })}\n`);
    socket.write(`${JSON.stringify({ type: "fs_list", id: "" })}\n`);
    socket.write(`${JSON.stringify({ type: "fs_list", id: "x".repeat(65) })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(lines.some((frame) => frame.type === "fs_listing"), false);

    const rootId = "roots-request-opaque";
    socket.write(`${JSON.stringify({ type: "fs_list", id: rootId })}\n`);
    const roots = await lines.waitFor(
      (frame) => frame.type === "fs_listing" && frame.id === rootId,
    );
    assert.equal(roots.path, null);
    assert.equal(roots.parent, null);
    assert.deepEqual(roots.entries[0], { name: "Home", path: os.homedir() });
    assert.equal(roots.truncated, false);
    assert.equal(roots.error, null);

    const requests = [
      { id: "relative", path: "relative/path", error: "Path must be a local absolute path" },
      { id: "unc", path: "\\\\server\\share", error: "Path must be a local absolute path" },
      { id: "overlong", path: path.resolve("x".repeat(4097)), error: "Path is too long" },
      { id: "missing", path: missingPath, error: "Path does not exist" },
    ];
    for (const request of requests) {
      socket.write(`${JSON.stringify({ type: "fs_list", id: request.id, path: request.path })}\n`);
    }
    for (const request of requests) {
      const listing = await lines.waitFor(
        (frame) => frame.type === "fs_listing" && frame.id === request.id,
      );
      assert.equal(listing.id, request.id);
      assert.equal(listing.path, request.path);
      assert.deepEqual(listing.entries, []);
      assert.equal(listing.truncated, false);
      assert.equal(listing.error, request.error);
    }
  } finally {
    link.stop();
    store.dispose();
    await closeServer(server, sockets);
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test("a phone forgotten while a conversation is being read gets no detail frame", async () => {
  const sockets = [];
  let acceptConnection;
  const accepted = new Promise((resolve) => { acceptConnection = resolve; });
  const server = tls.createServer(await phoneCert("phone"), (socket) => {
    sockets.push(socket);
    acceptConnection({ socket, lines: collectLines(socket) });
  });
  const port = await listen(server);
  const pins = pairingPins();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let reading;
  const entered = new Promise((resolve) => { reading = resolve; });
  const { link, store } = createLink({
    pins,
    detailProvider: async () => {
      reading();
      await gate;
      return [];
    },
  });
  try {
    link.connectToPhone({ host: "127.0.0.1", port, name: "test phone" });
    const { socket, lines } = await accepted;
    await lines.waitFor((frame) => frame.type === "hello");
    socket.write('{"type":"hello_ack","v":1}\n');
    await lines.waitFor((frame) => frame.type === "snapshot");
    socket.write('{"type":"detail_open","sessionId":"s1"}\n');
    await entered;
    pins.forget(phoneFingerprint);
    release();
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(lines.some((frame) => frame.type === "detail"), false, "a forgotten phone received the conversation");
  } finally {
    link.stop();
    store.dispose();
    await closeServer(server, sockets);
  }
});

test("a phone forgotten a moment ago is sent no snapshot before its link is dropped", async () => {
  const sockets = [];
  let acceptConnection;
  const accepted = new Promise((resolve) => { acceptConnection = resolve; });
  const server = tls.createServer(await phoneCert("phone"), (socket) => {
    sockets.push(socket);
    acceptConnection({ socket, lines: collectLines(socket) });
  });
  const port = await listen(server);
  const pins = pairingPins();
  const { link, store } = createLink({ pins });
  try {
    link.connectToPhone({ host: "127.0.0.1", port, name: "test phone" });
    const { socket, lines } = await accepted;
    await lines.waitFor((frame) => frame.type === "hello");
    socket.write('{"type":"hello_ack","v":1}\n');
    await lines.waitFor((frame) => frame.type === "snapshot");
    const seen = lines.length;
    pins.forget(phoneFingerprint);
    socket.write('{"type":"refresh"}\n');
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(lines.slice(seen).some((frame) => frame.type === "snapshot"), false, "a forgotten phone received a snapshot");
  } finally {
    link.stop();
    store.dispose();
    await closeServer(server, sockets);
  }
});

test("a phone forgotten while its thread_start is being validated starts nothing", async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "nexus-agentd-thread-start-"));
  const sockets = [];
  let acceptConnection;
  const accepted = new Promise((resolve) => { acceptConnection = resolve; });
  const server = tls.createServer(await phoneCert("phone"), (socket) => {
    sockets.push(socket);
    acceptConnection({ socket, lines: collectLines(socket) });
  });
  const port = await listen(server);
  const starts = [];
  const pins = pairingPins();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let checking;
  const entered = new Promise((resolve) => { checking = resolve; });
  const { link, store } = createLink({
    pins,
    // The directory check is held open, as a slow disk would, until the phone has been forgotten.
    statDirectory: async (target, ...rest) => {
      checking();
      await gate;
      return fsp.stat(target, ...rest);
    },
    async onThreadStart(provider, projectPath, prompt) {
      starts.push({ provider, projectPath, prompt });
      return { ok: true };
    },
  });

  try {
    link.connectToPhone({ host: "127.0.0.1", port, name: "test phone" });
    const { socket, lines } = await accepted;
    await lines.waitFor((frame) => frame.type === "hello");
    socket.write('{"type":"hello_ack","v":1}\n');
    await lines.waitFor((frame) => frame.type === "snapshot");

    socket.write(`${JSON.stringify({ type: "thread_start", id: "t1", provider: "codex", path: tempDir, prompt: "go" })}\n`);
    await entered;
    pins.forget(phoneFingerprint);
    release();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(starts, [], "a forgotten phone launched a session");
  } finally {
    link.stop();
    store.dispose();
    await closeServer(server, sockets);
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test("authenticated thread_start frames validate and round-trip with ids echoed", async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "nexus-agentd-thread-start-"));
  const filePath = path.join(tempDir, "not-a-directory.txt");
  await fsp.writeFile(filePath, "file");
  const sockets = [];
  let acceptConnection;
  const accepted = new Promise((resolve) => { acceptConnection = resolve; });
  const server = tls.createServer(await phoneCert("phone"), (socket) => {
    sockets.push(socket);
    acceptConnection({ socket, lines: collectLines(socket) });
  });
  const port = await listen(server);
  const starts = [];
  const { link, store, logs } = createLink({
    async onThreadStart(provider, projectPath, prompt) {
      starts.push({ provider, projectPath, prompt });
      return provider === "codex"
        ? { ok: true, sessionId: "new-codex-thread" }
        : { ok: true };
    },
  });

  try {
    link.connectToPhone({ host: "127.0.0.1", port, name: "test phone" });
    const { socket, lines } = await accepted;
    await lines.waitFor((frame) => frame.type === "hello");
    socket.write('{"type":"hello_ack","v":1}\n');
    await lines.waitFor((frame) => frame.type === "snapshot");

    socket.write(`${JSON.stringify({ type: "thread_start", provider: "codex" })}\n`);
    socket.write(`${JSON.stringify({ type: "thread_start", id: "", provider: "codex" })}\n`);
    socket.write(`${JSON.stringify({
      type: "thread_start",
      id: "x".repeat(65),
      provider: "codex",
    })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(lines.some((frame) => frame.type === "thread_started"), false);

    const invalidRequests = [
      {
        id: "provider",
        provider: "other",
        path: tempDir,
        prompt: "provider prompt",
        error: "Unknown provider",
      },
      {
        id: "relative",
        provider: "codex",
        path: "relative/path",
        prompt: "relative prompt",
        error: "Path must be a local absolute path",
      },
      {
        id: "unc",
        provider: "codex",
        path: "\\\\server\\share",
        prompt: "unc prompt",
        error: "Path must be a local absolute path",
      },
      {
        id: "missing-path",
        provider: "codex",
        path: path.join(tempDir, "missing"),
        prompt: "missing path prompt",
        error: "Path does not exist",
      },
      {
        id: "file-path",
        provider: "codex",
        path: filePath,
        prompt: "file path prompt",
        error: "Path is not a directory",
      },
      {
        id: "claude-missing-prompt",
        provider: "claude",
        path: tempDir,
        prompt: undefined,
        error: "Prompt is required for Claude",
      },
      {
        id: "long-prompt",
        provider: "codex",
        path: tempDir,
        prompt: "x".repeat(16 * 1024 + 1),
        error: "Prompt is too long",
      },
    ];
    for (const request of invalidRequests) {
      socket.write(`${JSON.stringify({ type: "thread_start", ...request, error: undefined })}\n`);
    }
    for (const request of invalidRequests) {
      const response = await lines.waitFor(
        (frame) => frame.type === "thread_started" && frame.id === request.id,
      );
      assert.equal(response.id, request.id);
      assert.equal(response.ok, false);
      assert.equal(response.error, request.error);
    }
    assert.equal(starts.length, 0);

    socket.write(`${JSON.stringify({
      type: "thread_start",
      id: "codex-ok",
      provider: "codex",
      path: tempDir,
      prompt: "  do the thing  ",
    })}\n`);
    assert.deepEqual(
      await lines.waitFor((frame) => frame.type === "thread_started" && frame.id === "codex-ok"),
      {
        type: "thread_started",
        id: "codex-ok",
        ok: true,
        provider: "codex",
        sessionId: "new-codex-thread",
        error: null,
      },
    );
    socket.write(`${JSON.stringify({
      type: "thread_start",
      id: "claude-ok",
      provider: "claude",
      path: tempDir,
      prompt: "  launch claude  ",
    })}\n`);
    assert.deepEqual(
      await lines.waitFor((frame) => frame.type === "thread_started" && frame.id === "claude-ok"),
      {
        type: "thread_started",
        id: "claude-ok",
        ok: true,
        provider: "claude",
        error: null,
      },
    );
    assert.deepEqual(starts, [
      { provider: "codex", projectPath: tempDir, prompt: "do the thing" },
      { provider: "claude", projectPath: tempDir, prompt: "launch claude" },
    ]);

    const attemptLogs = logs.entries.filter((entry) => entry.event === "phone_link_thread_start");
    assert.equal(attemptLogs.length, invalidRequests.length + 2);
    const serializedLogs = JSON.stringify(attemptLogs);
    for (const prompt of [
      ...invalidRequests.map((request) => request.prompt).filter(Boolean),
      "do the thing",
      "launch claude",
    ]) {
      assert.equal(serializedLogs.includes(prompt), false);
    }
    assert.ok(attemptLogs.every((entry) => typeof entry.meta.promptLength === "number"));
    assert.ok(attemptLogs.every((entry) => entry.meta.path === undefined && typeof entry.meta.pathLength === "number"), "the path is not logged, only its length");
  } finally {
    link.stop();
    store.dispose();
    await closeServer(server, sockets);
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test("thread_start replies Timed out when the daemon callback hangs", async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "nexus-agentd-thread-timeout-"));
  const sockets = [];
  let acceptConnection;
  const accepted = new Promise((resolve) => { acceptConnection = resolve; });
  const server = tls.createServer(await phoneCert("phone"), (socket) => {
    sockets.push(socket);
    acceptConnection({ socket, lines: collectLines(socket) });
  });
  const port = await listen(server);
  let starts = 0;
  const { link, store, logs } = createLink({
    threadStartTimeoutMs: 25,
    onThreadStart() {
      starts += 1;
      return new Promise(() => undefined);
    },
  });

  try {
    link.connectToPhone({ host: "127.0.0.1", port, name: "test phone" });
    const { socket, lines } = await accepted;
    await lines.waitFor((frame) => frame.type === "hello");
    socket.write('{"type":"hello_ack","v":1}\n');
    await lines.waitFor((frame) => frame.type === "snapshot");
    socket.write(`${JSON.stringify({
      type: "thread_start",
      id: "timeout",
      provider: "codex",
      path: tempDir,
      prompt: "hang forever",
    })}\n`);

    assert.deepEqual(
      await lines.waitFor((frame) => frame.type === "thread_started" && frame.id === "timeout"),
      {
        type: "thread_started",
        id: "timeout",
        ok: false,
        provider: "codex",
        error: "Timed out",
      },
    );
    assert.equal(starts, 1);
    const attemptLogs = logs.entries.filter((entry) => entry.event === "phone_link_thread_start");
    assert.equal(attemptLogs.length, 1);
    assert.equal(JSON.stringify(attemptLogs).includes("hang forever"), false);
  } finally {
    link.stop();
    store.dispose();
    await closeServer(server, sockets);
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test("hello rejection prints actionable guidance once and backs off for 60 seconds", async () => {
  assert.equal(REFUSAL_RECONNECT_DELAY_MS, 60_000);
  const sockets = [];
  let connections = 0;
  const server = tls.createServer(await phoneCert("phone"), (socket) => {
    sockets.push(socket);
    connections += 1;
    const attempt = connections;
    const lines = collectLines(socket);
    void lines.waitFor((frame) => frame.type === "hello").then(() => {
      if (attempt === 3) {
        socket.write('{"type":"hello_ack","v":1}\n');
      } else {
        socket.write('{"type":"hello_reject","v":1,"reason":"future_reason"}\n');
      }
    });
  });
  const port = await listen(server);
  let now = 10_000;
  const operatorMessages = [];
  const { link, store, logs } = createLink({
    now: () => now,
    reconnectDelayMs: 0,
    operatorMessage: (message) => operatorMessages.push(message),
  });
  const announcement = { host: "127.0.0.1", port, name: "rejecting phone" };

  try {
    link.connectToPhone(announcement);
    await waitUntil(() => connections === 1 && !link.socket, "first rejection did not close");
    assert.equal(operatorMessages.length, 1);
    assert.match(operatorMessages[0], /Agents \u2192 Link a computer/);
    assert.match(operatorMessages[0], /start the daemon again/);
    const unknownLog = logs.entries.find(
      (entry) => entry.event === "phone_link_reject_unknown_reason",
    );
    // Peer text is not logged (it could echo a secret just sent to it): only its size is.
    assert.equal(unknownLog.meta.reason, undefined);
    assert.equal(unknownLog.meta.reasonLength, "future_reason".length);
    // No log line of the rejection carries the peer's text.
    assert.equal(JSON.stringify(logs.entries).includes("future_reason"), false, "peer text reached a log line");

    link.connectToPhone(announcement);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(connections, 1, "rejection backoff allowed an early redial");

    now += REFUSAL_RECONNECT_DELAY_MS;
    link.connectToPhone(announcement);
    await waitUntil(() => connections === 2 && !link.socket, "second rejection did not close");
    assert.equal(operatorMessages.length, 1, "same refusal guidance was repeated");

    now += REFUSAL_RECONNECT_DELAY_MS;
    link.connectToPhone(announcement);
    await waitUntil(() => connections === 3 && link.connected, "third attempt did not authenticate");
    sockets[2].destroy();
    await waitUntil(() => !link.socket, "authenticated attempt did not close");

    link.connectToPhone(announcement);
    await waitUntil(() => connections === 4 && !link.socket, "post-success rejection did not close");
    assert.equal(operatorMessages.length, 2, "successful hello_ack did not reset refusal reporting");
  } finally {
    link.stop();
    store.dispose();
    await closeServer(server, sockets);
  }
});

test("bad_token rejection explains regenerated identity and Forget computers", async () => {
  const sockets = [];
  const server = tls.createServer(await phoneCert("phone"), (socket) => {
    sockets.push(socket);
    const lines = collectLines(socket);
    void lines.waitFor((frame) => frame.type === "hello").then(() => {
      socket.write('{"type":"hello_reject","v":1,"reason":"bad_token"}\n');
    });
  });
  const port = await listen(server);
  const operatorMessages = [];
  const { link, store } = createLink({
    operatorMessage: (message) => operatorMessages.push(message),
  });
  try {
    link.connectToPhone({ host: "127.0.0.1", port, name: "phone" });
    await waitUntil(() => operatorMessages.length === 1, "bad-token guidance was not printed");
    assert.match(operatorMessages[0], /identity was regenerated/);
    assert.match(operatorMessages[0], /Forget computers/);
    assert.equal(link.connected, false);
  } finally {
    link.stop();
    store.dispose();
    await closeServer(server, sockets);
  }
});

test("missing hello_ack closes after the handshake deadline and retries normally", async () => {
  const sockets = [];
  let connections = 0;
  const server = tls.createServer(await phoneCert("phone"), (socket) => {
    sockets.push(socket);
    connections += 1;
    collectLines(socket);
  });
  const port = await listen(server);
  let now = 50_000;
  const { link, store, logs } = createLink({
    helloTimeoutMs: 25,
    reconnectDelayMs: 20,
    now: () => now,
    operatorMessage() {},
  });
  const announcement = { host: "127.0.0.1", port, name: "silent phone" };
  try {
    link.connectToPhone(announcement);
    await waitUntil(
      () => connections === 1 && !link.socket,
      "handshake timeout did not close the first socket",
    );
    assert.equal(link.connected, false);
    assert.equal(
      logs.entries.filter((entry) => entry.event === "phone_link_hello_timeout").length,
      1,
    );

    link.connectToPhone(announcement);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(connections, 1, "normal reconnect delay was skipped");
    // A hello only ever goes to a pinned phone now, so a stalled one is backed off like any refusal.
    now += REFUSAL_RECONNECT_DELAY_MS;
    link.connectToPhone(announcement);
    await waitUntil(() => connections === 2, "normal retry did not dial again");
  } finally {
    link.stop();
    store.dispose();
    await closeServer(server, sockets);
  }
});

test("snapshots and deltas publish at most 200 sessions per provider", async () => {
  const sockets = [];
  let acceptConnection;
  const accepted = new Promise((resolve) => { acceptConnection = resolve; });
  const server = tls.createServer(await phoneCert("phone"), (socket) => {
    sockets.push(socket);
    const lines = collectLines(socket);
    acceptConnection({ socket, lines });
  });
  const port = await listen(server);
  const { link, store } = createLink();
  for (let index = 0; index < 201; index += 1) {
    store.upsertProviderSession({
      id: `codex-${index}`,
      provider: "codex",
      machineId: config.machineId,
      machineName: config.machineName,
      title: `Codex ${index}`,
      cwd: "E:/repo",
      project: "repo",
      status: "idle",
      stale: false,
      lastActivityAt: index,
    });
  }

  try {
    link.connectToPhone({ host: "127.0.0.1", port, name: "test phone" });
    const { socket, lines } = await accepted;
    await lines.waitFor((frame) => frame.type === "hello");
    socket.write('{"type":"hello_ack","v":1}\n');
    const snapshot = await lines.waitFor((frame) => frame.type === "snapshot");
    assert.equal(MAX_PHONE_SESSIONS_PER_PROVIDER, 200);
    assert.equal(
      snapshot.sessions.filter((session) => session.provider === "codex").length,
      200,
    );
    assert.equal(snapshot.sessions.some((session) => session.id === "codex-0"), false);

    store.upsertProviderSession({
      id: "codex-0",
      provider: "codex",
      machineId: config.machineId,
      machineName: config.machineName,
      title: "Codex 0 now active",
      cwd: "E:/repo",
      project: "repo",
      status: "working",
      stale: false,
      lastActivityAt: 1000,
    });
    const removed = await lines.waitFor(
      (frame) => frame.type === "session_removed" && frame.sessionId === "codex-1",
    );
    const upsert = await lines.waitFor(
      (frame) => frame.type === "session_upsert" && frame.session.id === "codex-0",
    );
    assert.equal(removed.seq, snapshot.seq + 1);
    assert.equal(upsert.seq, snapshot.seq + 2);
  } finally {
    link.stop();
    store.dispose();
    await closeServer(server, sockets);
  }
});

test("open Codex details debounce upsert refreshes and serialize detail reads", async () => {
  const sockets = [];
  let acceptConnection;
  const accepted = new Promise((resolve) => { acceptConnection = resolve; });
  const server = tls.createServer(await phoneCert("phone"), (socket) => {
    sockets.push(socket);
    acceptConnection({ socket, lines: collectLines(socket) });
  });
  const port = await listen(server);
  let releaseFirstRead;
  const firstRead = new Promise((resolve) => { releaseFirstRead = resolve; });
  let reads = 0;
  let activeReads = 0;
  let maxActiveReads = 0;
  const { link, store } = createLink({
    codexDetailRefreshDelayMs: 20,
    detailProvider: async (sessionId) => {
      const readNumber = ++reads;
      activeReads += 1;
      maxActiveReads = Math.max(maxActiveReads, activeReads);
      try {
        if (readNumber === 1) {
          await firstRead;
        }
        assert.equal(sessionId, "codex-open-thread");
        return [{ role: "assistant", text: `read ${readNumber}`, at: readNumber }];
      } finally {
        activeReads -= 1;
      }
    },
  });
  const session = {
    id: "codex-open-thread",
    provider: "codex",
    machineId: config.machineId,
    machineName: config.machineName,
    title: "Open Codex thread",
    cwd: "E:/repo",
    project: "repo",
    status: "idle",
    stale: false,
    lastActivityAt: 1,
  };
  store.upsertProviderSession(session);

  try {
    link.connectToPhone({ host: "127.0.0.1", port, name: "test phone" });
    const { socket, lines } = await accepted;
    await lines.waitFor((frame) => frame.type === "hello");
    socket.write('{"type":"hello_ack","v":1}\n');
    await lines.waitFor((frame) => frame.type === "snapshot");
    socket.write('{"type":"detail_open","sessionId":"codex-open-thread"}\n');
    await waitUntil(() => reads === 1, "initial detail read did not start");

    store.upsertProviderSession({ ...session, status: "working", lastActivityAt: 2 });
    await new Promise((resolve) => setTimeout(resolve, 5));
    store.upsertProviderSession({ ...session, status: "working", lastActivityAt: 3 });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(reads, 1, "a debounced refresh overlapped the initial read");

    releaseFirstRead();
    const refreshed = await lines.waitFor(
      (frame) => frame.type === "detail" && frame.messages?.[0]?.text === "read 2",
    );
    assert.equal(refreshed.sessionId, session.id);
    assert.equal(reads, 2);
    assert.equal(maxActiveReads, 1);
  } finally {
    releaseFirstRead();
    link.stop();
    store.dispose();
    await closeServer(server, sockets);
  }
});
