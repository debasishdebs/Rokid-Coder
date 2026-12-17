import { existsSync, lstatSync, readdirSync, realpathSync, rmSync, rmdirSync } from "node:fs";
import path from "node:path";
import { WRAPPER_NAMES } from "../wrappers";
import { TOOLS, manifestPath, programDir, readManifest } from "./manifest";
import type { SetupContext } from "./orchestrator";
import { SetupError, readJournal, recover } from "./orchestrator";
import { createDriver, isUnder, removePlugin } from "./plugins";
import { profileFiles, writeBlock } from "./profile-path";
import { cliRunEnv, envFilePath } from "./resolve-cli";
import { stateLocations } from "./state";

function removeIfEmpty(dir: string): void {
  try {
    if (readdirSync(dir).length === 0) rmdirSync(dir);
  } catch {
    // not there, or not empty
  }
}

/**
 * The per-user removal [FR 15]: the service, the plugins (while their bundle
 * still exists), the program files and, on WSL, the bundles. State is kept,
 * unless `purge`, which needs a typed `purge` or `--yes`.
 */
/** Directories named for Rokid Coder, which a purge removes whole. */
const OWNED_DIR_NAMES = new Set([".nexus-agentd", ".rokid-coder"]);

/** What Rokid Coder creates inside a state directory it was pointed at; only these go from any other directory. */
const OWNED_ENTRIES = ["phone-pins.json", "phone-pins-provisional.json", "agentd.log", "agentd.log.old"];

/**
 * Why `dir` must not be deleted by a purge, or undefined when it may be: the home directory, anything
 * above it, a filesystem root, or a path so shallow it cannot be a state directory of ours.
 */
/** The path as the file system names it (symlinks resolved) and, on the platforms that ignore case, lower-cased. */
function canonical(target: string): string {
  const rest: string[] = [];
  let probe = path.resolve(target);
  // A path that does not exist yet is its deepest existing ancestor, resolved, plus the rest.
  for (;;) {
    try {
      probe = path.join(realpathSync.native(probe), ...rest);
      break;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) {
        probe = path.join(probe, ...rest);
        break;
      }
      rest.unshift(path.basename(probe));
      probe = parent;
    }
  }
  return process.platform === "darwin" || process.platform === "win32" ? probe.toLowerCase() : probe;
}

export function purgeRefusal(dir: string, home: string): string | undefined {
  const absolute = canonical(dir);
  const homeAbsolute = canonical(home);
  if (absolute === path.parse(absolute).root) return "is a filesystem root";
  if (absolute === homeAbsolute) return "is your home directory";
  const up = path.relative(absolute, homeAbsolute);
  if (up !== "" && !up.startsWith("..") && !path.isAbsolute(up)) return "contains your home directory";
  if (absolute.split(path.sep).filter(Boolean).length < 2) return "is too close to the filesystem root";
  return undefined;
}

