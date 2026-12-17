import { createHash, randomUUID } from "node:crypto";
import type { FollowupState, SessionKey } from "../protocol-v2";
import type { ChannelState, CommandResult, SendError, TypeCommand, WriteCheckPhase } from "./launcher-hub";
import { bgReplyText, looksLikeCommand } from "./paste-text";

/**
 * Where a launcher-bound Claude session stands, for typing into it (R55):
 * `held` while its Stop hook waits for the glasses, `ready` when agentd's own
 * read of Claude's sessions file shows it idle and nothing else is in the way,
 * `busy` otherwise. It is derived from Claude's file, never from hooks alone,
 * so a missed hook cannot leave a session stuck in either direction.
 */
export type LaunchState = "busy" | "held" | "ready";

/**
 * An opt-in exception to "ready comes from Claude's file alone", for sessions
 * with a running background subagent: Claude's file stays `busy` for as long as
 * the subagent lives, though the main prompt is free. See `bgPicture` for what
 * it takes. A main-thread `Stop` older than this is no evidence.
 */
export const BACKGROUND_STOP_FRESH_MS = 6 * 60 * 60_000;

/**
 * The permission modes (the `permission_mode` of a hook payload; the official
 * reference names `default`, `plan`, `acceptEdits`, `auto`, `dontAsk` and
 * `bypassPermissions`) in which a background reply may be typed. A reply typed
 * while Claude works only queues, and a finishing subagent never writes into
 * the prompt box; the one hazard is a modal dialog taking the keys.
 * - `auto`, `bypassPermissions`: no dialog opens (AUTO_APPROVING_MODES);
 * - `acceptEdits`, `dontAsk`, `default`: a dialog may open, so the evidence
 *   gains one guard, no approval pending of any origin (see `bgPicture`), and
 *   the screen checks around the paste stand between a dialog and the Enter;
 * - `plan`: refused, its plan-approval dialog is a modal that takes any keys;
 * - anything unknown or missing: refused.
 */
export const BG_ALLOWED_MODES: ReadonlySet<string> = new Set([
  "auto",
  "bypassPermissions",
  "acceptEdits",
  "dontAsk",
  "default",
]);
/** The modes in which Claude never stops to ask; every other allowed mode takes the extra approval guard. */
export const AUTO_APPROVING_MODES: ReadonlySet<string> = new Set(["auto", "bypassPermissions"]);

/** The brief's windows. */
export const READY_WAIT_MS = 60_000;
export const COMPACT_LIMIT_MS = 180_000;
export const READY_POLL_MS = 250;
/**
 * How long after the launcher's own readiness wait a model or text command may
 * still take: the `/model` dialog (5 s), its result (10 s) and a recovery (5 s),
 * with room to spare. Past it the launcher is not answering, and the command is
 * cancelled.
 */
const RESULT_SLACK_MS = 30_000;
/** How long after the launcher's ok a background reply waits to see Claude take its prompt. */
const BG_ACCEPT_MS = 15_000;
/** How often bound sessions are looked at when nothing is waiting on them. */
const WATCH_MS = 500;

export const CLAUDE_MODELS: readonly string[] = ["opus", "sonnet", "haiku"];

export interface SessionRead {
  status: string;
  statusUpdatedAt: number;
  /** When given, it must be the bound session's own id. */
  sessionId?: string;
}

/** What SessionStates reads besides Claude's file. */
export interface StateSources {
  /** The live binding, or undefined when no launcher holds the session. */
  binding(key: SessionKey): { gen: number; claudePid?: number; uncertain: boolean } | undefined;
  /** The session's Stop hook is held for the glasses. */
  held(key: SessionKey): boolean;
  /** An approval or a question is waiting on the session. */
  asking(key: SessionKey): boolean;
  /** Ends the binding's uncertainty; the launcher is told. */
  clearUncertain(key: SessionKey): void;
  /** Subagents the session store counts as running (SubagentStart seen, SubagentStop not yet). Absent: none. */
  subagents?(key: SessionKey): number;
  /**
   * An approval of any origin (a subagent's included) is pending on the
   * session. Outside the auto-approving modes a background reply needs this to
   * exist and to say no; absent, such a mode is refused.
   */
  approvalPending?(key: SessionKey): boolean;
  /**
   * What the launcher last reported its screen shows of the prompt box (`empty`, `text`, `dialog`, `plan`,
   * `unreadable`) and how long ago agentd heard it; absent until a report has come.
   */
  screen?(key: SessionKey): { box: string; ageMs: number } | undefined;
}

/**
 * How old a launcher's report of its screen may be and still count. The launcher repeats an unchanged report
 * about every second, so one older than this is a launcher that is silent (a busy event loop, a command in
 * flight, an older launcher): the file-based rules apply then.
 */
export const SCREEN_FRESH_MS = 3000;

/** How long a channel reply waits for Claude to be seen carrying on after a Stop was given a reply. */
export const STOP_CONSUME_MS = 10_000;

/** Channel replies outstanding for one session (waiting or being sent); beyond it a reply fails busy at once. */
export const CHANNEL_QUEUE_MAX = 20;

/**
 * What the launcher's own screen says about typing a reply, for a session in an auto-approving mode:
 * `ready` (the box is found and empty, nothing asks, nothing is in flight), the reason the box is not usable
 * (`text`, `dialog`, `plan`, `unreadable`), or `no` (no verdict: another mode, no fresh report, or something
 * agentd knows of is in the way, so the file-based rules decide).
 */
export type ScreenVerdict = "ready" | "text" | "dialog" | "plan" | "unreadable" | "no";

interface CompactWatch {
  gen: number;
  /** The launcher has typed it: a compact before that is the laptop's own. */
  written: boolean;
  manualPreSeen: boolean;
  done: () => void;
}

interface Entry {
  latchAt?: number;
  /**
   * A latch agentd has seen Claude get past. The next command still carries
   * it as `notBefore`, so the launcher checks the same barrier at its write.
   */
  passedLatchAt?: number;
  /** Bumped on every change of `latchAt` or `passedLatchAt`, so a restore can tell whether it still owns them. */
  latchVersion: number;
  inFlight: boolean;
  compact?: CompactWatch;
  /**
   * When agentd saw a main-thread `Stop` (stop_hook_active not true) and no
   * sign of main-thread work since: see `trackMainThread` for what clears it.
   */
  stopAt?: number;
  /** Why `stopAt` is not set: the name of what took the Stop away, for the log. Absent before any Stop. */
  stopCause?: string;
  /** The `permission_mode` of the latest main-thread hook; undefined when that hook carried none. */
  mode?: string;
  /** Dialogs hooks announced that no Post or Result hook has closed yet (any agent's), by kind, with when. */
  dialogs?: Map<string, { at: number; count: number; tool?: string }>;
  /** When a held Stop was given a reply: the channel replies behind it wait until Claude is seen to carry on. */
  stopDeliveredAt?: number;
  /** A reply typed on the screen route that Claude has not yet taken as a prompt. */
  queued?: { text: string; at: number; sawPrompt: boolean };
}

/** What the evidence for a background reply says, short of the phone's switch (the router adds it). */
export interface BgPicture {
  /** Every item of evidence but the permission mode holds. */
  eligible: boolean;
  /** The main thread's latest known permission mode is one a reply may be typed in, and its extra guard holds. */
  modeOk: boolean;
}

/** The readiness latch alone, as it was before a write; never the Stop evidence, which a revocation owns. */
export interface LatchSnapshot {
  latchAt?: number;
  passedLatchAt?: number;
}

/** A prompt or a reply with every whitespace removed, so that it can be compared with the other. */
function squash(text: string | undefined): string {
  return (text ?? "").replace(/\s+/g, "");
}

/** A hook fired inside a subagent carries that subagent's id; the main thread's does not. */
function isSubagentHook(payload: Record<string, unknown>): boolean {
  return payload.agent_id !== undefined && payload.agent_id !== null && payload.agent_id !== "";
}

/**
 * Hooks whose main-thread firing takes the Stop away in every mode: a new turn
 * (a prompt, a background task's report, a compact, a restart) or a tool the
 * classifier refused.
 */
const MAIN_THREAD_TURN: ReadonlySet<string> = new Set([
  "UserPromptSubmit",
  "UserPromptExpansion",
  "PermissionDenied",
  "PreCompact",
  "PostCompact",
  "SessionStart",
  "SessionEnd",
  "StopFailure",
]);
/**
 * Main-thread tool use takes the Stop away only where a tool can open a dialog.
 * In `auto` and `bypassPermissions` none does, and a reply typed while the main
 * thread works only queues, so tool use there is no reason to refuse; the turn
 * hooks above still are.
 */
const MAIN_THREAD_TOOL: ReadonlySet<string> = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure"]);
/**
 * Hooks that mean something is, or may be, waiting on the wearer, whichever
 * thread fired them. A SubagentStop is not one: background agents finishing is
 * normal and puts nothing on the main screen.
 */
export const BLOCKING_HOOKS: ReadonlySet<string> = new Set(["PermissionRequest", "Elicitation", "ElicitationResult"]);
/**
 * The hooks agentd's dialog tracking depends on beyond the blocking ones: what closes a dialog (a tool's
 * Post hooks, a denial), what announces one (a notification) and what ends one (a prompt, a Stop). The
 * plugin's hooks.json must register every one of these and every blocking hook, or the tracking never runs.
 */
export const DIALOG_TRACKING_HOOKS: readonly string[] = [
  "Notification",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionDenied",
  "UserPromptSubmit",
  "Stop",
];
/**
 * Notifications that are not a dialog (idle, a login, a finished or resumed
 * background agent, a plugin's own): they leave the Stop alone. Every other type,
 * a dialog's (`permission_prompt`, `elicitation_dialog`, ...) or one agentd does
 * not know or that has none, takes it away.
 */
