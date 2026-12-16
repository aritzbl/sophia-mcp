/**
 * The Sophia cell palette (contract §1.5) and the mapping from Confluence colors.
 * Pure functions, no network.
 */

const HUES = ['gray', 'blue', 'teal', 'green', 'yellow', 'orange', 'red', 'purple'] as const;
const LEVELS = ['light', 'medium', 'strong'] as const;

/** Every name a `data-bg` may carry. */
export const PALETTE_NAMES: readonly string[] = [
  ...HUES.flatMap((hue) => LEVELS.map((level) => `${hue}-${level}`)),
  'white',
  'black',
];

/** The Atlassian table colors (and the Office ones Confluence also stores) that map exactly. */
const EXACT: Readonly<Record<string, string>> = {
  '#ffebe6': 'red-light', '#ffbdad': 'red-medium', '#ff8f73': 'red-strong', '#ff7452': 'red-strong', '#de350b': 'red-strong',
  '#fffae6': 'yellow-light', '#fff0b3': 'yellow-medium', '#ffe380': 'yellow-medium', '#ffc400': 'yellow-strong',
  '#e3fcef': 'green-light', '#abf5d1': 'green-medium', '#79f2c0': 'green-medium', '#57d9a3': 'green-strong', '#36b37e': 'green-strong',
  '#e6fcff': 'teal-light', '#b3f5ff': 'teal-medium', '#79e2f2': 'teal-medium', '#00b8d9': 'teal-strong',
  '#deebff': 'blue-light', '#b3d4ff': 'blue-medium', '#4c9aff': 'blue-strong', '#0065ff': 'blue-strong',
  '#eae6ff': 'purple-light', '#c0b6f2': 'purple-medium', '#998dd9': 'purple-strong', '#6554c0': 'purple-strong',
  '#f4f5f7': 'gray-light', '#dfe1e6': 'gray-light', '#b3bac5': 'gray-medium', '#97a0af': 'gray-strong', '#6b778c': 'gray-strong',
  '#000000': 'black',
};

/** The reference color of each name, for "nearest" matching of any other hex. */
const REFERENCE: Readonly<Record<string, string>> = {
  'gray-light': '#f4f5f7', 'gray-medium': '#b3bac5', 'gray-strong': '#6b778c',
  'blue-light': '#deebff', 'blue-medium': '#b3d4ff', 'blue-strong': '#0065ff',
  'teal-light': '#e6fcff', 'teal-medium': '#b3f5ff', 'teal-strong': '#00b8d9',
  'green-light': '#e3fcef', 'green-medium': '#abf5d1', 'green-strong': '#36b37e',
  'yellow-light': '#fffae6', 'yellow-medium': '#fff0b3', 'yellow-strong': '#ffc400',
  'orange-light': '#fce4d0', 'orange-medium': '#f8b484', 'orange-strong': '#d9550d',
  'red-light': '#ffebe6', 'red-medium': '#ffbdad', 'red-strong': '#de350b',
  'purple-light': '#eae6ff', 'purple-medium': '#c0b6f2', 'purple-strong': '#6554c0',
  black: '#000000',
};

/** Channel spread (max - min) up to which a color counts as gray. */
const NEUTRAL_SPREAD = 24;

export interface BackgroundResult {
  /** The palette name, or undefined when the cell gets no `data-bg` (no color, white, or not understood). */
  name?: string;
  /** The value was not in the exact table: the nearest palette color was used. */
  approximated?: boolean;
  /** The value could not be read as a color at all. */
  unrecognized?: boolean;
}

function rgbOf(hex: string): [number, number, number] {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}

/** `#rgb`, `#rrggbb`, `#rrggbbaa` or `rgb(…)` as `#rrggbb`; undefined when it is none of those or fully transparent. */
function normalizeHex(value: string): string | null | undefined {
  const hex = /^#([0-9a-f]{3,8})$/.exec(value);
  if (hex) {
    const digits = hex[1];
    if (digits.length === 3 || digits.length === 4) {
      const [r, g, b, a] = digits.split('');
      if (a === '0') return null;
      return `#${r}${r}${g}${g}${b}${b}`;
    }
    if (digits.length === 6) return `#${digits}`;
    if (digits.length === 8) return digits.slice(6) === '00' ? null : `#${digits.slice(0, 6)}`;
    return undefined;
  }
  const rgb = /^rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})(?:[\s,/]+([\d.]+%?))?\s*\)$/.exec(value);
  if (rgb) {
    if (rgb[4] !== undefined && Number.parseFloat(rgb[4]) === 0) return null;
    const parts = [rgb[1], rgb[2], rgb[3]].map((part) => Math.min(255, Number(part)));
    return `#${parts.map((part) => part.toString(16).padStart(2, '0')).join('')}`;
  }
  return undefined;
}

/**
 * Confluence cell background → palette name (§1.5): the known Atlassian hexes map exactly; `#ffffff`,
 * `transparent` and white mean "no color"; `#000000` is black; `var(--ds-…, #hex)` uses its fallback;
 * any other hex goes to the nearest palette color and is flagged `approximated`.
 */
