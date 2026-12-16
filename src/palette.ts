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