const QUIET_NOTIFICATIONS: ReadonlySet<string> = new Set([
  "idle_prompt",
  "auth_success",
  "auth_storage_failure",
  "elicitation_complete",
  "elicitation_response",
  "agent_completed",
  "quota_auto_resume_fired",
  "quota_auto_resume_stale",
  "quota_auto_resume_disabled",
  "plugin_notification",
]);
/**
 * What Claude's sessions file may say while a background reply is typed: `busy`,
 * and `shell`, which the live file showed at an idle-looking prompt ("Waiting for
 * background agents to finish") although no document defines it. `idle` takes the
 * ordinary path; anything else or unknown is refused.
 */
export const BG_FILE_STATUSES: ReadonlySet<string> = new Set(["busy", "shell"]);

/**
 * What Claude's sessions file may say while a reply is typed on the launcher's screen report: `idle`, `busy` and
 * `shell` and nothing else. `waiting` (Claude says it waits for the user), an unknown word or no status at all
 * refuse, as they do for the hook route.
 */
export const SCREEN_FILE_STATUSES: ReadonlySet<string> = new Set(["idle", "busy", "shell"]);

/**
 * How long a dialog a hook announced (a permission request, an elicitation, a dialog notification) holds the
 * screen route back before its own Post or Result hook, a prompt or a Stop clears it: a hook lost on the way
 * cannot block replies for good. The hooks arrive before Claude has drawn the dialog, and before agentd's own
 * approval manager has registered anything, so the screen and the approval count cannot be the only guards.
 */
export const DIALOG_ANNOUNCED_MS = 30_000;

/**
 * How long a reply queued behind a running turn keeps the Stop from being held for the glasses: Claude takes
 * the queued prompt at the end of the turn, and a hold there would keep it from doing so. A UserPromptSubmit
 * that holds the reply's text ends it sooner, and so does the next main-thread Stop after any prompt (Claude
 * took the reply in some other way: joined with a prompt of the laptop's, or put back by Esc).
 */
export const QUEUED_REPLY_MS = 3 * 60_000;

/** The tool a hook is about, or none. */
function toolName(payload: Record<string, unknown>): string | undefined {
  return typeof payload.tool_name === "string" && payload.tool_name.length > 0 ? payload.tool_name : undefined;
}

/** What a permission request or its tool's Post hook say of one tool call: the same on both, never kept as text. */
function toolSignature(payload: Record<string, unknown>): string {
  let input = "";
  try {
    input = JSON.stringify(payload.tool_input ?? null) ?? "";
  } catch {
    input = "";
  }
  return createHash("sha256").update(`${typeof payload.tool_name === "string" ? payload.tool_name : ""}\u0000${input}`).digest("hex").slice(0, 16);
}

export class SessionStates {
  private readonly entries = new Map<SessionKey, Entry>();

  constructor(
    private readonly readSession: (claudePid: number) => SessionRead | undefined,
    private readonly clock: () => number,
    private readonly sources: StateSources,
  ) {}

  /**
   * The post-write freshness barrier: until Claude's file shows an idle newer
   * than `at`, the session is not ready. Set synchronously on a Stop delivery
   * and on `command_written`; it only ever moves forward.
   */
  latch(key: SessionKey, at: number, keepStop = false): void {
    const entry = this.entry(key);
    // Whatever the latch stands for (a write, a delivered Stop) is main-thread
    // work. A background reply's own paste keeps the evidence until its Enter is allowed.
    if (!keepStop) {
      entry.stopAt = undefined;
      entry.stopCause = "typed_write_or_delivered_stop";
    }
    entry.latchAt = entry.latchAt === undefined ? at : Math.max(entry.latchAt, at);
    entry.latchVersion += 1;
  }

  /**
   * The command that set it is known to be done; the next one carries no
   * barrier. A latch newer than `upTo` (a Stop delivery since) stays.
   */
  clearLatch(key: SessionKey, upTo = Number.POSITIVE_INFINITY): void {
    const entry = this.entries.get(key);
    if (!entry) {
      return;
    }
    if (entry.latchAt === undefined || entry.latchAt <= upTo) {
      entry.latchAt = undefined;
    }
    entry.passedLatchAt = undefined;
    entry.latchVersion += 1;
  }

  latchAt(key: SessionKey): number | undefined {
    return this.entries.get(key)?.latchAt;
  }

  /** What the next `type_command` carries as `notBefore`. */
  notBefore(key: SessionKey): number | undefined {
    const entry = this.entries.get(key);
    return entry?.latchAt ?? entry?.passedLatchAt;
  }

  /** The readiness latch as it is now, for a write that may have to put it back. */
  snapshotLatch(key: SessionKey): LatchSnapshot {
    const entry = this.entries.get(key);
    return { latchAt: entry?.latchAt, passedLatchAt: entry?.passedLatchAt };
  }

  /** Counts every change of the latch; compare two reads to know whether it moved in between. */
  latchVersion(key: SessionKey): number {
    return this.entries.get(key)?.latchVersion ?? 0;
  }

  /**
   * A paste that was cleared away (a `not_sent`, a takeover or a cancel before the Enter) submitted
   * nothing: the barrier its first write set would wait for an idle that can never come. The latch,
   * and only the latch, goes back to what it was before the paste, and only when nothing has changed
   * it since that write (`version` is what `latchVersion` said right after it): a newer latch, a
   * cleared one or another command's write stands. The Stop evidence is never touched here, so
   * what a revocation took away stays gone. True when it was restored.
   */
  restoreLatch(key: SessionKey, snapshot: LatchSnapshot, version: number): boolean {
    const entry = this.entries.get(key);
    if (!entry || entry.latchVersion !== version) {
      return false;
    }
    entry.latchAt = snapshot.latchAt;
    entry.passedLatchAt = snapshot.passedLatchAt;
    entry.latchVersion += 1;
    return true;
  }

  /** The evidence of a main-thread Stop is used up or gone. */
  clearStop(key: SessionKey): void {
    const entry = this.entries.get(key);
    if (entry) {
      entry.stopAt = undefined;
      entry.stopCause = "used_by_a_reply";
    }
  }

  /** The hooks that tell agentd something the file cannot. */
  onHook(key: SessionKey, event: string, payload: Record<string, unknown>): void {
    this.trackMainThread(key, event, payload);
    switch (event) {
      case "UserPromptSubmit":
        // Nothing is typed while uncertain, so a prompt now is the wearer's own:
        // whatever was left on the screen, they have dealt with it.
        if (this.sources.binding(key)?.uncertain) {
          this.sources.clearUncertain(key);
        }
        {
          // A prompt that holds the queued reply is Claude taking it (alone, or joined with one typed at the
          // laptop): the Stop may be held again. Any other prompt is a turn of its own, and the Stop that ends
          // it (see trackMainThread) is the next word on whether the reply is still waiting.
          const entry = this.entries.get(key);
          if (entry?.queued) {
            if (typeof payload.prompt === "string" && entry.queued.text.length > 0 && squash(payload.prompt).includes(entry.queued.text)) {
              entry.queued = undefined;
            } else {
              entry.queued.sawPrompt = true;
            }
          }
        }
        break;
      case "PreCompact": {
        const watch = this.entries.get(key)?.compact;
        if (watch) {
          watch.manualPreSeen =
            watch.written && payload.trigger === "manual" && this.sources.binding(key)?.gen === watch.gen;
        }
        break;
      }
      case "PostCompact": {
        const entry = this.entries.get(key);
        const watch = entry?.compact;
        if (!entry || !watch) {
          break;
        }
        if (watch.manualPreSeen && payload.trigger !== "auto" && this.sources.binding(key)?.gen === watch.gen) {
          entry.compact = undefined;
          watch.done();
        } else {
          watch.manualPreSeen = false;
        }
        break;
      }
    }
  }

  /**
   * The background-reply evidence from hooks. A Stop hook alone does not prove
   * the main turn is over (another Stop hook can continue it, which is what
   * `stop_hook_active` says), so a Stop only counts when it says it is not a
   * continuation, and everything that shows the main thread working, or
   * something waiting on the wearer, takes it away. Hooks fired inside a
   * subagent (`agent_id`) say nothing about the main thread, except those that
   * can put a dialog on the main screen, which clear it whoever fired them.
   * Notifications are told apart by `notification_type`, never by their text.
   */
  private trackMainThread(key: SessionKey, event: string, payload: Record<string, unknown>): void {
    const sub = isSubagentHook(payload);
    const entry = this.entry(key);
    // Sticky: only a valid `permission_mode` replaces the mode last known. A hook without the field (the
    // idle_prompt notification, a minute after a Stop, carries none in the real logs) says nothing about
    // it and must not wipe it; a mode never seen stays unknown, and unknown is refused.
    if (!sub && typeof payload.permission_mode === "string" && payload.permission_mode.length > 0 && payload.permission_mode.length <= 40) {
      entry.mode = payload.permission_mode;
    }
    const revoke = (cause: string): void => {
      entry.stopAt = undefined;
      entry.stopCause = cause;
    };
    this.trackDialogs(entry, event, payload, sub);
    if (event === "Stop") {
      const continued = payload.stop_hook_active !== undefined && payload.stop_hook_active !== false;
      if (sub || continued) {
        revoke(continued ? "stop_hook_active" : "stop_from_subagent");
      } else {
        entry.stopAt = this.clock();
        entry.stopCause = undefined;
        // The turn of a prompt that was not our reply ended: whatever became of the queued reply (joined with
        // that prompt, put back by Esc, taken without a hook), it is not waiting behind a turn any more.
        if (entry.queued?.sawPrompt) {
          entry.queued = undefined;
        }
      }
    } else if (event === "Notification") {
      const type = payload.notification_type;
      if (typeof type !== "string" || !QUIET_NOTIFICATIONS.has(type)) {
        revoke(`Notification:${typeof type === "string" && /^[a-z_]{1,40}$/.test(type) ? type : "unknown"}`);
      }
    } else if (BLOCKING_HOOKS.has(event)) {
      revoke(event);
    } else if (!sub && MAIN_THREAD_TURN.has(event)) {
      revoke(event);
    } else if (!sub && MAIN_THREAD_TOOL.has(event) && !AUTO_APPROVING_MODES.has(entry.mode ?? "")) {
      revoke(event);
    }
  }