export function paletteOf(raw: unknown): BackgroundResult {
  if (typeof raw !== 'string') return {};
  let value = raw.trim().toLowerCase();
  if (!value || value === 'transparent' || value === 'white' || value === 'none' || value === 'initial') return {};
  const fallback = /^var\(.*,\s*(#[0-9a-f]{3,8}|rgba?\([^)]*\))\s*\)$/.exec(value);
  if (fallback) value = fallback[1];
  else if (value.startsWith('var(')) return { unrecognized: true };
  const hex = normalizeHex(value);
  if (hex === null) return {};
  if (hex === undefined) return { unrecognized: true };
  if (hex === '#ffffff') return {};
  const exact = EXACT[hex];
  if (exact) return { name: exact };
  const [r, g, b] = rgbOf(hex);
  if (r >= 0xfa && g >= 0xfa && b >= 0xfa) return {};
  // A near-neutral color (little difference between channels) only competes with the grays and black.
  const neutral = Math.max(r, g, b) - Math.min(r, g, b) <= NEUTRAL_SPREAD;
  let best = '';
  let bestDistance = Infinity;
  for (const [name, reference] of Object.entries(REFERENCE)) {
    if (neutral && !name.startsWith('gray-') && name !== 'black') continue;
    const [rr, rg, rb] = rgbOf(reference);
    const distance = (r - rr) ** 2 + (g - rg) ** 2 + (b - rb) ** 2;
    if (distance < bestDistance) {
      best = name;
      bestDistance = distance;
    }
  }
  return { name: best, approximated: true };
}

// ------------------------------------------------- text color and highlight ----

export interface InlineColorResult {
  /** The palette name for `data-color`, or undefined when the text keeps its default color. */
  name?: string;
  /** The value was not in the exact table: the nearest allowed name was used. */
  approximated?: boolean;
  /** The value could not be read as a color. */
  unrecognized?: boolean;
  /** A readable color that has no allowed name (white text, black highlight): the mark is dropped. */
  dropped?: boolean;
}

/** Text colors the contract allows (§1.2): `*-strong`, `*-medium`, `gray-*` and `black`. */
export const TEXT_COLOR_NAMES: readonly string[] = PALETTE_NAMES.filter(
  (name) => /-(strong|medium)$/.test(name) || name.startsWith('gray-') || name === 'black',
);
/** Highlight colors the contract allows (§1.2): `*-light` and `gray-medium`. */
export const HIGHLIGHT_NAMES: readonly string[] = PALETTE_NAMES.filter((name) => (/-light$/.test(name) && name !== 'gray-light') || name === 'gray-medium');

const NO_COLOR = new Set(['', 'transparent', 'initial', 'inherit', 'unset', 'currentcolor', 'none']);

/** The Atlassian editor text colors (legacy and current palettes) that map exactly. Dark shades are `-strong`, bright ones `-medium`. */
const TEXT_EXACT: Readonly<Record<string, string | null>> = {
  '#172b4d': null, '#091e42': null, '#253858': null, // the default text colors: no mark
  '#000000': 'black',
  '#0747a6': 'blue-strong', '#0065ff': 'blue-strong', '#0052cc': 'blue-strong', '#4c9aff': 'blue-medium', '#2684ff': 'blue-medium',
  '#008da6': 'teal-strong', '#00a3bf': 'teal-strong', '#00b8d9': 'teal-medium', '#79e2f2': 'teal-medium',
  '#006644': 'green-strong', '#00875a': 'green-strong', '#36b37e': 'green-medium', '#57d9a3': 'green-medium',
  '#ff991f': 'orange-strong', '#ff8b00': 'orange-strong', '#ffab00': 'orange-strong',
  '#ffc400': 'yellow-strong', '#ffe380': 'yellow-medium',
  '#bf2600': 'red-strong', '#de350b': 'red-strong', '#ff5630': 'red-strong', '#ff7452': 'red-medium', '#ff8f73': 'red-medium',
  '#403294': 'purple-strong', '#5243aa': 'purple-strong', '#6554c0': 'purple-strong', '#998dd9': 'purple-medium', '#8777d9': 'purple-medium',
  '#42526e': 'gray-strong', '#505f79': 'gray-strong', '#5e6c84': 'gray-strong', '#6b778c': 'gray-strong',
  '#7a869a': 'gray-medium', '#8993a4': 'gray-medium', '#97a0af': 'gray-medium', '#a5adba': 'gray-medium', '#b3bac5': 'gray-medium',
};

/** The Atlassian highlight colors (legacy and current palettes) that map exactly. Only `*-light` and `gray-medium` exist for highlights. */
const HIGHLIGHT_EXACT: Readonly<Record<string, string>> = {
  '#dcdfe4': 'gray-medium', '#f4f5f7': 'gray-medium', '#dfe1e6': 'gray-medium', '#b3bac5': 'gray-medium', '#c1c7d0': 'gray-medium',
  '#cce0ff': 'blue-light', '#deebff': 'blue-light', '#b3d4ff': 'blue-light', '#e9f2ff': 'blue-light',
  '#c6edfb': 'teal-light', '#e6fcff': 'teal-light', '#b3f5ff': 'teal-light', '#e7f9ff': 'teal-light',
  '#baf3db': 'green-light', '#d3f1a7': 'green-light', '#e3fcef': 'green-light', '#abf5d1': 'green-light', '#dcfff1': 'green-light',
  '#f8e6a0': 'yellow-light', '#fffae6': 'yellow-light', '#fff0b3': 'yellow-light', '#fff7d6': 'yellow-light',
  '#fedec8': 'orange-light', '#ffe2bd': 'orange-light', '#fff3e0': 'orange-light',
  '#ffd5d2': 'red-light', '#ffebe6': 'red-light', '#ffbdad': 'red-light', '#fdd0ec': 'red-light', '#ffd8f0': 'red-light',
  '#dcd8fd': 'purple-light', '#eae6ff': 'purple-light', '#c0b6f2': 'purple-light', '#f3f0ff': 'purple-light',
};

const HUE_WORDS: ReadonlyArray<[RegExp, string]> = [
  [/gr[ae]y|neutral|subtle/, 'gray'], [/blue/, 'blue'], [/teal/, 'teal'], [/lime|green/, 'green'], [/yellow/, 'yellow'],
  [/orange/, 'orange'], [/red|magenta/, 'red'], [/purple/, 'purple'],
];

/** A `var(--ds-…)` token with no hex fallback: the hue in its name, or undefined. */
function tokenHue(value: string): string | undefined {
  const token = /^var\(\s*(--[a-z0-9-]+)/.exec(value)?.[1];
  if (!token) return undefined;
  return HUE_WORDS.find(([pattern]) => pattern.test(token))?.[1];
}

/** The value a color is looked up with: its `var(…, #hex)` fallback, or the lowercase `#rrggbb`. */
function colorKey(raw: string): { hex?: string; token?: string; blank?: boolean; bad?: boolean } {
  const value = raw.trim().toLowerCase();
  if (NO_COLOR.has(value)) return { blank: true };
  const fallback = /^var\(.*,\s*(#[0-9a-f]{3,8}|rgba?\([^)]*\))\s*\)$/.exec(value);
  const hex = normalizeHex(fallback ? fallback[1] : value);
  if (hex === null) return { blank: true };
  if (hex) return { hex };
  const hue = tokenHue(value);
  return hue ? { token: hue } : { bad: true };
}

/** Nearest allowed name to a hex, among the names `allowed` accepts. */
function nearest(hex: string, allowed: (name: string) => boolean): string {
  const [r, g, b] = rgbOf(hex);
  const neutral = Math.max(r, g, b) - Math.min(r, g, b) <= NEUTRAL_SPREAD;
  let best = '';
  let bestDistance = Infinity;
  for (const [name, reference] of Object.entries(REFERENCE)) {
    if (!allowed(name)) continue;
    if (neutral && !name.startsWith('gray-') && name !== 'black') continue;
    const [rr, rg, rb] = rgbOf(reference);
    const distance = (r - rr) ** 2 + (g - rg) ** 2 + (b - rb) ** 2;
    if (distance < bestDistance) {
      best = name;
      bestDistance = distance;
    }
  }
  return best;
}

/** Atlassian `textColor` → a name for `<span data-color>` (§1.2, §4). The default text colors and "no color" give no name. */
export function textColorOf(raw: unknown): InlineColorResult {
  if (typeof raw !== 'string') return {};
  const key = colorKey(raw);
  if (key.blank) return {};
  if (key.bad) return { unrecognized: true };
  if (key.token) return { name: `${key.token}-strong`, approximated: true };
  const hex = key.hex as string;
  if (hex in TEXT_EXACT) return TEXT_EXACT[hex] ? { name: TEXT_EXACT[hex] as string } : {};
  const [r, g, b] = rgbOf(hex);
  if (r >= 0xfa && g >= 0xfa && b >= 0xfa) return { dropped: true };
  const name = nearest(hex, (candidate) => TEXT_COLOR_NAMES.includes(candidate));
  return { name, approximated: true };
}

/** Atlassian `backgroundColor` → a name for `<mark data-color>` (§1.2, §4). White and "no color" give no name. */
export function highlightOf(raw: unknown): InlineColorResult {
  if (typeof raw !== 'string') return {};
  const key = colorKey(raw);
  if (key.blank) return {};
  if (key.bad) return { unrecognized: true };
  if (key.token) return { name: key.token === 'gray' ? 'gray-medium' : `${key.token}-light`, approximated: true };
  const hex = key.hex as string;
  if (hex === '#ffffff') return {};
  if (hex in HIGHLIGHT_EXACT) return { name: HIGHLIGHT_EXACT[hex] };
  const [r, g, b] = rgbOf(hex);
  if (r >= 0xfa && g >= 0xfa && b >= 0xfa) return {};
  if (r + g + b < 120) return { dropped: true };
  const name = nearest(hex, (candidate) => HIGHLIGHT_NAMES.includes(candidate) || (candidate.startsWith('gray-') && candidate !== 'gray-strong' && candidate !== 'gray-light'));
  return { name: name.startsWith('gray-') ? 'gray-medium' : name, approximated: true };
}
