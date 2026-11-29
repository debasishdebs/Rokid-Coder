/**
 * The context window of a Claude model, for the usage shown on the phone and glasses. The transcript carries
 * only the plain model id (no `[1m]` suffix even on a 1M session), so the id is looked up here, and what the
 * session has actually used corrects the lookup when it is wrong.
 */

export const WINDOW_TIERS: readonly number[] = [200_000, 1_000_000];

const DEFAULT_WINDOW = 200_000;
const LONG_WINDOW = 1_000_000;

/**
 * Model-id prefix to window, longest prefix first. Add a model by adding a line; anything not listed (the
 * Claude 4 family and older included) is DEFAULT_WINDOW.
 */
const CATALOG: ReadonlyArray<readonly [prefix: string, window: number]> = [
  ["claude-sonnet-5", LONG_WINDOW],
  ["claude-opus-5", LONG_WINDOW],
  ["claude-fable-5", LONG_WINDOW],
  ["claude-haiku-4-5", DEFAULT_WINDOW],
];

/**
 * The window to show for `used` tokens on `model`: 1M for a `[1m]` id, else the catalog's, else 200k. Evidence
 * wins: a session that has used more than the window cannot have that window, so the next tier that holds it is
 * returned (and `used` itself beyond the last tier). Never less than `used`.
 */
export function contextWindowFor(model: string, used: number): number {
  const id = model.trim().toLowerCase();
  let window = DEFAULT_WINDOW;
  if (id.endsWith("[1m]")) {
    window = LONG_WINDOW;
  } else {
    for (const [prefix, size] of CATALOG) {
      if (id.startsWith(prefix)) {
        window = size;
        break;
      }
    }
  }
  if (used <= window) {
    return window;
  }
  return WINDOW_TIERS.find((tier) => tier >= used) ?? Math.ceil(used);
}