  /**
   * The dialogs hooks announce, from any agent: a permission request, an elicitation, a dialog notification.
   * They arrive before Claude has drawn the dialog and before agentd's approval manager knows of the request,
   * and agentd may answer the request without Claude's own dialog going away, so a reply typed on the screen
   * route has to stop at them. Each is closed by its own Post or Result hook; a prompt of the wearer's or the
   * main thread's Stop closes all; and none outlives DIALOG_ANNOUNCED_MS.
   */
  private trackDialogs(entry: Entry, event: string, payload: Record<string, unknown>, sub: boolean): void {
    const dialogs = (entry.dialogs ??= new Map());
    const now = this.clock();
    const notification = typeof payload.notification_type === "string" ? payload.notification_type : "";
    // One marker per kind, counting how many of that kind are open: two requests for the same tool call are two
    // dialogs, and the first Post hook closes one of them.
    const open = (kind: string, tool?: string): void => {
      const known = dialogs.get(kind);
      dialogs.set(kind, { at: now, count: (known?.count ?? 0) + 1, ...(tool !== undefined ? { tool } : {}) });
    };
    const close = (kind: string): void => {
      const known = dialogs.get(kind);
      if (known && known.count > 1) {
        known.count -= 1;
      } else {
        dialogs.delete(kind);
      }
    };
    if (event === "PermissionRequest") {
      open(`perm:${toolSignature(payload)}`, toolName(payload));
    } else if (event === "Elicitation") {
      open("elicit");
    } else if (event === "ElicitationResult") {
      close("elicit");
    } else if (event === "Notification") {
      if (notification === "elicitation_complete" || notification === "elicitation_response") {
        dialogs.delete("elicit");
        dialogs.delete("note:elicitation_dialog");
      } else if (!QUIET_NOTIFICATIONS.has(notification)) {
        dialogs.set(`note:${/^[a-z_]{1,40}$/.test(notification) ? notification : "unknown"}`, { at: now, count: 1 });
      }
    } else if (event === "PostToolUse" || event === "PostToolUseFailure" || event === "PermissionDenied") {
      const exact = `perm:${toolSignature(payload)}`;
      if (dialogs.has(exact)) {
        close(exact);
      } else {
        // The Post hook's input need not equal the request's (an AskUserQuestion's carries the answers, a
        // tool's may be a superset): with exactly one dialog open for that tool, it is that one's.
        const tool = toolName(payload);
        const same = tool === undefined ? [] : [...dialogs].filter(([kind, marker]) => kind.startsWith("perm:") && marker.tool === tool);
        if (same.length === 1) {
          close(same[0][0]);
        }
      }
      if (![...dialogs.keys()].some((kind) => kind.startsWith("perm:"))) {
        dialogs.delete("note:permission_prompt");
      }
    } else if (!sub && event === "UserPromptSubmit") {
      dialogs.clear();
    } else if (!sub && event === "Stop" && (payload.stop_hook_active === undefined || payload.stop_hook_active === false)) {
      dialogs.clear();
    }
  }

  /** A dialog a hook announced is not yet closed (and not yet old enough to be a hook that was lost). */
  dialogAnnounced(key: SessionKey): boolean {
    const dialogs = this.entries.get(key)?.dialogs;
    if (!dialogs) {
      return false;
    }
    const now = this.clock();
    for (const [kind, { at }] of dialogs) {
      if (now - at > DIALOG_ANNOUNCED_MS || now < at) {
        dialogs.delete(kind);
      }
    }
    return dialogs.size > 0;
  }

  /** A reply typed on the screen route went in (its Enter was pressed) and Claude has not taken it as a prompt yet. */
  markQueued(key: SessionKey, text: string): void {
    this.entry(key).queued = { text: squash(text), at: this.clock(), sawPrompt: false };
  }

  /** The reply did not queue (it failed, or was cancelled): nothing waits behind a turn. */
  clearQueued(key: SessionKey): void {
    const entry = this.entries.get(key);
    if (entry) {
      entry.queued = undefined;
    }
  }

  /** A reply is queued behind a turn: the Stop is not held for the glasses meanwhile, or Claude would never take it. */
  queuedPending(key: SessionKey): boolean {
    const entry = this.entries.get(key);
    const queued = entry?.queued;
    if (!entry || !queued) {
      return false;
    }
    if (this.clock() - queued.at > QUEUED_REPLY_MS || this.clock() < queued.at) {
      entry.queued = undefined;
      return false;
    }
    return true;
  }

  /**
   * For the log only: the first rule of the background-reply evidence that fails
   * for the session, by name, with the raw file status, the main-thread mode and
   * the age of the Stop in seconds. The router adds the phone's switch and the
   * laptop draft. Never a decision, and never anything typed or shown.
   */
  bgDiagnosis(
    key: SessionKey,
    ownsClaim = false,
  ): { rule: string; status: string; mode: string; stopAgeSec: number | null; subagents: number } {
    const binding = this.sources.binding(key);
    const entry = this.entries.get(key);
    const file = binding?.claudePid === undefined ? undefined : this.readSession(binding.claudePid);
    const subagents = this.sources.subagents?.(key) ?? 0;
    const stopAgeMs = entry?.stopAt === undefined ? null : this.clock() - entry.stopAt;
    const stopAge = stopAgeMs === null ? null : Math.round(stopAgeMs / 1000);
    const mode = entry?.mode !== undefined && /^[A-Za-z]{1,40}$/.test(entry.mode) ? entry.mode : "unknown";
    const status = file && /^[a-z_]{1,20}$/.test(file.status) ? file.status : file ? "other" : "none";
    const rule = (): string => {
      if (!binding || binding.claudePid === undefined) {
        return "not_bound";
      }
      if (!BG_ALLOWED_MODES.has(entry?.mode ?? "")) {
        return `mode_not_allowed:${mode}`;
      }
      if (subagents < 1) {
        return "no_running_subagent";
      }
      if (!file) {
        return "file_status:none";
      }
      if (!BG_FILE_STATUSES.has(file.status)) {
        return `file_status:${status}`;
      }
      if (file.sessionId !== key.slice(key.indexOf(":") + 1)) {
        return "file_of_another_session";
      }
      if (entry?.stopAt === undefined) {
        return entry?.stopCause === undefined ? "no_main_thread_stop" : `stop_revoked_by:${entry.stopCause}`;
      }
      if (stopAgeMs === null || stopAgeMs < 0 || stopAgeMs > BACKGROUND_STOP_FRESH_MS) {
        return "stop_too_old";
      }
      if (this.sources.asking(key)) {
        return "approval_pending";
      }
      if (this.sources.held(key)) {
        return "stop_held";
      }
      if (binding.uncertain) {
        return "uncertain";
      }
      if (entry?.inFlight === true && !ownsClaim) {
        return "in_flight";
      }
      const picture = this.bgPicture(key, ownsClaim);
      return picture.eligible && picture.modeOk ? "ok" : "mode_guard";
    };
    return { rule: rule(), status, mode, stopAgeSec: stopAge, subagents };
  }

  /** The main thread's permission mode as a name for the log (`unknown` when no hook has carried one). */
  modeName(key: SessionKey): string {
    const mode = this.entries.get(key)?.mode;
    return mode !== undefined && /^[A-Za-z]{1,40}$/.test(mode) ? mode : "unknown";
  }

  /**
   * Whether a TEXT reply may be typed on the launcher's own word about its screen, whatever Claude's file
   * says (idle, busy or shell: a turn, a background task or a monitor keeps it from idle while the box
   * is empty and usable, and a reply typed then only queues). Only where Claude never stops to ask (the
   * sticky mode is `auto` or `bypassPermissions`, known), for the bound session's own file, with nothing
   * held, asked (an approval or a question of any origin), uncertain or (unless `ownsClaim`, for the
   * command that holds the claim, whose own checks at the write are then the authority) in flight. Without
   * `ownsClaim` the launcher's last report must be fresh; the verdict is its box state. Never for
   * compact or model, which keep the idle rule.
   */
  screenVerdict(key: SessionKey, ownsClaim = false): ScreenVerdict {
    const binding = this.sources.binding(key);
    const entry = this.entries.get(key);
    if (
      this.sources.held(key) ||
      !binding ||
      binding.claudePid === undefined ||
      binding.uncertain ||
      (entry?.inFlight === true && !ownsClaim) ||
      this.sources.asking(key) ||
      entry?.mode === undefined ||
      !AUTO_APPROVING_MODES.has(entry.mode)
    ) {
      return "no";
    }
    const file = this.readSession(binding.claudePid);
    if (
      !file ||
      !SCREEN_FILE_STATUSES.has(file.status) ||
      (file.sessionId !== undefined && file.sessionId !== key.slice(key.indexOf(":") + 1))
    ) {
      return "no";
    }
    // A hook announced a dialog that no Post or Result hook has closed: whatever the screen showed last, and
    // whatever the approval count says, Claude's own dialog may be about to take the keys. For the command that
    // holds the claim this ends its evidence; for a new one it only speaks where the screen route would apply.
    const announced = this.dialogAnnounced(key);
    if (ownsClaim) {
      return announced ? "dialog" : "ready";
    }
    const report = this.sources.screen?.(key);
    if (!report || report.ageMs > SCREEN_FRESH_MS) {
      return "no";
    }
    if (announced) {
      return "dialog";
    }
    switch (report.box) {
      case "empty":
        return "ready";
      case "text":
      case "dialog":
      case "plan":
      case "unreadable":
        return report.box;
      default:
        return "no";
    }
  }

