import { closeSync, openSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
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
  // In the home directory itself, so two terminals with different TMPDIR values still meet at one file.
  const file = path.join(path.resolve(home), ".rokid-setup.lock");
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
      // A lock just created and not yet written to belongs to a setup that is starting: not stale.
      if (!Number.isInteger(pid) && Date.now() - statSync(file).mtimeMs < 5_000) {
        throw new SetupError("Another Rokid Coder setup is starting. Wait a moment, then run this again.");
      }
      // Only the lock we judged stale is removed: another setup may have taken it over since we read it.
      try {
        if (readFileSync(file, "utf8").trim() === String(pid) || !Number.isInteger(pid)) rmSync(file, { force: true });
      } catch {
        // gone already
      }
    }
  }
  throw new SetupError("Could not take the setup lock");
}
