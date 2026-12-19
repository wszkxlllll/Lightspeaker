import type {
  BrowserClickCount,
  BrowserClickOptions,
  BrowserKeyModifier,
  BrowserMouseButton,
  BrowserTextMode,
} from "./types.js";

/** Small, side-effect-free normalizers shared by low-level browser actions. */
export function normalizeClickOptions(options: BrowserClickOptions = {}): { readonly button: BrowserMouseButton; readonly clickCount: BrowserClickCount } {
  const button = options.button ?? "left";
  const clickCount = options.clickCount ?? 1;
  if (button !== "left" && button !== "middle" && button !== "right") throw new Error(`unsupported mouse button: ${button}`);
  if (clickCount !== 1 && clickCount !== 2) throw new Error(`unsupported click count: ${clickCount}`);
  return { button, clickCount };
}

export function normalizeTextMode(mode: BrowserTextMode | undefined): BrowserTextMode {
  return mode ?? "replace";
}

export function normalizeModifiers(modifiers: readonly BrowserKeyModifier[] | undefined): readonly BrowserKeyModifier[] {
  if (modifiers === undefined) return [];
  const allowed = new Set<BrowserKeyModifier>(["CTRL", "ALT", "SHIFT", "META"]);
  const result: BrowserKeyModifier[] = [];
  for (const modifier of modifiers) {
    const upper = String(modifier).toUpperCase() as BrowserKeyModifier;
    if (!allowed.has(upper)) throw new Error(`unsupported browser key modifier: ${modifier}`);
    if (!result.includes(upper)) result.push(upper);
  }
  return result;
}

/**
 * Modifier combinations that stay inside the focused page control.  This is
 * deliberately a small, exported contract: Host/Review can use the same
 * allow-list instead of treating a modifier name as proof that a key chord is
 * harmless.  In particular, browser/OS shortcuts, clipboard shortcuts, and
 * submit/save chords are not admitted here.
 */
export const BROWSER_ALLOWED_KEY_CHORDS: readonly string[] = Object.freeze([
  "CTRL+A",
  "CTRL+F",
  "CTRL+Y",
  "CTRL+Z",
  "CTRL+SHIFT+Z",
  "CTRL+ARROWLEFT",
  "CTRL+ARROWRIGHT",
  "CTRL+ARROWUP",
  "CTRL+ARROWDOWN",
  "CTRL+BACKSPACE",
  "CTRL+DELETE",
  "CTRL+HOME",
  "CTRL+END",
  "CTRL+SHIFT+ARROWLEFT",
  "CTRL+SHIFT+ARROWRIGHT",
  "CTRL+SHIFT+ARROWUP",
  "CTRL+SHIFT+ARROWDOWN",
  "CTRL+SHIFT+HOME",
  "CTRL+SHIFT+END",
  "SHIFT+TAB",
  "SHIFT+ARROWLEFT",
  "SHIFT+ARROWRIGHT",
  "SHIFT+ARROWUP",
  "SHIFT+ARROWDOWN",
  "SHIFT+HOME",
  "SHIFT+END",
  "SHIFT+PAGEUP",
  "SHIFT+PAGEDOWN",
]);

const BROWSER_ALLOWED_KEY_CHORD_SET = new Set(BROWSER_ALLOWED_KEY_CHORDS);

function canonicalBrowserKeyToken(key: string): string {
  const normalized = key.trim().toUpperCase();
  if (normalized.startsWith("KEY") && normalized.length === 4) return normalized.slice(3);
  if (normalized.startsWith("DIGIT") && normalized.length === 6) return normalized.slice(5);
  return normalized;
}

/** Return whether a non-empty modifier chord is confined to page editing/navigation. */
export function isAllowedBrowserKeyChord(key: string, modifiers: readonly BrowserKeyModifier[]): boolean {
  const normalized = normalizeModifiers(modifiers);
  if (normalized.length === 0) return true;
  const order: readonly BrowserKeyModifier[] = ["CTRL", "SHIFT", "ALT", "META"];
  const ordered = [...new Set(normalized)].sort((left, right) => order.indexOf(left) - order.indexOf(right));
  return BROWSER_ALLOWED_KEY_CHORD_SET.has(`${ordered.join("+")}+${canonicalBrowserKeyToken(key)}`);
}

export function clampScrollDelta(value: number | undefined, limit = 20_000): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  return Math.max(-limit, Math.min(limit, Math.trunc(value)));
}