  /**
   * Whether the hook evidence for typing a background reply holds: Claude's
   * file says `busy` (never `waiting`, never `idle`, which takes the ordinary
   * path), for this session; the session is bound, with nothing held, asked,
   * uncertain or (unless `ownsClaim`, for the command that holds it) in flight;
   * a main-thread Stop, not a continued one, is no older than
   * BACKGROUND_STOP_FRESH_MS with no main-thread work since; and the store
   * counts a running subagent. `modeOk` is the permission-mode item (an allowed
   * mode, and outside `auto` and `bypassPermissions` no pending approval of any
   * origin), kept apart so the phone can be told that one is what is missing.
   * A PermissionRequest or an elicitation or permission notification, from any
   * agent, has already taken the Stop away (`trackMainThread`). The laptop draft and
   * the phone's switch are the router's.
   */
  bgPicture(key: SessionKey, ownsClaim = false): BgPicture {
    const no: BgPicture = { eligible: false, modeOk: false };
    const binding = this.sources.binding(key);
    const entry = this.entries.get(key);
    if (
      this.sources.held(key) ||
      !binding ||
      binding.claudePid === undefined ||
      binding.uncertain ||
      (entry?.inFlight === true && !ownsClaim) ||
      this.sources.asking(key)
    ) {
      return no;
    }
    const file = this.readSession(binding.claudePid);
    if (!file || !BG_FILE_STATUSES.has(file.status) || file.sessionId !== key.slice(key.indexOf(":") + 1)) {
      return no;
    }
    const stopAge = entry?.stopAt === undefined ? undefined : this.clock() - entry.stopAt;
    if (stopAge === undefined || stopAge < 0 || stopAge > BACKGROUND_STOP_FRESH_MS) {
      return no;
    }
    if ((this.sources.subagents?.(key) ?? 0) < 1) {
      return no;
    }
    const mode = entry?.mode;
    if (mode === undefined || !BG_ALLOWED_MODES.has(mode)) {
      return { eligible: true, modeOk: false };
    }
    // Where a dialog may open nothing may be waiting on the wearer, and that
    // has to be known, not assumed.
    const guarded = AUTO_APPROVING_MODES.has(mode) || this.sources.approvalPending?.(key) === false;
    return { eligible: true, modeOk: guarded };
  }

  /**
   * From now on a manual PreCompact, then a PostCompact, of this session under
   * binding `gen` is this compact finishing. One compact is watched at a time.
   */
  armCompact(key: SessionKey, gen: number, done: () => void): void {
    this.entry(key).compact = { gen, written: false, manualPreSeen: false, done };
  }

  /** The armed compact's first write happened. */
  compactWritten(key: SessionKey): void {
    const watch = this.entries.get(key)?.compact;
    if (watch) {
      watch.written = true;
    }
  }

  disarmCompact(key: SessionKey): void {
    const entry = this.entries.get(key);
    if (entry) {
      entry.compact = undefined;
    }
  }

  /** One command at a time per session, through its completion. False when one is already running. */
  claim(key: SessionKey): boolean {
    const entry = this.entry(key);
    if (entry.inFlight) {
      return false;
    }
    entry.inFlight = true;
    return true;
  }

  /** A command holds the session's claim. */
  claimed(key: SessionKey): boolean {
    return this.entries.get(key)?.inFlight === true;
  }

  release(key: SessionKey): void {
    const entry = this.entries.get(key);
    if (entry) {
      entry.inFlight = false;
    }
  }

  /** The session ended: nothing about it is worth keeping. */
  forget(key: SessionKey): void {
    this.entries.delete(key);
  }

  state(key: SessionKey): LaunchState {
    if (this.sources.held(key)) {
      return "held";
    }
    const binding = this.sources.binding(key);
    const entry = this.entries.get(key);
    // A running command keeps the latch it set: only an idle seen after the
    // command is over may clear it.
    if (!binding || entry?.inFlight || this.sources.asking(key) || binding.claudePid === undefined) {
      return "busy";
    }
    const id = key.slice(key.indexOf(":") + 1);
    const file = this.readSession(binding.claudePid);
    if (!file || file.status !== "idle" || (file.sessionId !== undefined && file.sessionId !== id)) {
      return "busy";
    }
    if (entry?.latchAt !== undefined) {
      if (!(file.statusUpdatedAt > entry.latchAt)) {
        return "busy";
      }
      entry.passedLatchAt = entry.latchAt;
      entry.latchAt = undefined;
      entry.latchVersion += 1;
      // R141: Claude has been seen idle since the write that left it uncertain.
      if (binding.uncertain) {
        this.sources.clearUncertain(key);
        return "ready";
      }
    }
    return binding.uncertain ? "busy" : "ready";
  }

  /**
   * The channel route's gate. A running turn is no reason to wait (Claude Code queues the message itself),
   * and neither is the idle latch a pushed reply leaves. What still holds a reply: a held Stop (`held`),
   * and a dialog (asked, announced by a hook, or `waiting` in Claude's file), a command in flight, or a
   * binding without a Claude pid (`wait`). Undefined: push it.
   */
  channelGate(key: SessionKey): "held" | "wait" | undefined {
    if (this.sources.held(key)) {
      return "held";
    }
    const binding = this.sources.binding(key);
    if (!binding || binding.claudePid === undefined || this.entries.get(key)?.inFlight) {
      return "wait";
    }
    if (this.sources.asking(key) || this.dialogAnnounced(key)) {
      return "wait";
    }
    // The launcher's own fresh word that a dialog or the plan footer is on screen, the same freshness the Screen
    // route uses, whatever Claude's file and the approval count say.
    const report = this.sources.screen?.(key);
    if (report && report.ageMs <= SCREEN_FRESH_MS && (report.box === "dialog" || report.box === "plan")) {
      return "wait";
    }
    const file = this.readSession(binding.claudePid);
    const own = file !== undefined && (file.sessionId === undefined || file.sessionId === key.slice(key.indexOf(":") + 1));
    if (file !== undefined && !own) {
      // The process reports another session than this key: it left this one (/resume, /clear) and rk has not
      // rebound yet. A reply for the old session would land in the new conversation, so it waits, and ends
      // as busy if the binding does not catch up.
      return "wait";
    }
    if (own && file.status === "waiting") {
      return "wait";
    }
    // A reply given to a held Stop is not Claude's yet: the Stop hook's response is still on its way. Behind it,
    // nothing goes in until the file shows Claude at work again after the delivery (or the window has passed).
    const stopAt = this.entries.get(key)?.stopDeliveredAt;
    if (stopAt !== undefined) {
      const consumed = own && file.status !== "idle" && file.statusUpdatedAt >= stopAt;
      if (consumed || this.clock() - stopAt > STOP_CONSUME_MS || this.clock() < stopAt) {
        this.entries.get(key)!.stopDeliveredAt = undefined;
      } else {
        return "wait";
      }
    }
    return undefined;
  }

  /** A held Stop was given a reply (see `Entry.stopDeliveredAt`). */
  markStopDelivered(key: SessionKey): void {
    this.entry(key).stopDeliveredAt = this.clock();
  }

  /**
   * Messaging only, never a readiness decision: Claude's own file says `busy`
   * and nothing else is in the way (nothing held, asked, in flight or uncertain).
   */
  fileBusy(key: SessionKey): boolean {
    const binding = this.sources.binding(key);
    if (
      this.sources.held(key) ||
      this.sources.asking(key) ||
      !binding ||
      binding.uncertain ||
      binding.claudePid === undefined ||
      this.entries.get(key)?.inFlight
    ) {
      return false;
    }
    const file = this.readSession(binding.claudePid);
    return file !== undefined && BG_FILE_STATUSES.has(file.status) && (file.sessionId === undefined || file.sessionId === key.slice(key.indexOf(":") + 1));
  }

  private entry(key: SessionKey): Entry {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { inFlight: false, latchVersion: 0 };
      this.entries.set(key, entry);
    }
    return entry;
  }
}

/** What the router needs of the launcher hub. */
export interface LauncherPort {
  binding(key: SessionKey): { gen: number; claudePid?: number; uncertain: boolean } | undefined;
  boundKeys(): SessionKey[];
  /** Why the key's last binding ended, while it has none. */
  unboundReason(key: SessionKey): SendError | undefined;
  send(key: SessionKey, cmd: Omit<TypeCommand, "cmdId" | "gen"> & { cmdId?: string }): Promise<CommandResult>;
  cancel(key: SessionKey, reason: "cancelled" | "taken_over"): void;
  /** R148: cancel one command on the connection that received it, past its result too. */
  cancelCommand(cmdId: string): void;
  setUncertain(key: SessionKey, uncertain: boolean): void;
  /** R149: Claude took a prompt in the session. */
  promptSubmitted(key: SessionKey, at: number): void;
  laptopDraft(key: SessionKey): boolean;
  compactDone(key: SessionKey, cmdId: string): void;
  onChange(cb: (key: SessionKey) => void): void;
  onCommandWritten(cb: (key: SessionKey, cmdId: string, at: number) => void): void;
  /** R165: the launcher's own result for a command agentd had already cancelled. */
  onLateResult(cb: (cmdId: string, ok: boolean) => void): void;
  /** A launcher asks, mid-command, whether a background reply may write now (`paste`, then `enter`). */
  onWriteCheck?(cb: (key: SessionKey, cmdId: string, phase: WriteCheckPhase) => boolean): void;
  /** The session's reply channel; a port without one has none. */
  channelState?(key: SessionKey): ChannelState;
  /** One reply to the channel server. `channel_unavailable` means nothing was sent. */
  channelSend?(key: SessionKey, cmdId: string, text: string): Promise<CommandResult>;
}

