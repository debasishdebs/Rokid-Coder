import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { LAUNCHER_SOCKET_NAME } from "./socket-name";
import { CHANNEL_SERVER_NAME } from "./channel-server";

/**
 * The `rk claude` side of the reply channel: whether the setting asks for it, the per-session MCP config
 * and arguments, the development-channel warning screen, and the verdict after 10 s. Nothing here logs;
 * the hub does, from the frames rk sends.
 */

export const CHANNEL_READY_MS = 10_000;
/** How long after Claude starts the warning screen is looked for. Past it, the screen was not shown. */
export const WARNING_WINDOW_MS = 30_000;
/** Let the dialog take its first frame before Enter reaches it. */
const WARNING_ENTER_DELAY_MS = 300;
const TAIL_CHARS = 8192;

/** `replyMethod` from the phone's settings file, which agentd writes. Anything unreadable is "screen". */
export function readReplyMethod(configDir: string): "screen" | "channel" {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(configDir, "settings.json"), "utf8"));
    return parsed && typeof parsed === "object" && (parsed as { replyMethod?: unknown }).replyMethod === "channel"
      ? "channel"
      : "screen";
  } catch {
    return "screen";
  }
}

/** Headless runs ignore channels, and a version query starts no session. */
export function wantsChannel(args: string[]): boolean {
  const end = args.indexOf("--");
  const scanned = end < 0 ? args : args.slice(0, end);
  return !scanned.some((arg) => arg === "-p" || arg === "--print" || arg === "-v" || arg === "--version" || arg === "-h" || arg === "--help");
}

export interface ChannelLaunch {
  token: string;
  /** Where the MCP config was written (mode 0600). */
  configFile: string;
  /** Claude's arguments with the channel flags added: before a `--` terminator, after any prompt. */
  args: string[];
  /** Removes the config file. Safe to call twice. */
  cleanup(): void;
}

export interface ChannelLaunchOptions {
  /** agentd's state directory: the launcher socket lives here, and the config in `channel/` below it. */
  configDir: string;
  args: string[];
  launcherId: string;
  /** Test overrides. */
  nodePath?: string;
  serverFile?: string;
}

/** The compiled channel server beside this file. */
export function defaultServerFile(): string {
  return path.join(__dirname, "channel-server.js");
}

/**
 * Writes the per-session config and returns the arguments. Throws when the server file is missing or the
 * config cannot be written; the caller reports `spawn_failed` and runs on Screen.
 */
export function prepareChannelLaunch(options: ChannelLaunchOptions): ChannelLaunch {
  const serverFile = options.serverFile ?? defaultServerFile();
  fs.accessSync(serverFile, fs.constants.R_OK);
  const token = randomBytes(32).toString("base64url");
  const dir = path.join(options.configDir, "channel");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const configFile = path.join(dir, `mcp-${options.launcherId}.json`);
  const config = {
    mcpServers: {
      [CHANNEL_SERVER_NAME]: {
        command: options.nodePath ?? process.execPath,
        args: [serverFile],
        env: {
          ROKID_CHANNEL_SOCKET: path.join(options.configDir, LAUNCHER_SOCKET_NAME),
          ROKID_CHANNEL_TOKEN: token,
        },
      },
    },
  };
  // 0600 from the first byte: the token is in it.
  const fd = fs.openSync(configFile, "w", 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, `${JSON.stringify(config)}\n`);
  } finally {
    fs.closeSync(fd);
  }
  const end = options.args.indexOf("--");
  const channelArgs = ["--mcp-config", configFile, "--dangerously-load-development-channels", `server:${CHANNEL_SERVER_NAME}`];
  const args = end < 0 ? [...options.args, ...channelArgs] : [...options.args.slice(0, end), ...channelArgs, ...options.args.slice(end)];
  let removed = false;
  return {
    token,
    configFile,
    args,
    cleanup: () => {
      if (removed) {
        return;
      }
      removed = true;
      try {
        fs.unlinkSync(configFile);
      } catch {
        // already gone
      }
    },
  };
}

const ANSI = /\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[=>]/g;

/** What a screen read says with its escapes and every space taken out, so a wrapped or re-spaced line still matches. */
export function squashScreen(text: string): string {
  return text.replace(ANSI, "").replace(/\s+/g, "");
}

// Claude's own wording, from the spike capture: the dialog title and its first option.
const WARNING_TITLE = "Loadingdevelopmentchannels";
const WARNING_OPTION = "Iamusingthisforlocaldevelopment";
// The organisation-blocked wording has not been captured yet (device check C3); this is the best guess and
// only ever changes the reason class of an unavailable channel, never a decision.
const BLOCKED = /channels?(?:are|is|has|have)?(?:been)?(?:disabled|blocked|notallowed|notavailable|notenabled)|blockedby(?:your)?(?:organi[sz]ation|admin)|(?:organi[sz]ation|admin)(?:has)?(?:disabled|blocked)channels?/i;

export interface ScreenWatcherOptions {
  /** Presses Enter in Claude. */
  accept: () => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  now?: () => number;
}

/**
 * Reads Claude's output until the development-channel warning screen has been accepted once, or the window
 * has passed. It writes only when it has seen the title and the first option together; a screen that never
 * comes leaves it silent. After that it only watches for the organisation's "blocked" banner.
 */
export class ChannelScreenWatcher {
  private tail = "";
  private accepted = false;
  private blocked = false;
  private readonly startedAt: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;

  constructor(private readonly options: ScreenWatcherOptions) {
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.startedAt = this.now();
  }

  get acceptedWarning(): boolean {
    return this.accepted;
  }

  get sawBlockedBanner(): boolean {
    return this.blocked;
  }

  push(chunk: string): void {
    if (this.blocked && this.accepted) {
      return;
    }
    this.tail = (this.tail + squashScreen(chunk)).slice(-TAIL_CHARS);
    if (!this.blocked && BLOCKED.test(this.tail)) {
      this.blocked = true;
    }
    if (
      !this.accepted &&
      this.now() - this.startedAt <= WARNING_WINDOW_MS &&
      this.tail.includes(WARNING_TITLE) &&
      this.tail.includes(WARNING_OPTION)
    ) {
      this.accepted = true;
      this.tail = "";
      this.setTimer(() => this.options.accept(), WARNING_ENTER_DELAY_MS);
    }
  }
}
