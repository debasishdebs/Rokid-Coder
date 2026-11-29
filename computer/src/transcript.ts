import { open, stat } from "node:fs/promises";
import { watch, type FSWatcher } from "node:fs";
import type { Logger, SessionMessage, TranscriptUpdate } from "./types";
import { truncateText } from "./session-store";
import { contextWindowFor } from "./model-windows";
import { extractMessage } from "./transcript-messages";

const READ_CHUNK_BYTES = 64 * 1024;

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function timestampFrom(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1_000_000_000_000 ? value * 1000 : value;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

export function contentText(value: unknown): string | undefined {
  if (typeof value === "string") {
    return truncateText(value, 10_000);
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  const parts: string[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      parts.push(item);
      continue;
    }
    const block = recordValue(item);
    if (block && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  const joined = truncateText(parts.join(" "), 10_000);
  return joined || undefined;
}

function toolNameFrom(value: unknown): string | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  let result: string | undefined;
  for (const item of value) {
    const block = recordValue(item);
    if (block?.type === "tool_use" && typeof block.name === "string" && block.name) {
      result = block.name;
    }
  }
  return result;
}

function hasErrorFlag(entry: Record<string, unknown>, message: Record<string, unknown> | undefined): boolean {
  if (entry.is_error === true || message?.is_error === true) {
    return true;
  }
  for (const content of [entry.content, message?.content]) {
    if (
      Array.isArray(content) &&
      content.some((item) => recordValue(item)?.is_error === true)
    ) {
      return true;
    }
  }
  return false;
}

// What Claude writes when the person stops a turn: a dialog "No" leaves a
// tool_result with is_error and `toolUseResult: "User rejected tool use"`,
// followed (as does Esc or Ctrl+C) by a "[Request interrupted by user...]" text.
const USER_REJECTED_TOOL = "User rejected tool use";
const INTERRUPT_TEXTS = ["[Request interrupted by user", "The user doesn't want to proceed with this tool use"];

function isUserInterrupt(entry: Record<string, unknown>, message: Record<string, unknown> | undefined): boolean {
  if (entry.toolUseResult === USER_REJECTED_TOOL) {
    return true;
  }
  for (const content of [entry.content, message?.content]) {
    const blocks = typeof content === "string" ? [content] : Array.isArray(content) ? content : [];
    for (const block of blocks) {
      const record = recordValue(block);
      const text = typeof block === "string"
        ? block
        : typeof record?.text === "string"
          ? record.text
          : typeof record?.content === "string"
            ? record.content
            : "";
      if (INTERRUPT_TEXTS.some((marker) => text.startsWith(marker))) {
        return true;
      }
    }
  }
  return false;
}

function errorText(entry: Record<string, unknown>, message: Record<string, unknown> | undefined): string {
  const error = entry.error;
  if (typeof error === "string") {
    return error;
  }
  const errorRecord = recordValue(error);
  if (typeof errorRecord?.message === "string") {
    return errorRecord.message;
  }
  if (typeof message?.error === "string") {
    return message.error;
  }
  if (typeof entry.result === "string") {
    return entry.result;
  }
  return (
    contentText(message?.content) ||
    contentText(entry.content) ||
    String(entry.subtype || entry.type || "API error")
  );
}

function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Context fill of the turn the assistant record reports: every input token it read or wrote. */
function contextFrom(message: Record<string, unknown> | undefined) {
  const usage = recordValue(message?.usage);
  if (!usage) {
    return undefined;
  }
  const used =
    tokenCount(usage.input_tokens) +
    tokenCount(usage.cache_read_input_tokens) +
    tokenCount(usage.cache_creation_input_tokens);
  if (used === 0) {
    return undefined;
  }
  // The record's own model: the latest one is what the session is on now, so a /model switch is followed.
  const model = typeof message?.model === "string" ? message.model : "";
  return { used, window: contextWindowFor(model, used) };
}

export function extractTranscriptUpdate(
  value: unknown,
  now: number = Date.now(),
): TranscriptUpdate | undefined {
  const entry = recordValue(value);
  if (!entry) {
    return undefined;
  }
  const message = recordValue(entry.message);
  const type = typeof entry.type === "string" ? entry.type.toLowerCase() : "";
  const subtype = typeof entry.subtype === "string" ? entry.subtype.toLowerCase() : "";
  const role = typeof message?.role === "string" ? message.role.toLowerCase() : "";
  const update: TranscriptUpdate = {
    activityAt: timestampFrom(entry.timestamp, now),
  };

  if (type === "ai-title") {
    const title = typeof entry.aiTitle === "string" ? truncateText(entry.aiTitle, 120) : "";
    if (title) {
      update.heading = title;
    }
    return update;
  }

  const content = message?.content ?? entry.content;
  if (type === "assistant" || role === "assistant") {
    const text = contentText(content);
    if (text) {
      update.lastAssistantText = truncateText(text, 140);
    }
    const context = contextFrom(message);
    if (context) {
      update.context = context;
    }
  }
  const toolName = toolNameFrom(content);
  if (toolName) {
    update.lastTool = toolName;
  }

  if (isUserInterrupt(entry, message)) {
    update.interrupted = true;
  } else if (type.includes("error") || subtype.includes("error") || hasErrorFlag(entry, message)) {
    update.error = truncateText(errorText(entry, message), 140);
  }
  return update;
}

export class TranscriptLineParser {
  private remainder = Buffer.alloc(0);

  constructor(
    private readonly onUpdate: (update: TranscriptUpdate) => void,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
    /** Optional: receives each appended line as a displayable message. */
    private readonly onMessage?: (message: SessionMessage) => void,
  ) {}

  push(chunk: Buffer): void {
    this.remainder = Buffer.concat([this.remainder, chunk]);
    let newlineIndex = this.remainder.indexOf(0x0a);
    while (newlineIndex >= 0) {
      let line = this.remainder.subarray(0, newlineIndex);
      this.remainder = this.remainder.subarray(newlineIndex + 1);
      if (line.at(-1) === 0x0d) {
        line = line.subarray(0, -1);
      }
      if (line.length > 0) {
        try {
          const entry: unknown = JSON.parse(line.toString("utf8"));
          const update = extractTranscriptUpdate(entry, this.now());
          if (update) {
            this.onUpdate(update);
          }
          if (this.onMessage) {
            const message = extractMessage(entry, this.now());
            if (message) {
              this.onMessage(message);
            }
          }
        } catch {
          this.logger.warn("transcript_line_unparseable", { lineBytes: line.length });
        }
      }
      newlineIndex = this.remainder.indexOf(0x0a);
    }
  }

  reset(): void {
    this.remainder = Buffer.alloc(0);
  }
}

export interface TranscriptTailerOptions {
  pollIntervalMs?: number;
  startAtEnd?: boolean;
  onMessage?: (message: SessionMessage) => void;
}

export class TranscriptTailer {
  private offset = 0;
  private watcher?: FSWatcher;
  private pollTimer?: NodeJS.Timeout;
  private parser: TranscriptLineParser;
  private running = false;
  private rerun = false;
  private reading?: Promise<void>;

  constructor(
    private readonly filePath: string,
    onUpdate: (update: TranscriptUpdate) => void,
    private readonly logger: Logger,
    private readonly options: TranscriptTailerOptions = {},
  ) {
    this.parser = new TranscriptLineParser(onUpdate, logger, Date.now, options.onMessage);
  }

  async start(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      const fileStat = await stat(this.filePath);
      this.offset = this.options.startAtEnd === false ? 0 : fileStat.size;
    } catch {
      this.offset = 0;
    }
    this.ensureWatcher();
    const pollIntervalMs = this.options.pollIntervalMs ?? 3000;
    this.pollTimer = setInterval(() => void this.pollNow(), pollIntervalMs);
    this.pollTimer.unref();
    if (this.options.startAtEnd === false) {
      await this.pollNow();
    }
  }

  pollNow(): Promise<void> {
    if (!this.running) {
      return Promise.resolve();
    }
    this.rerun = true;
    if (!this.reading) {
      this.reading = this.drainReads().finally(() => {
        this.reading = undefined;
      });
    }
    return this.reading;
  }

  stop(): void {
    this.running = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    this.watcher?.close();
    this.watcher = undefined;
    this.parser.reset();
  }

  private async drainReads(): Promise<void> {
    while (this.rerun && this.running) {
      this.rerun = false;
      await this.readAppended();
    }
  }

  private async readAppended(): Promise<void> {
    let fileSize: number;
    try {
      fileSize = (await stat(this.filePath)).size;
      this.ensureWatcher();
    } catch {
      return;
    }

    if (fileSize < this.offset) {
      this.offset = 0;
      this.parser.reset();
    }
    if (fileSize === this.offset) {
      return;
    }

    let handle;
    try {
      handle = await open(this.filePath, "r");
      while (this.running && this.offset < fileSize) {
        const length = Math.min(READ_CHUNK_BYTES, fileSize - this.offset);
        const buffer = Buffer.allocUnsafe(length);
        const { bytesRead } = await handle.read(buffer, 0, length, this.offset);
        if (bytesRead === 0) {
          break;
        }
        this.offset += bytesRead;
        this.parser.push(buffer.subarray(0, bytesRead));
      }
    } catch (error) {
      this.logger.warn("transcript_read_failed", {
        reason:
          error && typeof error === "object" && "code" in error
            ? String(error.code)
            : error instanceof Error
              ? error.name
              : "unknown",
      });
    } finally {
      await handle?.close();
    }
  }

  private ensureWatcher(): void {
    if (!this.running || this.watcher) {
      return;
    }
    try {
      const watcher = watch(this.filePath, () => void this.pollNow());
      watcher.on("error", () => {
        watcher.close();
        if (this.watcher === watcher) {
          this.watcher = undefined;
        }
      });
      watcher.on("close", () => {
        if (this.watcher === watcher) {
          this.watcher = undefined;
        }
      });
      watcher.unref();
      this.watcher = watcher;
    } catch {
      // The polling fallback will attach a watcher if the file appears later.
    }
  }
}

export class TranscriptTailManager {
  private readonly tailers = new Map<string, { filePath: string; tailer: TranscriptTailer }>();

  constructor(
    private readonly onUpdate: (sessionId: string, update: TranscriptUpdate) => void,
    private readonly logger: Logger,
    private readonly onMessage?: (sessionId: string, message: SessionMessage) => void,
  ) {}

  isTailing(sessionId: string): boolean {
    return this.tailers.has(sessionId);
  }

  start(sessionId: string, filePath: string): void {
    const current = this.tailers.get(sessionId);
    if (current?.filePath === filePath) {
      return;
    }
    current?.tailer.stop();
    const tailer = new TranscriptTailer(
      filePath,
      (update) => this.onUpdate(sessionId, update),
      this.logger,
      { onMessage: this.onMessage ? (message) => this.onMessage?.(sessionId, message) : undefined },
    );
    this.tailers.set(sessionId, { filePath, tailer });
    void tailer.start().catch((error) => {
      this.logger.warn("transcript_tail_start_failed", {
        sessionId: sessionId.slice(0, 8),
        reason: error instanceof Error ? error.name : "unknown",
      });
    });
  }

  stop(sessionId: string): void {
    this.tailers.get(sessionId)?.tailer.stop();
    this.tailers.delete(sessionId);
  }

  stopAll(): void {
    for (const { tailer } of this.tailers.values()) {
      tailer.stop();
    }
    this.tailers.clear();
  }
}

const HEADING_SCAN_BYTES = 1024 * 1024;

/**
 * The session's title as the transcript already holds it: Claude's own
 * `ai-title` (the last one wins) and the first user prompt, for a session that
 * was attached mid-conversation, where the live tail starts at the end and
 * would never see either. Reads at most HEADING_SCAN_BYTES from each end.
 */
export async function readTranscriptHeading(
  filePath: string,
): Promise<{ aiTitle?: string; firstPrompt?: string }> {
  let handle;
  try {
    handle = await open(filePath, "r");
    const { size } = await handle.stat();
    const read = async (position: number, length: number): Promise<string> => {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle!.read(buffer, 0, length, position);
      return buffer.subarray(0, bytesRead).toString("utf8");
    };
    const head = await read(0, Math.min(size, HEADING_SCAN_BYTES));
    const tailStart = Math.max(0, size - HEADING_SCAN_BYTES);
    const tail = tailStart === 0 ? head : await read(tailStart, size - tailStart);
    const result: { aiTitle?: string; firstPrompt?: string } = {};
    for (const line of head.split("\n")) {
      const message = parseLine(line);
      if (message?.role === "user" && message.text && !message.text.trim().startsWith("<")) {
        result.firstPrompt = message.text;
        break;
      }
    }
    for (const line of tail.split("\n")) {
      try {
        const entry = recordValue(JSON.parse(line));
        if (entry?.type === "ai-title" && typeof entry.aiTitle === "string" && entry.aiTitle) {
          result.aiTitle = truncateText(entry.aiTitle, 120);
        }
      } catch {
        // A partial first line of the tail window, or noise: skip it.
      }
    }
    return result;
  } catch {
    return {};
  } finally {
    await handle?.close();
  }
}

function parseLine(line: string): SessionMessage | undefined {
  try {
    return extractMessage(JSON.parse(line), 0);
  } catch {
    return undefined;
  }
}
