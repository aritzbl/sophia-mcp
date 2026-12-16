/**
 * Emoji coming from Confluence: ADF emoji nodes and the `emoji-title-published`
 * page property. Pure functions, no network.
 */

/** Atlassian standard emoji ids that have no code point in `attrs.id` (`atlassian-check_mark`, ...). */
export const ATLASSIAN_EMOJI: Readonly<Record<string, string>> = {
  check_mark: '✅',
  cross_mark: '❌',
  warning: '⚠️',
  info: 'ℹ️',
  light_bulb_on: '💡',
  light_bulb_off: '💡',
  light_bulb: '💡',
  thumbsup: '👍',
  thumbsdown: '👎',
  star: '⭐',
  question: '❓',
  plus: '➕',
  minus: '➖',
  red_star: '⭐',
  yellow_star: '⭐',
  green_star: '⭐',
  blue_star: '⭐',
  flag_on: '🚩',
  flag_off: '🏳️',
  tick: '✅',
  cross: '❌',
  exclamation: '❗',
  heart: '❤️',
  smile: '😄',
  sad: '😢',
  laugh: '😆',
  wink: '😉',
  neutral: '😐',
  cheeky: '😛',
  clap: '👏',
  fire: '🔥',
  rocket: '🚀',
  tada: '🎉',
  pencil: '✏️',
  memo: '📝',
  calendar: '📅',
  lock: '🔒',
  key: '🔑',
  // Names the contract lists (§1.6) and the ids Confluence uses for its own set.
  question_mark: '❓',
  thumbs_up: '👍',
  thumbs_down: '👎',
  star_yellow: '⭐',
  star_red: '⭐',
  star_green: '⭐',
  star_blue: '⭐',
  star_orange: '⭐',
  star_purple: '⭐',
  warning_sign: '⚠️',
  information: 'ℹ️',
  information_source: 'ℹ️',
  heavy_check_mark: '✔️',
  white_check_mark: '✅',
  x: '❌',
  heavy_plus_sign: '➕',
  heavy_minus_sign: '➖',
  bulb: '💡',
  no_entry: '⛔',
  stop: '🛑',
  pushpin: '📌',
  paperclip: '📎',
  link: '🔗',
  bell: '🔔',
  eyes: '👀',
  point_right: '👉',
  ok_hand: '👌',
  raised_hands: '🙌',
  pray: '🙏',
  muscle: '💪',
  '100': '💯',
  trophy: '🏆',
  gear: '⚙️',
  wrench: '🔧',
  hourglass: '⏳',
  clock: '🕐',
  mag: '🔍',
  book: '📖',
  clipboard: '📋',
  chart: '📊',
  // Smileys.
  grinning: '😀',
  smiley: '😃',
  grin: '😁',
  laughing: '😆',
  joy: '😂',
  rofl: '🤣',
  slight_smile: '🙂',
  slightly_smiling_face: '🙂',
  upside_down: '🙃',
  blush: '😊',
  innocent: '😇',
  heart_eyes: '😍',
  kissing_heart: '😘',
  yum: '😋',
  stuck_out_tongue: '😛',
  stuck_out_tongue_winking_eye: '😜',
  sunglasses: '😎',
  nerd: '🤓',
  thinking: '🤔',
  neutral_face: '😐',
  expressionless: '😑',
  unamused: '😒',
  roll_eyes: '🙄',
  grimacing: '😬',
  relieved: '😌',
  pensive: '😔',
  sleeping: '😴',
  confused: '😕',
  slight_frown: '🙁',
  slightly_frowning_face: '🙁',
  frowning: '☹️',
  disappointed: '😞',
  worried: '😟',
  cry: '😢',
  sob: '😭',
  angry: '😠',
  rage: '😡',
  open_mouth: '😮',
  astonished: '😲',
  scream: '😱',
  flushed: '😳',
  sweat_smile: '😅',
  sweat: '😓',
  hugging: '🤗',
  shrug: '🤷',
  facepalm: '🤦',
  partying_face: '🥳',
  zany_face: '🤪',
  mask: '😷',
  skull: '💀',
  poop: '💩',
  see_no_evil: '🙈',
};

/** The emoji of an Atlassian id or short name (`atlassian-check_mark`, `:check_mark:`, `check-mark`); undefined when unknown. */
export function atlassianEmoji(name: string): string | undefined {
  const key = name.replace(/^:|:$/g, '').replace(/^atlassian-/i, '').toLowerCase().replace(/[-\s]+/g, '_');
  return Object.prototype.hasOwnProperty.call(ATLASSIAN_EMOJI, key) ? ATLASSIAN_EMOJI[key] : undefined;
}

const HEX_PARTS = /^(?:U\+|0x)?[0-9a-f]{2,6}(?:[-\s,_]+(?:U\+|0x)?[0-9a-f]{2,6})*$/i;

/**
 * Hex code points (`1f4d8`, `1f468-200d-1f4bb`, `U+1F4D8`) → the emoji, or
 * undefined when it is not that. Rejects ASCII and Latin-1 values, so plain
 * words and numbers that happen to be hex stay out.
 */