export interface RouterTimings {
  readyWaitMs: number;
  compactLimitMs: number;
  pollMs: number;
  /** R165: how long a cancel waits to hear whether the launcher typed the command anyway. */
  cancelSettleMs: number;
  /** How long a background reply waits, after the launcher pressed Enter, to see Claude take its prompt. */
  bgAcceptMs: number;
}

export const CANCEL_SETTLE_MS = 500;

/** `consumed`: the command was typed before it failed, so its msgId must not be reused. */
export type RouteOutcome = { ok: true } | { ok: false; error: string; consumed?: boolean };

export type LauncherCommand =
  | { command: "compact" }
  | { command: "model"; model: string }
  | { command: "text"; text: string };

const OK: RouteOutcome = { ok: true };
const fail = (error: string): RouteOutcome => ({ ok: false, error });

interface Running {
  cmdId: string;
  written: boolean;
  writtenAt?: number;
  gen: number;
  abort: (error: string) => void;
  /** Set while a cancel waits to settle: the launcher has answered for the command. */
  settled?: () => void;
  /** A background reply (see `bgAssess`): written is its paste, `enterGranted` its Enter allowed. */
  bg?: boolean;
  /**
   * With `bg`: allowed on the launcher's screen report (auto-approving modes), not on the subagent evidence.
   * Typed though a turn runs, it only queues, so its Enter is the end: no prompt of Claude's is waited for.
   */
  screen?: boolean;
  /** The text of a screen reply, for its queued marker at the Enter's grant. */
  text?: string;
  /** The screen reply ended OK: it stays queued. */
  queuedOk?: boolean;
  enterGranted?: boolean;
  /** Whether the phone that sent the reply is still trusted; asked at every write check. */
  allowed?: () => boolean;
  /** An approval, a question or a Stop hold opened while an ordinary reply was pasted: its Enter is refused. */
  blocked?: boolean;
  /** The command was aborted here; no later write check of it is answered yes. */
  dead?: boolean;
  /** A background reply: called with the prompt of a UserPromptSubmit seen after its Enter was allowed. */
  accept?: (prompt: string | undefined) => void;
  /** `latchVersion` right after this command's own first write: a restore is only for a latch nobody has moved since. */
  latchMark?: number;
}

/**
 * Routes the glasses' launcher commands and late follow-ups into a bound
 * session: it waits for `ready`, types through the launcher, and decides when
 * a command is really done. Every command is serialised through completion.
 */
export class LauncherRouter {
  readonly states: SessionStates;
  private readonly port: LauncherPort;
  private readonly timings: RouterTimings;
  private readonly clock: () => number;
  private readonly onStateChange: (key: SessionKey) => void;
  /** Bumped when a session ends or is detached: anything waiting on it is cancelled. */
  private readonly epochs = new Map<SessionKey, number>();
  private readonly running = new Map<SessionKey, Running>();
  /** Per session, the tail of the channel replies in line: they reach the channel server in the order they came. */
  private readonly channelQueue = new Map<SessionKey, Promise<void>>();
  private readonly channelDepth = new Map<SessionKey, number>();
  private readonly shown = new Map<SessionKey, string>();
  private watchTimer?: NodeJS.Timeout;
  private readonly bgSwitch: () => boolean;
  private readonly log?: (event: string, meta: Record<string, unknown>) => void;
  /** The last `bg_decision` logged for each session, so only a change says anything. */
  private readonly bgLogged = new Map<SessionKey, string>();
  /** Sessions that have been told to the log as having a main-thread hook without a permission mode. */
  private readonly noModeLogged = new Set<SessionKey>();

  constructor(options: {
    port: LauncherPort;
    states: SessionStates;
    clock?: () => number;
    timings?: Partial<RouterTimings>;
    /** A bound session's follow-up state or binding changed: republish it. */
    onStateChange?: (key: SessionKey) => void;
    /** The phone's opt-in for background replies, read live; absent, off. */
    bgReplies?: () => boolean;
    /** Where `bg_decision` lines go: names, a raw status and numbers, never prompt text. */
    log?: (event: string, meta: Record<string, unknown>) => void;
  }) {
    this.log = options.log;
    this.port = options.port;
    this.states = options.states;
    this.clock = options.clock ?? Date.now;
    this.timings = {
      readyWaitMs: options.timings?.readyWaitMs ?? READY_WAIT_MS,
      compactLimitMs: options.timings?.compactLimitMs ?? COMPACT_LIMIT_MS,
      pollMs: options.timings?.pollMs ?? READY_POLL_MS,
      cancelSettleMs: options.timings?.cancelSettleMs ?? CANCEL_SETTLE_MS,
      bgAcceptMs: options.timings?.bgAcceptMs ?? BG_ACCEPT_MS,
    };
    this.bgSwitch = options.bgReplies ?? (() => false);
    this.onStateChange = options.onStateChange ?? (() => undefined);
    this.port.onWriteCheck?.((key, cmdId, phase) => this.writeCheck(key, cmdId, phase));
    this.port.onCommandWritten((key, cmdId, at) => {
      const running = this.running.get(key);
      // A background reply's own paste is not the main thread's work; its Enter is.
      this.states.latch(key, at, running?.cmdId === cmdId && running.bg === true && running.enterGranted !== true);
      if (running?.cmdId === cmdId) {
        running.written = true;
        running.writtenAt ??= at;
        running.latchMark ??= this.states.latchVersion(key);
        this.states.compactWritten(key);
        running.settled?.();
      }
    });
    this.port.onLateResult((cmdId) => {
      for (const running of this.running.values()) {
        if (running.cmdId === cmdId) {
          running.settled?.();
        }
      }
    });
    this.port.onChange((key) => {
      // Past the launcher's ok for a compact only agentd is waiting, so a
      // binding that went away must end that wait here. Before it the hub has
      // already settled the pending command (it settles before it emits), and
      // that result wins the race.
      const running = this.running.get(key);
      const problem = running && this.interrupted(key, running.gen, this.epoch(key));
      if (running && problem) {
        running.abort(problem);
      }
      // R161: a binding that starts uncertain (its launcher said so, and this
      // agentd never saw the write) clears only on an idle newer than now.
      if (this.port.binding(key)?.uncertain && this.states.latchAt(key) === undefined) {
        this.states.latch(key, this.clock());
      }
      this.look(key, true);
    });
  }

  /**
   * Looks at every bound session now and then, so the phone hears when one
   * goes idle (nothing else says so), and so an uncertainty clears once Claude
   * has been seen idle again even when no command is waiting.
   */
  start(): void {
    this.watchTimer ??= setInterval(() => {
      for (const key of this.port.boundKeys()) {
        this.look(key, false);
      }
    }, WATCH_MS);
    this.watchTimer.unref();
  }

  stop(): void {
    if (this.watchTimer) {
      clearInterval(this.watchTimer);
      this.watchTimer = undefined;
    }
    for (const running of this.running.values()) {
      running.abort("cancelled");
    }
  }

  isBound(key: SessionKey): boolean {
    return this.port.binding(key) !== undefined;
  }

  state(key: SessionKey): LaunchState {
    return this.states.state(key);
  }

  followupState(key: SessionKey): FollowupState {
    const state = this.states.state(key);
    if (state === "held") {
      return "waiting";
    }
    if (this.port.laptopDraft(key) || this.screenAsks(key)) {
      return "unavailable";
    }
    return state === "ready" || this.screenReady(key) || this.bgAssess(key) === "ready" ? "ready" : "unavailable";
  }

  /**
   * The launcher's fresh report says a dialog, a question, the plan-mode footer or text of the wearer's is on
   * screen (auto-approving modes): nothing is typed, whatever Claude's file says, and the wearer is told why.
   */
  private screenAsks(key: SessionKey): boolean {
    const verdict = this.states.screenVerdict(key);
    return verdict === "dialog" || verdict === "plan" || verdict === "text";
  }

  /**
   * For the log only: whether a text reply may be typed now, by which route or for which reason not, and the
   * permission mode. A name from a fixed list each; never a decision.
   */
  readiness(key: SessionKey): { ready: boolean; why: string; mode: string } {
    const mode = this.states.modeName(key);
    if (!this.port.binding(key)) {
      return { ready: false, why: "not_bound", mode };
    }
    const state = this.states.state(key);
    if (state === "held") {
      return { ready: true, why: "stop_held", mode };
    }
    if (this.port.laptopDraft(key)) {
      return { ready: false, why: "draft", mode };
    }
    const verdict = this.states.screenVerdict(key);
    if (verdict === "dialog" || verdict === "plan" || verdict === "text") {
      return { ready: false, why: `screen_${verdict}`, mode };
    }
    if (state === "ready") {
      return { ready: true, why: "file_idle", mode };
    }
    if (this.screenReady(key)) {
      return { ready: true, why: "screen_empty", mode };
    }
    if (this.bgAssess(key) === "ready") {
      return { ready: true, why: "background_evidence", mode };
    }
    return { ready: false, why: this.followupWhy(key) ?? "busy", mode };
  }

  /**
   * A text reply may be typed on the launcher's own word that the box is empty (auto-approving modes only,
   * Claude's file may say anything): see `SessionStates.screenVerdict`. A laptop draft still refuses.
   */
  private screenReady(key: SessionKey, ownsClaim = false): boolean {
    // Typing while Claude's file is not idle is the background reply: only the phone's switch allows it.
    return this.bgOn() && this.states.screenVerdict(key, ownsClaim) === "ready" && !this.port.laptopDraft(key);
  }

  /** The phone's "Replies while background work runs" switch, read live; a throwing or absent switch is off. */
  private bgOn(): boolean {
    try {
      return this.bgSwitch() === true;
    } catch {
      return false;
    }
  }