export async function uninstall(ctx: SetupContext, options: { purge: boolean; yes: boolean }): Promise<number> {
  const locations = stateLocations(ctx.home, ctx.env);
  if (options.purge && !options.yes) {
    if (!ctx.io.interactive) {
      throw new SetupError("--purge deletes your pairings and settings: confirm with --yes, or run it in a terminal");
    }
    ctx.io.write(`This also deletes ${locations.nexusDir}, ${locations.stateDir} and the backups. Type purge to confirm: `);
    if ((await ctx.io.readLine())?.trim() !== "purge") {
      ctx.io.write("Nothing was removed.\n");
      return 1;
    }
  }
  // An install that did not finish has started things the manifest does not know of: undo it first, so that
  // what is removed below is all there is.
  const unfinished = readJournal(ctx.home);
  if (unfinished?.open) {
    ctx.io.write("An earlier setup did not finish. Undoing it first.\n");
    if (!(await recover(ctx, unfinished))) {
      throw new SetupError("The earlier setup could not be undone, so nothing was uninstalled");
    }
  }
  const manifest = readManifest(ctx.home);
  // 1
  if (manifest) {
    await ctx.platform.stopCurrent(manifest);
    await ctx.platform.removeAutostart(manifest);
  }
  // 2
  const roots = [manifest?.bundleDir, manifest?.previous?.bundleDir]
    .filter((dir): dir is string => Boolean(dir))
    .flatMap((dir) => [dir, path.dirname(dir)]);
  const pluginEnv = cliRunEnv(ctx.env, manifest?.clis ?? {});
  let pluginFailed = false;
  for (const tool of TOOLS) {
    const cli = manifest?.clis[tool];
    if (!cli) continue;
    try {
      await removePlugin(createDriver(tool, cli.path, { home: ctx.home, env: pluginEnv }), roots);
    } catch (error) {
      pluginFailed = true;
      ctx.io.write(`The ${tool} plugin could not be removed: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
  // The manifest is what names the CLIs and bundles a retry needs, so nothing
  // past this point may go while a registration still points into a bundle.
  if (pluginFailed) {
    ctx.io.write(
      "Nothing else was removed, so the plugins can still be found and taken out: fix the problem above, then run rokid-setup uninstall again.\n",
    );
    return 1;
  }
  // 3
  const bin = path.join(programDir(ctx.home), "bin");
  for (const name of WRAPPER_NAMES) rmSync(path.join(bin, name), { force: true });
  removeIfEmpty(bin);
  for (const file of profileFiles(manifest?.platform ?? ctx.platform.name, ctx.home, ctx.env.SHELL)) writeBlock(file, null);
  rmSync(envFilePath(ctx.home), { force: true });
  rmSync(manifestPath(ctx.home), { force: true });
  // 4: on macOS the system dir is the package's to remove (T7b's uninstall.sh --system)
  if (manifest?.platform === "wsl") {
    const share = path.join(ctx.home, ".local", "share", "rokid-coder");
    for (const dir of [manifest.bundleDir, manifest.previous?.bundleDir]) {
      if (dir && existsSync(dir) && isUnder(dir, share)) rmSync(dir, { recursive: true, force: true });
    }
    removeIfEmpty(share);
  }
  // 5
  if (options.purge) {
    const programBackups = path.join(programDir(ctx.home), "backups");
    for (const dir of [locations.nexusDir, locations.stateDir, programBackups]) {
      const why = purgeRefusal(dir, ctx.home);
      if (why !== undefined) {
        // A state directory set to something broad (a config or environment mistake) is never wiped.
        ctx.io.write(`Left ${dir} alone: it ${why}.\n`);
        continue;
      }
      if (dir === programBackups || OWNED_DIR_NAMES.has(path.basename(dir))) {
        rmSync(dir, { recursive: true, force: true });
        continue;
      }
      // A directory the config or the environment pointed at, not one named for Rokid Coder: only the files with
      // names of ours go (generic names such as tls or logs are never guessed at), and the directory stays.
      // Only a file or a link of that name: a folder called the same is the user's, whatever it holds.
      for (const name of OWNED_ENTRIES) {
        const entry = path.join(dir, name);
        try {
          const kind = lstatSync(entry);
          if (kind.isFile() || kind.isSymbolicLink()) rmSync(entry, { force: true });
        } catch {
          // not there
        }
      }
      removeIfEmpty(dir);
      if (existsSync(dir)) ctx.io.write(`Left ${dir}: it also holds files that are not Rokid Coder's, or that Rokid Coder cannot tell from yours.\n`);
    }
    rmSync(path.join(programDir(ctx.home), "setup-journal.json"), { force: true });
    removeIfEmpty(programDir(ctx.home));
    ctx.io.write("Rokid Coder and its state were removed.\n");
  } else {
    ctx.io.write(
      `Rokid Coder was removed. Your pairings and settings were kept in ${locations.nexusDir} and ${locations.stateDir}; ` +
        "delete them with: rokid-setup uninstall --purge\n",
    );
  }
  return 0;
}
