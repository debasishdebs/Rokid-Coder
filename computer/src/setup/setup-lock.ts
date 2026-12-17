import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SetupError } from "./orchestrator";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * One setup at a time per home: a second run (the disk image's Setup opened while the installer's Terminal
 * waits at a prompt) must not mistake the first one's open journal for a crash and undo it. A lock whose
 * process is gone is stale and taken over. Returns the release function.
 */
export function acquireSetupLock(home: string): () => void {
  const file = path.join(os.tmpdir(), `rokid-setup-${createHash("sha1").update(path.resolve(home)).digest("hex").slice(0, 16)}.lock`);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(file, "wx", 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => rmSync(file, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const pid = Number.parseInt(readFileSync(file, "utf8").trim(), 10);
      if (Number.isInteger(pid) && pid !== process.pid && alive(pid)) {
        throw new SetupError(`Another Rokid Coder setup is already running (pid ${pid}). Finish or close it, then run this again.`);
      }
      rmSync(file, { force: true });
    }
  }
  throw new SetupError("Could not take the setup lock");
}