  /**
   * The background-reply decision for a session whose file says `busy`:
   * "ready" only when all of `SessionStates.bgPicture`, no laptop draft and
   * the phone's switch hold; "mode_not_allowed" or "bg_off" when everything else
   * would allow it and that one item is what is missing (the mode first);
   * "no" otherwise. Never says "ready" for a session whose file is not busy.
   */
  private bgAssess(key: SessionKey, ownsClaim = false): "ready" | "bg_off" | "mode_not_allowed" | "no" {
    const picture = this.states.bgPicture(key, ownsClaim);
    if (!picture.eligible || this.port.laptopDraft(key)) {
      return "no";
    }
    if (!picture.modeOk) {
      return "mode_not_allowed";
    }
    return this.bgOn() ? "ready" : "bg_off";
  }

  /**
   * Why `followupState` is "unavailable", for the phone to say, never for
   * deciding anything: "draft" (text at the laptop prompt), "mode_not_allowed"
   * or "bg_off" (a background reply would be allowed but for the permission
   * mode, or but for the phone's switch), "background" (Claude's file is busy
   * while `subagentsRunning` subagents run, so the main prompt may well be
   * free) or "busy" (everything else). In an auto-approving mode the
   * launcher's fresh screen report decides first: "draft" (text in the box),
   * "dialog" (a dialog or question on screen), "mode_not_allowed" (the plan
   * footer), "unreadable" (the screen could not be read while Claude's file
   * is not idle); "busy" is then said only when there is no fresh report.
   * Undefined when the follow-up is available or waiting, or the session is
   * not bound.
   */
  followupWhy(
    key: SessionKey,
    subagentsRunning = 0,
  ): "busy" | "draft" | "dialog" | "unreadable" | "background" | "bg_off" | "mode_not_allowed" | undefined {
    if (!this.port.binding(key)) {
      return undefined;
    }
    const state = this.states.state(key);
    if (state === "held") {
      return undefined;
    }
    if (this.port.laptopDraft(key)) {
      return "draft";
    }
    // In an auto-approving mode the launcher's own screen report says why the box cannot take a reply.
    const verdict = this.states.screenVerdict(key);
    if (verdict === "dialog") {
      return "dialog";
    }
    if (verdict === "plan") {
      return "mode_not_allowed";
    }
    if (verdict === "text") {
      return "draft";
    }
    if (state === "ready") {
      return undefined;
    }
    switch (verdict) {
      case "ready":
        // The box is empty, but Claude is not idle: typing now is the background reply, which the switch allows.
        return this.bgOn() ? undefined : "bg_off";
      case "unreadable":
        return "unreadable";
      default:
        break;
    }
    const bg = this.bgAssess(key);
    if (bg === "ready") {
      return undefined;
    }
    if (bg === "bg_off" || bg === "mode_not_allowed") {
      return bg;
    }
    return subagentsRunning > 0 && this.states.fileBusy(key) ? "background" : "busy";
  }

  /** The phone's switch or its link changed: a background reply whose evidence is gone is cancelled now. */
  bgRepliesChanged(): void {
    for (const key of this.running.keys()) {
      this.revokeBg(key);
    }
    for (const key of this.port.boundKeys()) {
      this.look(key, false);
    }
  }

  /** A Stop hook just carried a follow-up: Claude carries on, so the session is busy before the hook returns. */
  onStopDelivered(key: SessionKey): void {
    this.states.latch(key, this.clock());
    this.states.markStopDelivered(key);
    this.look(key, true);
  }

  onHook(key: SessionKey, event: string, payload: Record<string, unknown>): void {
    this.logNoMode(key, event, payload);
    this.states.onHook(key, event, payload);
    // A hook may take a background reply's evidence away.
    this.revokeBg(key);
    if (event === "UserPromptSubmit" && this.port.binding(key)) {
      const running = this.running.get(key);
      if (running?.bg && running.enterGranted) {
        running.accept?.(typeof payload.prompt === "string" ? payload.prompt : undefined);
      }
      // R163: a laptop turn started; a reply queued before it is not for it.
      this.cancelUnwritten(key);
      this.port.promptSubmitted(key, this.clock());
    }
    if (this.port.binding(key)) {
      // A Stop or the like changes what the phone may show; the file never would.
      this.look(key, false);
    }
  }

  /**
   * R163: a Stop hold opened, or an approval or a question is now pending.
   * A dispatched command not yet typed is cancelled; one already typed is
   * left alone, since a `/model` mid-dialog must not get another Esc.
   */
  onBlocked(key: SessionKey): void {
    if (this.port.binding(key)) {
      // A background reply that loses its evidence fails busy, as every revocation does.
      this.revokeBg(key);
      this.cancelUnwritten(key);
      const typing = this.running.get(key);
      if (typing && !typing.bg) typing.blocked = true;
      this.look(key, true);
    }
  }

  /** A Stop hold ended other than by a delivery: what the phone shows may change. */
  onHoldReleased(key: SessionKey): void {
    if (this.port.binding(key)) {
      this.look(key, true);
    }
  }

  /**
   * The background reply in flight, before its Enter is allowed, loses its
   * evidence: it is aborted busy at once (before the paste nothing was typed;
   * after it the launcher clears the input line), and never retyped.
   */
  private revokeBg(key: SessionKey): void {
    const running = this.running.get(key);
    if (running?.bg && !running.enterGranted && !running.dead && !this.evidenceHolds(key, running)) {
      running.abort("busy");
    }
  }

  /** The evidence a background reply was allowed on, again: the screen route's own, or the hook route's. */
  private evidenceHolds(key: SessionKey, running: Running): boolean {
    return running.screen ? this.screenReady(key, true) : this.bgAssess(key, true) === "ready";
  }

  /**
   * The write boundary, asked by the launcher right before its paste and right
   * before its Enter: all the evidence again, on this very answer. Allowing
   * the Enter is what uses the Stop up, so a later one cannot reuse it.
   */
  private writeCheck(key: SessionKey, cmdId: string, phase: WriteCheckPhase): boolean {
    const running = this.running.get(key);
    // Between the paste and the Enter the phone may have been forgotten: its reply is not entered.
    if (running && running.cmdId === cmdId && running.allowed && !running.allowed()) {
      return false;
    }
    if (running && !running.bg && running.cmdId === cmdId && !running.dead && phase === "enter") {
      // An ordinary reply (an idle prompt) is asked about only at its Enter: nothing agentd knows of may be pending.
      return !running.blocked && !this.interrupted(key, running.gen, this.epoch(key)) && !this.screenAsks(key) && !this.port.laptopDraft(key);
    }
    if (!running?.bg || running.cmdId !== cmdId || running.dead || running.enterGranted) {
      return false;
    }
    if (this.interrupted(key, running.gen, this.epoch(key)) || (phase === "paste") === running.written) {
      return false;
    }
    if (!this.evidenceHolds(key, running)) {
      return false;
    }
    if (phase === "enter") {
      running.enterGranted = true;
      this.states.clearStop(key);
      if (running.screen && running.text !== undefined) {
        // From the grant on, not from the launcher's ok: a Stop in between must not open a hold the reply waits behind.
        this.states.markQueued(key, running.text);
      }
    }
    return true;
  }

  private cancelUnwritten(key: SessionKey): void {
    const running = this.running.get(key);
    if (running && !running.written) {
      running.abort("cancelled");
    }
  }

  /** The session ended or was detached: whatever waits or runs on it is cancelled. */
  endSession(key: SessionKey): void {
    this.epochs.set(key, this.epoch(key) + 1);
    this.running.get(key)?.abort("cancelled");
    this.port.cancel(key, "cancelled");
    this.states.forget(key);
    this.shown.delete(key);
    this.bgLogged.delete(key);
    this.noModeLogged.delete(key);
  }

  /** `compact` or `model`, from the glasses' launcher_command. */
  async command(key: SessionKey, cmd: LauncherCommand, stillAllowed: () => boolean = () => true): Promise<RouteOutcome> {
    const start = this.port.binding(key);
    if (!start) {
      return fail("not_launcher");
    }
    const epoch = this.epoch(key);
    const ready = await this.waitForReady(key, start.gen, epoch, false, false);
    if (ready !== "ready") {
      return fail(ready);
    }
    if (!stillAllowed()) {
      this.states.release(key);
      return fail("phone_gone");
    }
    return this.run(key, start.gen, epoch, cmd, false, false, stillAllowed);
  }

  /**
   * A follow-up for a bound session: a held Stop takes it as before
   * (`deliverHeld`); a session that is idle past the wait limit gets it typed.
   */
  async followup(
    key: SessionKey,
    text: string,
    deliverHeld: () => RouteOutcome,
    /** False once the phone that sent the reply is no longer trusted: a reply still in line is dropped unsent. */
    stillAllowed: () => boolean = () => true,
  ): Promise<RouteOutcome> {
    const start = this.port.binding(key);
    if (!start) {
      return fail("not_launcher");
    }
    const epoch = this.epoch(key);
    // Every reply of a session goes through one line, whichever route each takes: the channel can connect,
    // go away and come back while an earlier reply waits, and a reply must not overtake it. The route is
    // judged at the reply's own turn. Whether the session's launcher started a channel at all is fixed when
    // `rk claude` starts (it reads the phone's setting only then), so a setting changed later is for the
    // next session. Counts and classes only, never the text.
    const channel = this.port.channelState?.(key) ?? "none";
    if (channel === "ready") {
      this.log?.("reply_route", { session: key, route: "channel" });
    }
    // The wait limit runs from the reply's arrival, not from its turn in line.
    const deadline = this.clock() + this.timings.readyWaitMs;
    // The whole job, a Screen fallback included, holds its place in line: a later reply cannot overtake it.
    return this.enqueueChannel(key, async () => {
      // A reply whose wait ran out in line is refused unsent, on either route.
      if (this.clock() >= deadline) {
        return fail("busy");
      }
      if (!stillAllowed()) {
        return fail("phone_gone");
      }
      const turn = this.port.channelState?.(key) ?? "none";
      const outcome =
        turn === "ready"
          ? await this.followupChannel(key, start.gen, epoch, text, deliverHeld, deadline, stillAllowed)
          : undefined;
      if (outcome !== undefined) {
        return outcome;
      }
      // Nothing was sent. A wait that ran out while the channel was tried is over: refused, not given a new one.
      if (this.clock() >= deadline) {
        return fail("busy");
      }
      // No channel at this reply's turn, or it went away before anything was sent: this one reply takes Screen.
      if (channel !== "none" || turn !== "none") {
        this.log?.("reply_route_fallback", { session: key });
      }
      return this.followupScreen(key, start.gen, epoch, text, deliverHeld, deadline, stillAllowed);
    });
  }

