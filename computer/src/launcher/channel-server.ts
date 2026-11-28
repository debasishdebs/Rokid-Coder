#!/usr/bin/env node
import net from "node:net";
import readline from "node:readline";
import type { Readable, Writable } from "node:stream";

/**
 * The reply channel's MCP server. Claude starts it (stdio) when `rk claude` runs with the reply method
 * "channel"; it declares the experimental `claude/channel` capability and turns each `reply` frame from
 * the launcher hub into one `notifications/claude/channel`, which Claude takes as a user turn.
 *
 * It does not talk to the phone. It connects to the launcher's own local socket, proves itself with the
 * per-session token `rk` put in its environment, and then only listens. Nothing here is logged: the text
 * and the token never leave this process except as the frames below.
 */

export const CHANNEL_SERVER_NAME = "rokid-reply";
export const CHANNEL_INSTRUCTIONS =
  "Messages from this channel are messages the wearer typed on their glasses. Answer each one like any prompt.";
/** Same cap as a pasted reply today. */
export const MAX_REPLY_BYTES = 16 * 1024;
const MAX_FRAME_BYTES = 64 * 1024;
const RECONNECT_MS = 2000;
const DEFAULT_PROTOCOL = "2025-06-18";
const MAX_SEEN = 256;

export interface ChannelServerOptions {
  stdin: Readable;
  stdout: Writable;
  socketPath: string;
  token: string;
  reconnectMs?: number;
  /** Called when stdin ends: the process should exit. */
  onEnd?: () => void;
}

type Json = Record<string, unknown>;

export class ChannelServer {
  private readonly options: ChannelServerOptions;
  private mcpReady = false;
  private handshaken = false;
  private socket?: net.Socket;
  private timer?: NodeJS.Timeout;
  private stopped = false;
  /** Replies already pushed, so the same command id never reaches Claude twice. */
  private readonly seen = new Set<string>();

  constructor(options: ChannelServerOptions) {
    this.options = options;
    const rl = readline.createInterface({ input: options.stdin });
    rl.on("line", (line) => this.onStdinLine(line));
    rl.on("close", () => {
      this.stop();
      options.onEnd?.();
    });
  }

  /** True once Claude has initialised this server and the hub has accepted its token. */
  get ready(): boolean {
    return this.mcpReady && this.handshaken;
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.socket?.destroy();
  }

  private sendRpc(message: Json): void {
    this.options.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  private onStdinLine(line: string): void {
    let message: Json;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }
      message = parsed as Json;
    } catch {
      return;
    }
    const method = typeof message.method === "string" ? message.method : undefined;
    const id = message.id;
    switch (method) {
      case "initialize": {
        const params = message.params as Json | undefined;
        this.sendRpc({
          id,
          result: {
            protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : DEFAULT_PROTOCOL,
            capabilities: { experimental: { "claude/channel": {} }, tools: {} },
            serverInfo: { name: CHANNEL_SERVER_NAME, version: "1.0.0" },
            instructions: CHANNEL_INSTRUCTIONS,
          },
        });
        return;
      }
      case "notifications/initialized":
        // Only now can a channel message be taken, so only now does the hub hear of this server.
        this.mcpReady = true;
        this.connect();
        return;
      case "tools/list":
        this.sendRpc({ id, result: { tools: [] } });
        return;
      case "ping":
        this.sendRpc({ id, result: {} });
        return;
      default:
        // Any other request gets an empty answer so Claude never waits on it; notifications get none.
        if (id !== undefined && method !== undefined) {
          this.sendRpc({ id, result: {} });
        }
    }
  }

  private connect(): void {
    if (this.stopped || this.socket) {
      return;
    }
    const socket = net.createConnection(this.options.socketPath);
    this.socket = socket;
    this.handshaken = false;
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => this.sendHub({ type: "channel_hello", v: 1, token: this.options.token }));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) {
          break;
        }
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (Buffer.byteLength(line) <= MAX_FRAME_BYTES) {
          this.onHubLine(line);
        }
      }
      if (buffer.length > MAX_FRAME_BYTES) {
        socket.destroy();
      }
    });
    socket.on("error", () => undefined);
    socket.on("close", () => {
      if (this.socket === socket) {
        this.socket = undefined;
        this.handshaken = false;
        this.scheduleReconnect();
      }
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.timer) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.connect();
    }, this.options.reconnectMs ?? RECONNECT_MS);
  }

  private sendHub(frame: Json): void {
    if (this.socket && !this.socket.destroyed) {
      this.socket.write(`${JSON.stringify(frame)}\n`);
    }
  }

  private onHubLine(line: string): void {
    let frame: Json;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }
      frame = parsed as Json;
    } catch {
      return;
    }
    if (frame.type === "channel_ok") {
      this.handshaken = true;
      return;
    }
    // Anything but the hub's acceptance, before it, is ignored: a frame is only believed from a peer that
    // has been shown to hold the token.
    if (!this.ready || frame.type !== "reply") {
      return;
    }
    const cmdId = frame.cmdId;
    if (typeof cmdId !== "string" || cmdId.length === 0) {
      return;
    }
    const text = frame.text;
    if (this.seen.has(cmdId)) {
      this.sendHub({ type: "reply_result", cmdId, ok: true });
      return;
    }
    if (typeof text !== "string" || text.length === 0 || Buffer.byteLength(text) > MAX_REPLY_BYTES) {
      this.sendHub({ type: "reply_result", cmdId, ok: false, error: "not_sent" });
      return;
    }
    this.seen.add(cmdId);
    if (this.seen.size > MAX_SEEN) {
      this.seen.delete(this.seen.values().next().value as string);
    }
    this.sendRpc({ method: "notifications/claude/channel", params: { content: text, meta: { chat_id: "rokid" } } });
    this.sendHub({ type: "reply_result", cmdId, ok: true });
  }
}

function main(): void {
  const socketPath = process.env.ROKID_CHANNEL_SOCKET;
  const token = process.env.ROKID_CHANNEL_TOKEN;
  if (!socketPath || !token) {
    process.stderr.write("rokid channel server: missing its socket or token\n");
    process.exit(2);
  }
  new ChannelServer({ stdin: process.stdin, stdout: process.stdout, socketPath, token, onEnd: () => process.exit(0) });
}

if (require.main === module) {
  main();
}