export function emojiFromHex(value: string): string | undefined {
  const text = value.trim();
  if (!HEX_PARTS.test(text)) return undefined;
  const points = text
    .split(/[-\s,_]+/)
    .map((part) => Number.parseInt(part.replace(/^(?:U\+|0x)/i, ''), 16));
  if (points.length > 12) return undefined;
  if (points.some((p) => !Number.isFinite(p) || p > 0x10ffff || (p >= 0xd800 && p <= 0xdfff))) return undefined;
  // Emoji live above U+2000 (plus © and ®, and keycaps such as 0031-20e3); anything lower is a word or a number.
  const keycap = points.length >= 2 && points[0] < 0x80 && (points[1] === 0x20e3 || points[1] === 0xfe0f);
  if (points[0] < 0x2000 && points[0] !== 0xa9 && points[0] !== 0xae && !keycap) return undefined;
  return String.fromCodePoint(...points);
}

/** Decodes literal `\uXXXX` escapes (a surrogate pair becomes one emoji). Undefined when there are none. */
export function decodeEscapes(value: string): string | undefined {
  if (!/\\u(?:\{[0-9a-fA-F]{1,6}\}|[0-9a-fA-F]{4})/.test(value)) return undefined;
  const decoded = value.replace(/\\u\{([0-9a-fA-F]{1,6})\}|\\u([0-9a-fA-F]{4})/g, (_m, long: string | undefined, short: string | undefined) => {
    const code = Number.parseInt((long ?? short) as string, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
  return decoded.trim() || undefined;
}

/**
 * The emoji of an ADF `emoji` node: `attrs.id` as hex code points, then
 * `attrs.text` with its `\uXXXX` escapes decoded, then an Atlassian id, then
 * the shortName (custom emoji: stays as text, which the caller escapes).
 */
export function emojiOfNode(attrs: Record<string, unknown>): { text: string; literal: boolean } {
  const id = typeof attrs.id === 'string' ? attrs.id : '';
  const fromId = emojiFromHex(id);
  if (fromId) return { text: fromId, literal: true };
  const text = typeof attrs.text === 'string' ? attrs.text : '';
  const fromEscapes = decodeEscapes(text);
  if (fromEscapes) return { text: fromEscapes, literal: true };
  const mapped = /^atlassian-/i.test(id) ? atlassianEmoji(id) : undefined;
  if (mapped) return { text: mapped, literal: true };
  if (text) return { text, literal: false };
  const short = typeof attrs.shortName === 'string' ? attrs.shortName : '';
  const shortMapped = short ? atlassianEmoji(short) : undefined;
  if (shortMapped && /^atlassian-/i.test(id)) return { text: shortMapped, literal: true };
  return { text: short, literal: false };
}

const looksLikeJson = (text: string) => /^["{[]/.test(text);

/**
 * The value of the page property `emoji-title-published`: hex code points
 * (`1f4d8`, `1f468-200d-1f4bb`), maybe inside a JSON string (`"\"1f4d8\""`) or
 * object, or the emoji itself. Undefined when it is empty or not recognised.
 */
export function parseEmojiProperty(value: unknown): string | undefined {
  let current: unknown = value;
  for (let depth = 0; depth < 4; depth++) {
    if (typeof current === 'string') {
      const text = current.trim();
      if (!text) return undefined;
      if (looksLikeJson(text)) {
        try {
          current = JSON.parse(text);
          continue;
        } catch {
          /* not JSON: use it as text */
        }
      }
      return emojiFromHex(text) ?? decodeEscapes(text) ?? (isPlainEmoji(text) ? text : undefined);
    }
    if (current && typeof current === 'object' && !Array.isArray(current)) {
      const row = current as Record<string, unknown>;
      current = row.emoji ?? row.id ?? row.unicode ?? row.value;
      continue;
    }
    return undefined;
  }
  return undefined;
}

/** A short string made of non-ASCII symbols (an emoji already as text). */
function isPlainEmoji(text: string): boolean {
  return Array.from(text).length <= 12 && /^\P{ASCII}+$/u.test(text);
}

/** Sophia caps titles at 200 characters. */
export const TITLE_MAX = 200;

const withoutVariation = (text: string) => text.replace(/\uFE0F/g, '');

/** Cuts a title to `max` UTF-16 units on a code point boundary, ending with "…" when it was cut. */
export function truncateTitle(title: string, max: number): string {
  if (title.length <= max) return title;
  let out = '';
  for (const char of title) {
    if (out.length + char.length > max - 1) break;
    out += char;
  }
  return `${out.trimEnd()}…`;
}

/**
 * `<emoji> <title>`, unless the title already starts with that emoji (U+FE0F is ignored in the comparison).
 * The whole title is kept within Sophia's 200 characters: the title is cut, never the emoji.
 */
export function withTitleEmoji(title: string, emoji: string | undefined): string {
  if (!emoji || withoutVariation(title).startsWith(withoutVariation(emoji))) return truncateTitle(title, TITLE_MAX);
  return `${emoji} ${truncateTitle(title, TITLE_MAX - emoji.length - 1)}`;
}