  private async followupScreen(
    key: SessionKey,
    gen: number,
    epoch: number,
    text: string,
    deliverHeld: () => RouteOutcome,
    deadline?: number,
    stillAllowed: () => boolean = () => true,
  ): Promise<RouteOutcome> {
    if (looksLikeCommand(text)) {
      // Typed at the prompt it would run as a slash command or a shell line; a reply is never one.
      this.log?.("reply_refused", { session: key, reason: "command_like" });
      return fail("command_like");
    }
    this.log?.("reply_route", { session: key, route: "screen" });
    // Only a text Claude can echo whole may take the background route.
    const ready = await this.waitForReady(key, gen, epoch, true, bgReplyText(text) !== undefined, deadline);
    if (ready === "held") {
      // The Stop hold may have opened while the reply waited: its phone must still be trusted to answer it.
      return stillAllowed() ? deliverHeld() : fail("phone_gone");
    }
    if (ready !== "ready" && ready !== "ready_bg" && ready !== "ready_screen") {
      return fail(ready);
    }
    if (!stillAllowed()) {
      // Ready was claimed for this reply: give it back unsent.
      this.states.release(key);
      return fail("phone_gone");
    }
    return this.run(key, gen, epoch, { command: "text", text }, ready !== "ready", ready === "ready_screen", stillAllowed);
  }

  /**
   * Runs one channel reply after the ones before it on the same session have finished (delivered, failed or
   * cancelled), so they reach the channel server in the order the phone sent them. A failure never blocks
   * the replies behind it.
   */
  private enqueueChannel(key: SessionKey, job: () => Promise<RouteOutcome>): Promise<RouteOutcome> {
    const depth = this.channelDepth.get(key) ?? 0;
    if (depth >= CHANNEL_QUEUE_MAX) {
      return Promise.resolve(fail("busy"));
    }
    this.channelDepth.set(key, depth + 1);
    // With nobody ahead the job starts at once, as an unqueued reply did: a command in the same turn cannot
    // overtake it.
    const previous = this.channelQueue.get(key);
    const mine = previous === undefined ? job() : previous.then(job);
    const tail = mine.then(
      () => undefined,
      () => undefined,
    );
    this.channelQueue.set(key, tail);
    void tail.then(() => {
      const left = (this.channelDepth.get(key) ?? 1) - 1;
      if (left > 0) {
        this.channelDepth.set(key, left);
      } else {
        this.channelDepth.delete(key);
      }
      if (this.channelQueue.get(key) === tail) {
        this.channelQueue.delete(key);
      }
    });
    return mine;
  }

  /**
   * The channel route: a reply goes to the channel server without waiting for the session to be idle, like
   * text typed into Claude's prompt box mid-task (Claude Code queues it). It still waits, up to the
   * reply's deadline, while a dialog is open or announced or a command is in flight, and takes a held Stop
   * as before. Nothing is typed, so the launcher's own screen reading (a draft in the box) does not apply.
   * Undefined when the channel was gone at the moment of sending: nothing was sent, and the caller routes
   * the reply through Screen.
   */
  private async followupChannel(
    key: SessionKey,
    gen: number,
    epoch: number,
    text: string,
    deliverHeld: () => RouteOutcome,
    deadline: number,
    stillAllowed: () => boolean = () => true,
  ): Promise<RouteOutcome | undefined> {
    const ready = await this.waitForChannel(key, gen, epoch, deadline);
    if (ready === "held") {
      if (!stillAllowed()) {
        return fail("phone_gone");
      }
      const outcome = deliverHeld();
      if (outcome.ok) {
        // The Stop hook's response is not Claude's yet: the replies behind this one wait for it.
        this.states.markStopDelivered(key);
      }
      return outcome;
    }
    if (ready !== "ready") {
      return fail(ready);
    }
    try {
      if (epoch !== this.epoch(key)) {
        return fail("cancelled");
      }
      // The wait for a dialog to clear can be long: the phone may have been forgotten in it.
      if (!stillAllowed()) {
        return fail("phone_gone");
      }
      const result = await (this.port.channelSend as NonNullable<LauncherPort["channelSend"]>)(key, randomUUID(), text);
      if (result.ok) {
        // Claude takes it as a turn: the session is busy until it is seen idle again, as after a typed reply.
        this.states.latch(key, this.clock());
        return OK;
      }
      const error: SendError = result.error ?? "not_sent";
      if (error === "channel_unavailable") {
        return undefined;
      }
      // A timeout, or the channel lost mid-send: whether it went in is not known, so the msgId is spent.
      return error === "timeout" || error === "exited" ? { ok: false, error, consumed: true } : fail(error);
    } finally {
      this.states.release(key);
      this.look(key, true);
    }
  }

  /** The channel route's wait: "ready" with the session claimed for the push, "held", or the error to reject with. */
  private async waitForChannel(key: SessionKey, gen: number, epoch: number, deadline: number): Promise<string> {
    for (;;) {
      const problem = this.interrupted(key, gen, epoch);
      if (problem) {
        return problem;
      }
      // A reply whose wait ran out in line behind others is refused before it can claim or send anything.
      if (this.clock() >= deadline) {
        return "busy";
      }
      const gate = this.states.channelGate(key);
      if (gate === "held" && !this.states.claimed(key)) {
        return "held";
      }
      if (this.port.binding(key)?.uncertain) {
        return "uncertain";
      }
      if (gate === undefined && this.states.claim(key)) {
        return "ready";
      }
      await new Promise((resolve) => setTimeout(resolve, this.timings.pollMs));
    }
  }

  /**
   * Waits up to the readiness window. Resolves "ready" with the session
   * claimed ("ready_bg" when that is the background-reply exception, which only
   * a `background` caller, a text, ever takes), "held" (only when `takeHeld`),
   * or the error to reject with.
   */
  private async waitForReady(
    key: SessionKey,
    gen: number,
    epoch: number,
    takeHeld: boolean,
    background: boolean,
    until?: number,
  ): Promise<string> {
    const deadline = until ?? this.clock() + this.timings.readyWaitMs;
    for (;;) {
      const problem = this.interrupted(key, gen, epoch);
      if (problem) {
        return problem;
      }
      const state = this.states.state(key);
      // A command still in flight finishes first; a delivery beside it would race it.
      if (state === "held" && takeHeld && !this.states.claimed(key)) {
        return "held";
      }
      if (this.port.binding(key)?.uncertain) {
        return "uncertain";
      }
      // The launcher would hold it behind the draft anyway (Review Focus 1);
      // waiting here keeps what agentd dispatches in line with what it shows.
      const draft = this.port.laptopDraft(key);
      // Only a text reply is held back by the screen's word; compact and model keep today's idle rule.
      const asks = background && this.screenAsks(key);
      const notFileReady = background && state !== "ready" && state !== "held";
      // The launcher's own screen first (auto-approving modes), then the subagent evidence.
      const viaScreen = notFileReady && this.screenReady(key);
      const viaBg = notFileReady && !viaScreen && this.bgAssess(key) === "ready";
      if ((state === "ready" || viaScreen || viaBg) && !draft && !asks && this.states.claim(key)) {
        return viaScreen ? "ready_screen" : viaBg ? "ready_bg" : "ready";
      }
      if (this.clock() >= deadline) {
        return state === "ready" && draft ? "laptop_draft" : "busy";
      }
      await new Promise((resolve) => setTimeout(resolve, this.timings.pollMs));
    }
  }

