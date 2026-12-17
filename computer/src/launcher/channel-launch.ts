import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { LAUNCHER_SOCKET_NAME } from "./socket-name";
import { CHANNEL_SERVER_NAME } from "./channel-server";
import { ScreenModel, probe } from "./screen-probe";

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

// From `claude --help`. Options that take a value (required or optional) and so swallow the next word.
const VALUE_OPTIONS = new Set([
  "--agent", "--agents", "--append-system-prompt", "--autocompact", "--client-data-url", "--cloud", "-d", "--debug",
  "--debug-file", "--effort", "--environment", "--fallback-model", "--from-pr", "--input-format", "--json-schema",
  "--max-budget-usd", "--model", "-n", "--name", "--output-format", "--permission-mode", "--permission-prompts",
  "--plugin-dir", "--plugin-url", "--prompt-suggestions", "--remote-control", "--remote-control-session-name-prefix",
  "-r", "--resume", "--session-id", "--setting-sources", "--settings", "--system-prompt", "--system-prompt-snapshot",
  "--teleport", "-w", "--worktree",
]);
// Variadic: they take every following word up to the next option.
const VARIADIC_OPTIONS = new Set([
  "--add-dir", "--allowedTools", "--allowed-tools", "--betas", "--disallowedTools", "--disallowed-tools", "--file",
  "--mcp-config", "--tools",
]);
const FLAG_OPTIONS = new Set([
  "--allow-dangerously-skip-permissions", "--ax-screen-reader", "--bg", "--background", "--bare", "--brief", "--chrome",
  "-c", "--continue", "--dangerously-skip-permissions", "--desktop", "--disable-slash-commands",
  "--exclude-dynamic-system-prompt-sections", "--fork-session", "--forward-subagent-text", "--ide",
  "--include-hook-events", "--include-partial-messages", "--no-chrome", "--no-session-persistence",
  "--replay-user-messages", "--restricted", "--safe-mode", "--strict-mcp-config", "--tmux", "--verbose",
]);

/**
 * Headless runs ignore channels, a version query starts no session, and a Claude subcommand (`mcp`, `doctor`,
 * `update`...) rejects the channel flags. So the flags go only on an interactive session: no positional word
 * at all (`--resume x`, `--continue`, `--model m`), or a prompt. Anything not understood means no flags:
 * Screen works, a broken command does not.
 */
export function wantsChannel(args: string[]): boolean {
  const end = args.indexOf("--");
  const scanned = end < 0 ? args : args.slice(0, end);
  if (scanned.some((arg) => arg === "-p" || arg === "--print" || arg === "-v" || arg === "--version" || arg === "-h" || arg === "--help")) {
    return false;
  }
  for (let i = 0; i < scanned.length; i++) {
    const arg = scanned[i];
    if (!arg.startsWith("-") || arg === "-") {
      // The first positional word: a subcommand, or the prompt.
      return !SUBCOMMANDS.has(arg);
    }
    const name = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (name !== arg && (VALUE_OPTIONS.has(name) || VARIADIC_OPTIONS.has(name))) {
      continue;
    }
    if (FLAG_OPTIONS.has(arg)) {
      continue;
    }
    if (VARIADIC_OPTIONS.has(arg)) {
      while (i + 1 < scanned.length && !scanned[i + 1].startsWith("-")) {
        i++;
      }
      continue;
    }
    if (VALUE_OPTIONS.has(arg)) {
      // Required or optional, it takes the next word unless that is an option (commander's rule).
      if (i + 1 < scanned.length && !scanned[i + 1].startsWith("-")) {
        i++;
      }
      continue;
    }
    return false; // an option this build does not know: cannot tell its value from a subcommand
  }
  return true;
}

const SUBCOMMANDS = new Set([
  "agents", "attach", "auth", "auto-mode", "doctor", "gateway", "import", "install", "logs", "mcp", "plugin", "plugins",
  "project", "respawn", "rm", "setup-token", "stop", "kill", "ultrareview", "update", "upgrade", "config", "migrate-installer",
  "help",
]);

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
  /** The terminal's size, for the live screen model. */
  cols?: number;
  rows?: number;
}

/**
 * Reads Claude's output until the development-channel warning screen has been accepted once, or the window
 * has passed. It writes only when it has seen the title and the first option together; a screen that never
 * comes leaves it silent. After that it only watches for the organisation's "blocked" banner.
 */
export class ChannelScreenWatcher {
  private tail = "";
  private accepted = false;
  /** An Enter is scheduled and not yet rechecked. */
  private armed = false;
  private readonly screen: ScreenModel;
  private blocked = false;
  private readonly startedAt: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;

  constructor(private readonly options: ScreenWatcherOptions) {
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.startedAt = this.now();
    this.screen = new ScreenModel(options.cols ?? 80, options.rows ?? 24);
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
    if (!this.accepted && this.now() - this.startedAt <= WARNING_WINDOW_MS) {
      this.screen.push(chunk);
    }
    if (
      !this.accepted &&
      !this.armed &&
      this.now() - this.startedAt <= WARNING_WINDOW_MS &&
      this.tail.includes(WARNING_TITLE) &&
      this.tail.includes(WARNING_OPTION)
    ) {
      this.armed = true;
      this.tail = "";
      this.setTimer(() => this.fire(), WARNING_ENTER_DELAY_MS);
    }
  }

  /**
   * Right before Enter: the live screen must still show the warning title and its first option, and the
   * window must not have passed. Text that merely contained both phrases (a resumed transcript) has been
   * cleared or scrolled away by now; Enter then goes nowhere and watching goes on until the window ends.
   */
  private fire(): void {
    this.armed = false;
    if (this.accepted || this.now() - this.startedAt > WARNING_WINDOW_MS) {
      return;
    }
    const live = squashScreen(this.screen.lines().join("\n"));
    // The option must be the selected one (the dialog's cursor on it), and no ordinary prompt box may be on
    // screen: a transcript that quotes the warning above a live prompt is not the dialog.
    if (!live.includes(WARNING_TITLE) || !new RegExp(`[❯>›]1\\.${WARNING_OPTION}`).test(live) || probe(this.screen).kind === "prompt") {
      return;
    }
    this.accepted = true;
    this.options.accept();
  }
}