  /** Runs a claimed command to its end; the claim is released whatever happens. */
  private async run(
    key: SessionKey,
    gen: number,
    epoch: number,
    cmd: LauncherCommand,
    bg: boolean,
    screen = false,
    stillAllowed?: () => boolean,
  ): Promise<RouteOutcome> {
    const cmdId = randomUUID();
    let timer: NodeJS.Timeout | undefined;
    let compactDone: Promise<string> | undefined;
    const running: Running = {
      cmdId,
      written: false,
      gen,
      abort: () => undefined,
      ...(stillAllowed ? { allowed: stillAllowed } : {}),
      ...(bg ? { bg: true } : {}),
      ...(bg && screen ? { screen: true } : {}),
      ...(bg && screen && cmd.command === "text" ? { text: cmd.text } : {}),
    };
    // A background reply is spent only when its Enter was allowed: before that
    // the launcher clears the paste away, and the same msgId may be sent again.
    const spent = (): boolean => (bg ? running.enterGranted === true : running.written);
    // Typed, then failed: the msgId is spent, so a resend is a duplicate, never a retype.
    // For a text reply only the launcher's `not_sent`, `laptop_draft` and `taken_over` positively say the
    // Enter was never pressed (it cleared its paste away, or made none): nothing was submitted, so the same
    // msgId may be sent again and the latch goes back to before the paste. A compact or a model change that
    // was taken over had been typed, and stays spent.
    // A `cancelled` is NOT such a word, nor is a timeout or the loss of the link: a cancel can arrive
    // before the paste, between it and the Enter, or after the Enter, and agentd cannot tell which. So a
    // text reply cancelled after its paste began is presumed sent and its msgId consumed. The trade-off
    // is deliberate: a cancel can cost the wearer a re-spoken reply, and never a duplicate.
    const unsent = (error: string): boolean =>
      cmd.command === "text" &&
      (error === "not_sent" || error === "laptop_draft" || error === "taken_over" || error === "screen_unreadable");
    const before = this.states.snapshotLatch(key);
    // Puts the latch back for a paste that was never entered, if nobody has moved it since that write.
    const putBack = (): void => {
      if (running.latchMark !== undefined) {
        this.states.restoreLatch(key, before, running.latchMark);
      }
    };
    const failed = (error: string): RouteOutcome =>
      spent() && !unsent(error) ? { ok: false, error, consumed: true } : fail(error);
    const promptSeen = bg && !screen && cmd.command === "text"
      ? new Promise<string>((resolve) => {
          const want = squash(cmd.text);
          // The prompt of a background task's report is another turn's; ours may follow it.
          running.accept = (prompt) => {
            if (prompt === undefined || squash(prompt) === want) {
              resolve("accepted");
            }
          };
        })
      : undefined;
    const interrupt = new Promise<string>((resolve) => {
      running.abort = (error) => {
        running.dead = true;
        resolve(error);
      };
      this.running.set(key, running);
      const limit = cmd.command === "compact"
        ? this.timings.compactLimitMs
        : this.timings.readyWaitMs + RESULT_SLACK_MS;
      timer = setTimeout(() => resolve("timeout"), limit);
    });
    try {
      if (epoch !== this.epoch(key)) {
        return fail("cancelled");
      }
      if (cmd.command === "compact") {
        compactDone = new Promise<string>((resolve) => this.states.armCompact(key, gen, () => resolve("done")));
      }
      const notBefore = this.states.notBefore(key);
      const sent = this.port.send(key, {
        cmdId,
        ...cmd,
        ...(notBefore !== undefined ? { notBefore } : {}),
        ...(bg ? { bgReply: true as const } : {}),
        ...(bg && screen ? { queued: true as const } : {}),
      });
      const result: CommandResult | string = await Promise.race([sent, interrupt]);
      if (typeof result === "string") {
        // The launcher has not answered in time, or the session went away:
        // cancel whatever it is still doing, and say so.
        this.port.cancelCommand(cmdId);
        await this.settleCancel(key, running);
        this.noteFailure(key, gen, cmd, result);
        // R165: it was typed before the cancel reached the launcher. The msgId
        // is spent, so a resend is a duplicate and never typed twice. A text reply whose paste had
        // begun is treated the same, Enter pressed or not (see `unsent`); the one exception is a
        // background reply whose Enter agentd never allowed: the launcher presses it only after
        // agentd's yes, so agentd knows it was not pressed.
        if (bg && !spent()) {
          if (running.written) {
            putBack();
            return fail("not_sent");
          }
          return fail(result);
        }
        return running.written ? { ok: false, error: "typed_after_cancel", consumed: true } : failed(result);
      }
      if (!result.ok) {
        const error: SendError = result.error ?? "not_ready";
        this.noteFailure(key, gen, cmd, error);
        if (unsent(error)) {
          putBack();
        }
        return failed(error);
      }
      if (cmd.command === "model") {
        // `/model` may never flip Claude's status, and "Set model to" was seen.
        this.states.clearLatch(key, running.writtenAt ?? this.clock());
        return OK;
      }
      if (cmd.command === "text") {
        if (promptSeen) {
          // The launcher pressed Enter; it counts only once Claude takes the prompt, and is never retyped.
          const acceptTimer = new Promise<string>((resolve) => {
            const handle = setTimeout(() => resolve("timeout"), this.timings.bgAcceptMs);
            void promptSeen.then(() => clearTimeout(handle));
            void interrupt.then(() => clearTimeout(handle));
          });
          const end = await Promise.race([promptSeen, acceptTimer, interrupt]);
          if (end !== "accepted") {
            return failed(end);
          }
        }
        if (screen) {
          // Typed behind whatever Claude is doing (marked at the Enter's grant): it stays queued.
          running.queuedOk = true;
        }
        return OK;
      }
      const end = await Promise.race([compactDone as Promise<string>, interrupt]);
      if (end !== "done") {
        // R148: past its ok the launcher still owns input for this compact,
        // until compact_done; it has to hear that agentd gave up.
        this.port.cancelCommand(cmdId);
        return failed(end);
      }
      this.port.compactDone(key, cmdId);
      this.states.clearLatch(key, running.writtenAt ?? this.clock());
      return OK;
    } finally {
      clearTimeout(timer);
      if (this.running.get(key)?.cmdId === cmdId) {
        this.running.delete(key);
      }
      if (cmd.command === "compact") {
        this.states.disarmCompact(key);
      }
      if (screen && running.enterGranted && !running.queuedOk) {
        // Its Enter was allowed (that set the marker) and it then failed or was cancelled: agentd does not count
        // a reply as waiting behind a turn when it cannot say it went in. A reply that never got that far
        // leaves an earlier reply's marker alone.
        this.states.clearQueued(key);
      }
      this.states.release(key);
      this.look(key, true);
    }
  }

  /**
   * R165: a command cancelled before agentd heard of a write may still have
   * been typed, its `command_written` already on the way. The answer waits
   * until the launcher says either way, or the settle window passes.
   */
  private settleCancel(key: SessionKey, running: Running): Promise<void> {
    if (running.written || this.port.binding(key)?.gen !== running.gen) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => running.settled?.(), this.timings.cancelSettleMs);
      running.settled = () => {
        clearTimeout(timer);
        running.settled = undefined;
        resolve();
      };
    });
  }

  /**
   * R141: a model command that failed after its first write may have left
   * the `/model` dialog, or half of it, on screen. Until the wearer types at
   * the laptop or Claude is seen idle again, nothing more is typed.
   */
  private noteFailure(key: SessionKey, gen: number, cmd: LauncherCommand, error: string): void {
    if (cmd.command !== "model" || this.port.binding(key)?.gen !== gen) {
      return;
    }
    const written = this.running.get(key)?.written === true;
    if (error === "dialog_not_seen" || (written && ["cancelled", "taken_over", "timeout"].includes(error))) {
      this.port.setUncertain(key, true);
    }
  }

  private interrupted(key: SessionKey, gen: number, epoch: number): string | undefined {
    if (epoch !== this.epoch(key)) {
      return "cancelled";
    }
    // Gone outright is the launcher's exit, or its move to another session
    // (a /clear, a resume), which is a binding change like any other.
    const binding = this.port.binding(key);
    if (!binding) {
      return this.port.unboundReason(key) === "cancelled" ? "cancelled" : "exited";
    }
    return binding.gen === gen ? undefined : "cancelled";
  }

  private epoch(key: SessionKey): number {
    return this.epochs.get(key) ?? 0;
  }

  /**
   * Once per session, the first main-thread hook that arrives without a `permission_mode`: its event and
   * notification type, so the hooks that carry no mode are known from the log (the mode is sticky, so they
   * cost nothing, but a session that never sends one would stay refused). Names only.
   */
  private logNoMode(key: SessionKey, event: string, payload: Record<string, unknown>): void {
    const mode = payload.permission_mode;
    if (!this.log || this.noModeLogged.has(key) || (typeof mode === "string" && mode.length > 0 && mode.length <= 40)) {
      return;
    }
    if (payload.agent_id !== undefined && payload.agent_id !== null && payload.agent_id !== "") {
      return; // a subagent's hook says nothing about the main thread's mode
    }
    this.noModeLogged.add(key);
    const type = payload.notification_type;
    this.log("hook_no_mode", {
      session: key,
      event: /^[A-Za-z]{1,40}$/.test(event) ? event : "other",
      notificationType: typeof type === "string" && /^[a-z_]{1,40}$/.test(type) ? type : null,
    });
  }

  /**
   * One `bg_decision` line when the background-reply answer for a session
   * changes (not per poll): the first rule that fails, in the order switch, mode,
   * running subagent, file status, main-thread Stop (and what revoked it),
   * approval pending, in flight or uncertain, laptop draft; the raw file status,
   * the mode name, the running subagents and the Stop's age in seconds. Lengths
   * and names only. Diagnosis for a real session, never a decision.
   */
  private logBgDecision(key: SessionKey): void {
    if (!this.log) {
      return;
    }
    const diagnosis = this.states.bgDiagnosis(key);
    let on = false;
    try {
      on = this.bgSwitch() === true;
    } catch {
      on = false;
    }
    const rule = !on
      ? "switch_off"
      : diagnosis.rule !== "ok"
        ? diagnosis.rule
        : this.port.laptopDraft(key)
          ? "laptop_draft"
          : "ready";
    const signature = `${rule}|${diagnosis.status}`;
    if (this.bgLogged.get(key) === signature) {
      return;
    }
    this.bgLogged.set(key, signature);
    this.log("bg_decision", {
      session: key,
      answer: rule === "ready" ? "ready" : "refused",
      rule,
      fileStatus: diagnosis.status,
      mode: diagnosis.mode,
      runningSubagents: diagnosis.subagents,
      secondsSinceStop: diagnosis.stopAgeSec,
    });
  }

  /** Tells the phone when what it shows for a session would change; `always` for a binding change. */
  private look(key: SessionKey, always: boolean): void {
    if (!this.port.binding(key)) {
      if (this.shown.delete(key) || always) {
        this.onStateChange(key);
      }
      return;
    }
    this.revokeBg(key);
    this.logBgDecision(key);
    // What the phone shows is the follow-up state and, when unavailable, why.
    const seen = `${this.followupState(key)}/${this.bgAssess(key)}/${this.followupWhy(key) ?? "-"}`;
    if (always || this.shown.get(key) !== seen) {
      this.shown.set(key, seen);
      this.onStateChange(key);
    }
  }
}
