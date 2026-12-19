import { attachmentToken } from './attachments.js';
import { atlassianEmoji, emojiFromHex, emojiOfNode } from './emoji.js';
import { importId } from './ids.js';
import { normalizeLabel } from './labels.js';
import { highlightOf, paletteOf, textColorOf } from './palette.js';
import { pagePath } from './sophia.js';

/**
 * Atlassian Document Format (ADF, what Confluence Cloud stores) → Sophia
 * Markdown. A pure function: no network, no clock. Everything it needs to turn
 * people, files and links into Sophia's tokens comes in `AdfContext`.
 *
 * The output can never forge a Sophia token or a link: every character of
 * user text that could start one (`[ ] < > * _ ` ~ \`, line-start markers) is
 * escaped, so the only `@[..](user:..)`, `![..](attachment:..)` and links in
 * the result are the ones this module builds.
 */

export type AdfProfile = 'page' | 'comment';

export interface AdfContext {
  /** Atlassian accountId → Sophia user id (uuid). */
  people: Readonly<Record<string, string>>;
  /** accountId → display name, used when a mention carries no text. */
  names?: Readonly<Record<string, string>>;
  /** File id (`media` attrs.id) → the attachment of the page: its Confluence attachment id and name. */
  attachments: ReadonlyMap<string, { sourceId: string; name: string }>;
  /** Origins of the Confluence/Jira site (e.g. https://x.atlassian.net), to recognise its links. */
  siteOrigins: readonly string[];
  /** Confluence space key → Sophia space key. */
  spaces: Readonly<Record<string, string>>;
  /** Jira project key → Kanbio project key. */
  jiraKeys: Readonly<Record<string, string>>;
  /** Sophia key of the space being converted: used for links that do not say their space. */
  currentSpaceKey?: string;
  /** Confluence page id → its title, the text of a link card to that page (fetched by the importer). */
  pageTitles?: ReadonlyMap<string, string>;
  /**
   * Whether the page is the homepage of its Confluence space. `recently-updated` lists the pages below the page it sits
   * on, which is the whole space only on the homepage; false adds a warning. undefined: not known, no warning.
   */
  isSpaceHome?: boolean;
  /**
   * Where the `include` and `excerpt-include` macros of the page point, by the raw value of their parameter (a title of
   * the same space, or `SPACE:Title`). The converter is synchronous, so the importer resolves them first
   * (see adfIncludeTargets); a macro whose target is missing here is dropped with a warning.
   */
  includeTargets?: ReadonlyMap<string, IncludeTarget>;
  /**
   * The Confluence pages and folders that are imported into Sophia, by Confluence content id, for the links that only say
   * an id: tiny links (/wiki/x/…), editor links (pages/edit-v2/<id>), folder links and links to a space. The converter is
   * synchronous, so the importer looks them up first (see adfLinkRefs); a link whose target is missing here keeps its
   * Confluence URL, with a warning.
   */
  linkedPages?: ReadonlyMap<string, LinkedPage>;
  /** Confluence space key → id of the space homepage, for links to a space (/wiki/spaces/KEY and /wiki/spaces/KEY/overview). */
  spaceHomes?: ReadonlyMap<string, string>;
}

/** A Confluence page or folder that is imported into Sophia. */
export interface LinkedPage {
  /** Its Sophia path. */
  href: string;
  /** Its Sophia title: the text of a link card when Confluence gives none. */
  title?: string;
}

/** The page an include macro points to. */
export interface IncludeTarget {
  title: string;
  /** A Sophia path (the space is in the migration mapping) or the Confluence URL. */
  href: string;
  /** href is a Sophia page: it stays an internal link, not a card. */
  sophia: boolean;
}

export interface AdfResult {
  markdown: string;
  /** "kind: detail" (or just "kind"); the kind is what is before the first colon. */
  warnings: string[];
}

/** The kind of a warning: what comes before the first colon. */
export const warningKind = (warning: string): string => warning.split(':')[0].trim();

interface AdfMark {
  type?: string;
  attrs?: Record<string, unknown>;
}

interface AdfNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: AdfMark[];
  content?: AdfNode[];
}

/** Sophia refuses bodies nested deeper than 100; stay well under it. */
const MAX_DEPTH = 80;

const BLOCK_TYPES = new Set([
  'paragraph', 'heading', 'bulletList', 'orderedList', 'listItem', 'codeBlock', 'blockquote', 'rule',
  'table', 'tableRow', 'tableCell', 'tableHeader', 'panel', 'expand', 'nestedExpand', 'mediaSingle',
  'mediaGroup', 'taskList', 'taskItem', 'blockCard', 'embedCard', 'caption', 'decisionList',
  'decisionItem', 'layoutSection', 'layoutColumn', 'doc', 'bodiedExtension', 'extension',
]);

const PANELS: Record<string, string> = {
  info: 'INFO',
  note: 'NOTE',
  success: 'SUCCESS',
  warning: 'WARNING',
  error: 'ERROR',
};

/** Macros that only make sense in Confluence: dropped (with a warning), even when they carry content. */
const DROPPED_MACROS = new Set(['blog-posts', 'livesearch', 'listlabels', 'popular-labels', 'project-linker']);

/** Macros Sophia has a block for (batch 2 §1.4, batch 3 §1); they may arrive as extension, inlineExtension or bodiedExtension. */
const RICH_MACROS = new Set(['toc', 'children', 'pagetree', 'contentbylabel', 'recently-updated', 'recently-updated-dashboard', 'contributors']);

/** Macros that become a link to another page (batch 3 §4.1). */
const INCLUDE_MACROS = new Set(['include', 'excerpt-include']);

const FIGURE_ALIGN: Readonly<Record<string, string>> = {
  center: 'center', 'align-center': 'center', 'align-start': 'start', 'align-end': 'end', wide: 'wide', 'full-width': 'full', 'wrap-left': 'wrap-start', 'wrap-right': 'wrap-end',
};
/** Limits of the new body syntax (contract §1.1 to §1.5). */
const FIGURE_WIDTH_MIN = 40;
const FIGURE_WIDTH_MAX = 4000;
const FIGURE_PERCENT_MIN = 10;
const INDENT_MAX = 6;
const TOC_LEVEL_MAX = 6;
const CHILDREN_DEPTH_MAX = 3;
const LABELS_MAX = 10;
const LABEL_LIMIT_MAX = 50;
const LABEL_LIMIT_DEFAULT = 10;
const SUMMARY_MAX = 200;
/** recent-pages and contributors (batch 3 §1): data-limit 1 to 50; Confluence's own defaults when the macro has none. */
const RECENT_LIMIT_MAX = 50;
const RECENT_LIMIT_DEFAULT = 15;
const CONTRIBUTORS_LIMIT_DEFAULT = 10;

const TITLE_LIMIT = 80;

/** Limits of the rich table grammar (contract §1.1) and of the columns block (§1.2). */
const TABLE_MAX_ROWS = 500;
const TABLE_MAX_COLUMNS = 100;
const SPAN_MAX = 100;
const COLUMN_WIDTH_MIN = 40;
const COLUMN_WIDTH_MAX = 2000;
const COLUMNS_MAX = 3;
const STATUS_LABEL_MAX = 50;
const STATUS_COLORS = new Set(['neutral', 'purple', 'blue', 'red', 'yellow', 'green']);

// ---------------------------------------------------------------- escaping ----

/** Text that can never form a token, a link, HTML or emphasis. */
export function escapeText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/[*`~[\]<>]/g, '\\$&')
    .replace(/(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/g, '\\_')
    .replace(/&(?=#?[A-Za-z0-9]+;)/g, '\\&');
}

const LIST_START = /^(\s*)(#{1,6}(?=\s|$)|>|[-+](?=\s|$)|\d+(?=[.)](?:\s|$)))/;
const RULE_LINE = /^\s*[-=]+\s*$/;

/** A text line that looks like a heading, quote, list item or rule must stay text. */
function escapeLineStart(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      if (RULE_LINE.test(line)) return line.replace(/[-=]/, '\\$&');
      const match = LIST_START.exec(line);
      if (!match) return line;
      const marker = match[2];
      if (/^\d/.test(marker)) return `${match[1]}${marker}\\${line.slice(match[0].length)}`;
      return `${match[1]}\\${line.slice(match[1].length)}`;
    })
    .join('\n');
}

/** A link destination that cannot end early or carry markup. */
function hrefOf(url: string): string {
  return url
    .replace(/ /g, '%20')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/</g, '%3C')
    .replace(/>/g, '%3E')
    .replace(/[\r\n]/g, '');
}

function fenceFor(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  return '`'.repeat(Math.max(3, longest + 1));
}

/** One code span around text (backticks inside make the fence longer). */
function codeSpan(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** A name that fits inside `[..]` of a token. */
function tokenLabel(name: string): string {
  return Array.from(name.replace(/[`[\]\\]/g, '').replace(/\s+/g, ' ').trim())
    .slice(0, TITLE_LIMIT)
    .join('')
    .trim();
}

const quote = (text: string) =>
  text
    .split('\n')
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n');

// ------------------------------------------------------------------- links ----

type LinkTarget =
  | { kind: 'url'; href: string; title?: string; pageId?: string }
  | { kind: 'jira'; original: string; mapped: string }
  | { kind: 'none' };

const PAGE_URL = /^\/wiki\/spaces\/([^/]+)\/pages\/(\d+)(?:\/([^/?#]*))?/;
const JIRA_URL = /^\/browse\/([A-Za-z][A-Za-z0-9_]*)-(\d+)/;
const TINY_URL = /^\/wiki\/x\/([A-Za-z0-9_-]{1,16})\/?$/;
const EDIT_URL = /^\/wiki\/spaces\/[^/]+\/pages\/edit(?:-v2)?\/(\d+)(?:\/|$)/;
const FOLDER_URL = /^\/wiki\/spaces\/[^/]+\/folder\/(\d+)(?:\/|$)/;
const SPACE_URL = /^\/wiki\/spaces\/([^/]+)(?:\/overview)?\/?$/;

/** A Confluence link that only names a content id or a space: the importer has to look it up before converting. */
type ConfluenceRef = { kind: 'tiny' | 'edit' | 'folder'; id: string } | { kind: 'space'; key: string };

/**
 * The page id a tiny link (/wiki/x/<code>) stands for: the code is the id as little-endian bytes in URL-safe base64
 * (`-` and `_` for `/` and `+`), with the trailing zero bytes cut. undefined when it is not a valid code.
 */
export function tinyLinkPageId(code: string): string | undefined {
  if (!/^[A-Za-z0-9_-]{1,16}$/.test(code)) return undefined;
  let base64 = code.replace(/-/g, '/').replace(/_/g, '+');
  while (base64.length % 4 !== 0) base64 += 'A';
  const bytes = Buffer.from(base64, 'base64');
  let id = 0n;
  for (let index = bytes.length - 1; index >= 0; index--) id = id * 256n + BigInt(bytes[index]);
  return id > 0n ? id.toString() : undefined;
}

function confluenceRef(pathname: string): ConfluenceRef | undefined {
  const tiny = TINY_URL.exec(pathname);
  if (tiny) {
    const id = tinyLinkPageId(tiny[1]);
    return id ? { kind: 'tiny', id } : undefined;
  }
  const edit = EDIT_URL.exec(pathname);
  if (edit) return { kind: 'edit', id: edit[1] };
  const folder = FOLDER_URL.exec(pathname);
  if (folder) return { kind: 'folder', id: folder[1] };
  const space = SPACE_URL.exec(pathname);
  if (space) {
    try {
      const key = decodeURIComponent(space[1]);
      return key ? { kind: 'space', key } : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** The URL of a link or a card on one of these origins, or undefined. */
function siteUrl(raw: string, origins: readonly string[]): URL | undefined {
  try {
    const url = new URL(raw.trim());
    return origins.includes(url.origin.toLowerCase()) ? url : undefined;
  } catch {
    return undefined;
  }
}

/** The raw URLs of the links (link marks) and link cards of a document. */
function adfUrls(doc: unknown): string[] {
  const urls: string[] = [];
  const walk = (node: AdfNode | null | undefined, depth: number) => {
    if (!node || typeof node !== 'object' || depth > 500) return;
    for (const mark of node.marks ?? []) {
      if (mark?.type === 'link' && typeof mark.attrs?.href === 'string') urls.push(mark.attrs.href);
    }
    if (node.type === 'inlineCard' || node.type === 'blockCard' || node.type === 'embedCard') {
      const attrs = node.attrs ?? {};
      const data = attrs.data as { url?: unknown } | undefined;
      const raw = typeof attrs.url === 'string' ? attrs.url : typeof data?.url === 'string' ? data.url : '';
      if (raw) urls.push(raw);
    }
    for (const child of node.content ?? []) walk(child, depth + 1);
  };
  walk(parseAdf(doc), 0);
  return urls;
}

function decodeSlug(slug: string | undefined): string | undefined {
  if (!slug) return undefined;
  try {
    const title = decodeURIComponent(slug.replace(/\+/g, ' ')).trim();
    return title || undefined;
  } catch {
    return undefined;
  }
}

// ------------------------------------------------------------ table layout ----

interface PlacedCell {
  cell: AdfNode;
  row: number;
  col: number;
  colspan: number;
  rowspan: number;
}

interface PlacedGrid {
  cells: PlacedCell[];
  columns: number;
  /** Per row: how many columns no cell covers (a ragged row). */
  free: number[];
}

const spanOf = (value: unknown): number => {
  const span = Math.trunc(Number(value));
  return Number.isFinite(span) && span > 1 ? Math.min(span, SPAN_MAX) : 1;
};

/** Where every cell sits once rowspans are accounted for, so spans stay inside the grid. */
function placeCells(rows: AdfNode[]): PlacedGrid {
  const taken: Set<number>[] = rows.map(() => new Set<number>());
  const cells: PlacedCell[] = [];
  let columns = 0;
  rows.forEach((row, rowIndex) => {
    let col = 0;
    for (const cell of row.content ?? []) {
      if (!cell || typeof cell !== 'object') continue;
      while (taken[rowIndex].has(col)) col++;
      const colspan = spanOf(cell.attrs?.colspan);
      const rowspan = Math.min(spanOf(cell.attrs?.rowspan), rows.length - rowIndex);
      for (let r = rowIndex; r < rowIndex + rowspan; r++) for (let c = col; c < col + colspan; c++) taken[r].add(c);
      cells.push({ cell, row: rowIndex, col, colspan, rowspan });
      col += colspan;
      columns = Math.max(columns, col);
    }
  });
  const free = taken.map((used) => {
    let count = 0;
    for (let c = 0; c < columns; c++) if (!used.has(c)) count++;
    return count;
  });
  return { cells, columns, free };
}

/** Column widths in px from the colwidth of the cells; undefined unless every column has one. */
function columnWidths(grid: PlacedGrid): number[] | undefined {
  const widths: (number | undefined)[] = Array<number | undefined>(grid.columns).fill(undefined);
  for (const { cell, col, colspan } of grid.cells) {
    const colwidth = cell.attrs?.colwidth;
    if (!Array.isArray(colwidth)) continue;
    for (let i = 0; i < colspan; i++) {
      const value = Number(colwidth[i]);
      if (widths[col + i] === undefined && Number.isFinite(value) && value > 0) widths[col + i] = value;
    }
  }
  if (grid.columns === 0 || widths.some((width) => width === undefined)) return undefined;
  return (widths as number[]).map((width) => Math.min(COLUMN_WIDTH_MAX, Math.max(COLUMN_WIDTH_MIN, Math.round(width))));
}

/** The `data-layout` of a table: only wide and full differ from the default text column. */
function tableLayout(value: unknown): 'wide' | 'full' | undefined {
  if (value === 'wide') return 'wide';
  if (value === 'full-width') return 'full';
  return undefined;
}

/** One paragraph (or none) with no line break: what a GFM cell can hold. */
function isOneLine(cell: AdfNode): boolean {
  const content = (cell.content ?? []).filter((child) => child && typeof child === 'object');
  if (content.length > 1) return false;
  if (content.length === 0) return true;
  const [only] = content;
  if (only.type !== 'paragraph') return false;
  if (blockFormat(only)) return false;
  if ((only.content ?? []).some((child) => isRichMacro(child))) return false;
  return (only.content ?? []).every((child) => child.type !== 'hardBreak' && !BLOCK_TYPES.has(child.type ?? '') && child.type !== 'mediaInline' && child.type !== 'media');
}

/** Integer percentages (sum 100 ±1) of the column widths; undefined when a width is missing or they are all about equal. */
function columnPercentages(raw: number[]): number[] | undefined {
  if (raw.some((width) => !Number.isFinite(width) || width <= 0)) return undefined;
  const total = raw.reduce((sum, width) => sum + width, 0);
  const scaled = raw.map((width) => Math.round((width * 100) / total));
  const sum = scaled.reduce((a, b) => a + b, 0);
  if (Math.abs(sum - 100) > 1) scaled[scaled.length - 1] += 100 - sum;
  if (scaled.some((width) => width < 1)) return undefined;
  const equal = 100 / scaled.length;
  return scaled.every((width) => Math.abs(width - equal) <= 1) ? undefined : scaled;
}

// ------------------------------------------------------------ block formats ----

const clampInt = (value: number, min: number, max: number) => Math.min(max, Math.max(min, Math.round(value)));

/** The alignment and indentation marks of a paragraph or heading, as the attributes of `<block>`; undefined when there is nothing to write. */
function blockFormat(node: AdfNode): { align?: 'center' | 'end'; indent?: number } | undefined {
  let align: 'center' | 'end' | undefined;
  let indent: number | undefined;
  for (const mark of node.marks ?? []) {
    if (mark?.type === 'alignment') {
      const value = String(mark.attrs?.align ?? '');
      if (value === 'center' || value === 'end') align = value;
    } else if (mark?.type === 'indentation') {
      const level = Number(mark.attrs?.level);
      if (Number.isFinite(level) && level >= 1) indent = clampInt(level, 1, INDENT_MAX);
    }
  }
  return align || indent ? { align, indent } : undefined;
}

/** The emoji of a custom panel from its hex id or its short name. */
/** The labels of a CQL such as `label = "a" and label in ("b", "c")`. */
function labelsOfCql(cql: string | undefined): string | undefined {
  if (!cql) return undefined;
  const names: string[] = [];
  for (const match of cql.matchAll(/label\s*(?:=|in)\s*(\([^)]*\)|"[^"]*"|'[^']*'|[^\s)]+)/gi)) {
    for (const name of match[1].matchAll(/"([^"]*)"|'([^']*)'|([^\s,()"']+)/g)) names.push(name[1] ?? name[2] ?? name[3]);
  }
  return names.length > 0 ? names.join(',') : undefined;
}

/** One emoji grapheme (B18): simple, with VS16, a ZWJ sequence, a flag (two regional indicators) or a skin tone. A digit, a keycap or a lone regional indicator is not one. */
function isOneEmoji(text: string): boolean {
  const segments = Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text));
  if (segments.length !== 1) return false;
  if (/^\p{Regional_Indicator}{2}$/u.test(text)) return true;
  return /\p{Extended_Pictographic}/u.test(text) && !/[\u20e3]/.test(text);
}

const NO_FILL = /^(transparent|none|initial|inherit|unset)$|^rgba?\(.*,\s*0(\.0+)?\s*\)$/;

const macroKeyOf = (node: AdfNode): string => String(node.attrs?.extensionKey ?? node.attrs?.extensionType ?? '');

/** A macro node that becomes one of the content-less blocks (toc, children, pages-by-label). */
function isRichMacro(node: AdfNode | undefined): boolean {
  return !!node && (node.type === 'extension' || node.type === 'inlineExtension' || node.type === 'bodiedExtension') && RICH_MACROS.has(macroKeyOf(node));
}

/** A macro parameter (`parameters.macroParams.<name>.value`) as text. */
function macroParam(node: AdfNode, name: string): string | undefined {
  const params = (node.attrs?.parameters as { macroParams?: Record<string, { value?: unknown } | undefined> } | undefined)?.macroParams;
  const value = params?.[name]?.value;
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : undefined;
}

// ---------------------------------------------------------------- renderer ----

class Renderer {
  readonly warnings: string[] = [];
  private depth = 0;
  /** How many rich-table cells / columns blocks we are inside: the grammar does not nest them. */
  private cellDepth = 0;
  private columnsDepth = 0;
  /** How many `<details>` blocks and flattened GFM tables we are inside. */
  private detailsDepth = 0;
  private gfmDepth = 0;
  /** Inside the caption of a figure: no images and no cards. */
  private captionDepth = 0;
  /** The containers that prefix every line (blockquote, panel, list item) we are inside: rich blocks cannot live there. */
  private containers: string[] = [];

  constructor(
    private readonly ctx: AdfContext,
    private readonly profile: AdfProfile,
  ) {}

  warn(message: string): void {
    this.warnings.push(message);
  }

  // ---- links ----

  link(raw: string): LinkTarget {
    const value = raw.trim();
    if (value.startsWith('#')) return { kind: 'url', href: value };
    if (value.startsWith('/') && !value.startsWith('//')) return { kind: 'url', href: value };
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      this.warn(`link invalid: ${value.slice(0, 60)}`);
      return { kind: 'none' };
    }
    if (url.protocol === 'mailto:') return { kind: 'url', href: value };
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      this.warn(`link scheme: ${url.protocol.replace(/:$/, '')}`);
      return { kind: 'none' };
    }
    const origin = url.origin.toLowerCase();
    const onSite = this.ctx.siteOrigins.some((site) => site.toLowerCase() === origin);
    if (!onSite && !/\.atlassian\.net$/i.test(url.hostname)) return { kind: 'url', href: value };

    const jira = JIRA_URL.exec(url.pathname);
    if (jira) {
      const original = `${jira[1]}-${jira[2]}`;
      const project = jira[1];
      const mapped = this.ctx.jiraKeys[project];
      if (mapped === undefined) this.warn(`jira key unmapped: ${project}`);
      return { kind: 'jira', original, mapped: `${mapped ?? project}-${jira[2]}` };
    }
    if (!onSite) return { kind: 'url', href: value };

    const page = PAGE_URL.exec(url.pathname);
    if (page) {
      const [, confluenceKey, pageId, slug] = page;
      let decodedKey: string;
      try {
        decodedKey = decodeURIComponent(confluenceKey);
      } catch {
        this.warn(`link invalid encoding: ${confluenceKey.slice(0, 40)}`);
        return { kind: 'url', href: value };
      }
      const spaceKey = this.ctx.spaces[decodedKey];
      if (!spaceKey) {
        this.warn(`space unmapped: ${confluenceKey}`);
        return { kind: 'url', href: value };
      }
      return { kind: 'url', href: pagePath(spaceKey, importId('confluence_page', pageId)), title: decodeSlug(slug), pageId };
    }
    const viewed = url.pathname === '/wiki/pages/viewpage.action' ? url.searchParams.get('pageId') : null;
    if (viewed && /^\d+$/.test(viewed)) {
      if (!this.ctx.currentSpaceKey) {
        this.warn(`link space unknown: page ${viewed}`);
        return { kind: 'url', href: value };
      }
      this.warn(`link space assumed: page ${viewed}`);
      return { kind: 'url', href: pagePath(this.ctx.currentSpaceKey, importId('confluence_page', viewed)), pageId: viewed };
    }
    const ref = confluenceRef(url.pathname);
    if (ref) return this.linkedPage(ref, value);
    if (url.pathname.startsWith('/wiki/x/')) this.warn(`tiny link: ${hrefOf(value).slice(0, 80)} (invalid code)`);
    return { kind: 'url', href: value };
  }

  /** A tiny, editor, folder or space link: the imported Sophia page it points to, or the Confluence URL with a warning. */
  private linkedPage(ref: ConfluenceRef, value: string): LinkTarget {
    const id = ref.kind === 'space' ? this.ctx.spaceHomes?.get(ref.key) : ref.id;
    const page = id ? this.ctx.linkedPages?.get(id) : undefined;
    if (id && page) return { kind: 'url', href: page.href, title: page.title, pageId: id };
    const kind = { tiny: 'tiny link', edit: 'editor link', folder: 'folder link', space: 'space link' }[ref.kind];
    const why = ref.kind === 'space' && !id ? `home of space ${ref.key} unknown` : `${ref.kind === 'folder' ? 'folder' : 'page'} ${id} not imported`;
    this.warn(`${kind}: ${hrefOf(value).slice(0, 80)} (${why})`);
    return { kind: 'url', href: value };
  }

  /**
   * inlineCard / blockCard / embedCard. A card to an imported Confluence page stays an internal link; an
   * external http(s) URL becomes `[Title](card:url)` (or `embed:url`); a Jira key stays plain text.
   */
  card(attrs: Record<string, unknown>, scheme: 'card' | 'embed' = 'card'): string {
    const data = attrs.data as { url?: unknown; name?: unknown } | undefined;
    const raw = typeof attrs.url === 'string' ? attrs.url : typeof data?.url === 'string' ? data.url : '';
    if (!raw) {
      this.warn('card: no url, dropped');
      return '';
    }
    const target = this.link(raw);
    if (target.kind === 'none') return escapeText(raw);
    if (target.kind === 'jira') return escapeText(target.mapped);
    if (target.href.startsWith('/sophia/')) {
      const label =
        (target.pageId ? this.ctx.pageTitles?.get(target.pageId) : undefined) ?? target.title ?? `page ${target.href.split('/').pop()?.slice(0, 8) ?? ''}`;
      return `[${escapeText(label)}](${hrefOf(target.href)})`;
    }
    if (!/^https?:\/\//i.test(target.href)) return `[${escapeText(raw)}](${hrefOf(target.href)})`;
    const name = typeof data?.name === 'string' ? data.name : typeof attrs.title === 'string' ? attrs.title : '';
    // A caption is inline Markdown with no card: a plain link, so it never turns into a block card.
    if (this.captionDepth > 0) return `[${escapeText(tokenLabel(name) || raw)}](${hrefOf(target.href)})`;
    return `[${escapeText(tokenLabel(name))}](${scheme}:${hrefOf(target.href)})`;
  }

  // ---- blocks ----

  blocks(nodes: AdfNode[] | undefined, tight = false): string {
    const parts: string[] = [];
    for (const node of nodes ?? []) {
      const text = this.block(node);
      if (!text) continue;
      if (parts.length > 0) {
        parts.push(tight && ['bulletList', 'orderedList', 'taskList', 'decisionList'].includes(node.type ?? '') ? '\n' : '\n\n');
      }
      parts.push(text);
    }
    return parts.join('');
  }

  block(node: AdfNode): string {
    if (!node || typeof node !== 'object') return '';
    if (this.depth >= MAX_DEPTH) {
      this.warn('nesting too deep: flattened');
      return this.plain(node);
    }
    this.depth++;
    try {
      return this.blockInner(node);
    } finally {
      this.depth--;
    }
  }

  /** The text of a node and everything inside it, without structure. */
  private plain(node: AdfNode): string {
    if (typeof node.text === 'string') return escapeText(node.text);
    return (node.content ?? []).map((child) => this.plain(child)).join(' ').trim();
  }

  private blockInner(node: AdfNode): string {
    const type = node.type;
    const content = node.content ?? [];
    const attrs = node.attrs ?? {};
    switch (type) {
      case 'paragraph':
        if (content.some((child) => isRichMacro(child))) return this.splitParagraph(content);
        return this.formatted(node, escapeLineStart(this.inline(content)).trim());
      case 'caption':
        return escapeLineStart(this.inline(content)).trim();
      case 'heading': {
        const level = Math.min(Math.max(Number(attrs.level) || 1, 1), 6);
        return this.formatted(node, `${'#'.repeat(level)} ${this.inline(content).trim().replace(/\n/g, ' ')}`);
      }
      case 'bulletList':
      case 'orderedList':
        return this.list(node, type === 'orderedList');
      case 'listItem':
        return this.blocks(content, true);
      case 'codeBlock': {
        const code = content.map((child) => child.text ?? '').join('');
        const fence = fenceFor(code);
        const language = typeof attrs.language === 'string' ? attrs.language.replace(/[^A-Za-z0-9_+#.-]/g, '') : '';
        return `${fence}${language}\n${code}\n${fence}`;
      }
      case 'blockquote': {
        const inner = this.inContainer('blockquote', () => this.blocks(content));
        return inner ? quote(inner) : '';
      }
      case 'rule':
        return '---';
      case 'table':
        return this.table(node);
      case 'panel': {
        const marker = attrs.panelType === 'custom' ? this.customPanel(attrs) : `[!${PANELS[String(attrs.panelType ?? 'info')] ?? 'NOTE'}]`;
        const inner = this.inContainer('panel', () => this.blocks(content));
        return quote(`${marker}${inner ? `\n${inner}` : ''}`);
      }
      case 'expand':
      case 'nestedExpand':
        return this.expand(node);
      case 'mediaSingle':
        return this.mediaSingle(node);
      case 'mediaGroup':
        return content.map((child) => this.block(child)).filter(Boolean).join('\n');
      case 'media':
      case 'mediaInline':
        return this.linkedMedia(node);
      case 'taskList':
        return this.tasks(node).join('\n');
      case 'decisionList':
        return content
          .map((item) => `- ${this.inline(item.content).trim()}`)
          .join('\n');
      case 'blockCard':
        return this.card(attrs);
      case 'embedCard':
        return this.card(attrs, 'embed');
      case 'extension':
      case 'bodiedExtension':
        return this.extension(node);
      case 'layoutSection':
        return this.layout(node);
      case 'doc':
      case 'layoutColumn':
      case 'tableRow':
      case 'tableCell':
      case 'tableHeader':
      case 'taskItem':
      case 'decisionItem':
        return this.blocks(content);
      default:
        // Inline nodes met at block level, or a node type this module does not know.
        return this.inline([node]).trim();
    }
  }

  /** Rich blocks (figure, block, details, toc…) cannot sit where a `> ` or list indent prefixes every line, nor in a flattened GFM table. */
  private get richOk(): boolean {
    return this.containers.length === 0 && this.gfmDepth === 0;
  }

  private get where(): string {
    return this.gfmDepth > 0 ? 'a flattened table' : this.cellDepth > 0 && this.containers.length === 0 ? 'a table cell' : `a ${this.containers[this.containers.length - 1] ?? 'container'}`;
  }

  /** `<block>` around a paragraph or heading that has alignment or indentation marks (§1.3). */
  private formatted(node: AdfNode, text: string): string {
    const format = blockFormat(node);
    if (!format || !text) return text;
    if (!this.richOk) {
      this.warn(`block format dropped: inside ${this.where}`);
      return text;
    }
    const attributes = [format.align ? `data-align="${format.align}"` : '', format.indent ? `data-indent="${format.indent}"` : ''].filter(Boolean);
    return `<block ${attributes.join(' ')}>\n\n${text}\n\n</block>`;
  }

  /** A paragraph that holds block macros (an inlineExtension pagetree, for one): the text around them stays paragraphs. */
  private splitParagraph(content: AdfNode[]): string {
    const parts: string[] = [];
    let run: AdfNode[] = [];
    const flush = () => {
      const text = escapeLineStart(this.inline(run)).trim();
      if (text) parts.push(text);
      run = [];
    };
    for (const child of content) {
      if (isRichMacro(child)) {
        flush();
        const macro = this.extension(child);
        if (macro) parts.push(macro);
      } else {
        run.push(child);
      }
    }
    flush();
    return parts.join('\n\n');
  }

  /** `> [!PANEL bg=<palette> icon=<emoji>]` of a custom panel (§1.7). Never falls back to a note: a bare `[!PANEL]` when there is neither color nor icon. */
  private customPanel(attrs: Record<string, unknown>): string {
    const raw = attrs.panelColor;
    const text = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    let bg: string | undefined;
    if (text && !NO_FILL.test(text)) {
      const color = paletteOf(raw);
      if (color.unrecognized) {
        this.warn(`color unrecognized: ${String(raw).slice(0, 60)}`);
        const hue = /--ds-[a-z-]*?(gray|grey|blue|teal|green|lime|yellow|orange|red|magenta|purple)/.exec(text)?.[1];
        const hues: Record<string, string> = { grey: 'gray', lime: 'green', magenta: 'red' };
        if (hue) bg = `${hues[hue] ?? hue}-light`;
      } else if (color.name) {
        if (color.approximated) this.warn(`color approximated: ${String(raw).slice(0, 60)} -> ${color.name}`);
        bg = color.name;
      } else {
        bg = 'white';
      }
    }
    const iconText = typeof attrs.panelIconText === 'string' ? attrs.panelIconText.trim() : '';
    const iconName = typeof attrs.panelIcon === 'string' ? attrs.panelIcon.trim() : '';
    const iconId = typeof attrs.panelIconId === 'string' ? attrs.panelIconId.trim() : '';
    let icon: string | undefined;
    const candidates = [iconText, iconId ? emojiFromHex(iconId) : undefined, iconName ? atlassianEmoji(iconName) : undefined];
    icon = candidates.find((candidate): candidate is string => !!candidate && isOneEmoji(candidate));
    if (!icon && (iconText || iconName || iconId)) this.warn(`panel icon unmapped: ${(iconText || iconName || iconId).slice(0, 40)}`);
    const parts = [bg ? `bg=${bg}` : '', icon ? `icon=${icon}` : ''].filter(Boolean);
    return parts.length > 0 ? `[!PANEL ${parts.join(' ')}]` : '[!PANEL]';
  }

  /** expand / nestedExpand → `<details>` (§1.5); where that cannot go, the old flattening (bold title, then the content). */
  private expand(node: AdfNode): string {
    const title = typeof node.attrs?.title === 'string' ? node.attrs.title.trim() : '';
    const flatten = () => {
      const body = this.blocks(node.content);
      return (title ? `**${escapeText(title)}**\n\n${body}` : body).trim();
    };
    if (this.detailsDepth > 0) {
      this.warn('expand nested: inside an expand, flattened');
      return flatten();
    }
    if (!this.richOk) {
      this.warn(`expand nested: inside ${this.where}, flattened`);
      return flatten();
    }
    this.detailsDepth++;
    let body: string;
    try {
      body = this.blocks(node.content);
    } finally {
      this.detailsDepth--;
    }
    const chars = Array.from(title.replace(/[<>\r\n]+/g, ' ').replace(/\s+/g, ' ').trim());
    if (chars.length > SUMMARY_MAX) this.warn(`expand title cut: ${chars.length} characters to ${SUMMARY_MAX}`);
    const summary = chars.slice(0, SUMMARY_MAX).join('').trim();
    if (!body) return `<details>\n<summary>${summary}</summary>\n</details>`;
    return `<details>\n<summary>${summary}</summary>\n\n${body}\n\n</details>`;
  }

  /** mediaSingle → `<figure>` with size, alignment and caption (§1.1); a bare image when there is nothing to say or it cannot go there. */
  private mediaSingle(node: AdfNode): string {
    const children = (node.content ?? []).filter((child) => child && typeof child === 'object');
    const medias = children.filter((child) => child.type === 'media');
    const caption = children.find((child) => child.type === 'caption');
    if (medias.length !== 1) return this.blocks(children);
    const image = this.media(medias[0].attrs ?? {});
    let captionText = '';
    if (caption) {
      this.captionDepth++;
      try {
        captionText = this.block(caption).replace(/\s*\n\s*/g, ' ').trim();
      } finally {
        this.captionDepth--;
      }
    }
    const href = this.mediaHref(medias[0]);
    const linked = (): string => {
      if (!href || !image.startsWith('![')) return image;
      const target = this.link(href);
      return target.kind === 'url' ? `[${image}](${hrefOf(target.href)})` : image;
    };
    const attrs = node.attrs ?? {};

    const attributes: string[] = [];
    const layout = typeof attrs.layout === 'string' ? attrs.layout : 'center';
    const align = FIGURE_ALIGN[layout];
    if (align === undefined) this.warn(`figure layout unknown: ${layout.slice(0, 30)}`);
    const width = Number(attrs.width);
    if (align !== 'wide' && align !== 'full' && Number.isFinite(width) && width > 0) {
      if (attrs.widthType === 'pixel') {
        const value = clampInt(width, FIGURE_WIDTH_MIN, FIGURE_WIDTH_MAX);
        if (value !== Math.round(width)) this.warn(`figure width clamped: ${Math.round(width)} -> ${value}`);
        attributes.push(`data-width="${value}"`);
      } else if (width > 100) {
        this.warn(`figure width over 100%: ${Math.round(width)} dropped`);
      } else if (width < 100) {
        const value = clampInt(width, FIGURE_PERCENT_MIN, 100);
        if (value !== Math.round(width)) this.warn(`figure width clamped: ${Math.round(width)}% -> ${value}%`);
        attributes.push(`data-percent="${value}"`);
      }
    }
    if (align && align !== 'center') attributes.push(`data-align="${align}"`);

    const fallback = [linked(), captionText].filter(Boolean).join('\n\n');
    if (!image.startsWith('![') || this.profile !== 'page' || (attributes.length === 0 && !captionText)) return fallback;
    if (!this.richOk) {
      this.warn(`figure nested: inside ${this.where}, size and alignment dropped`);
      return fallback;
    }
    if (href) this.warn('figure link dropped: the image link cannot be kept inside a figure');
    return `<figure${attributes.length > 0 ? ` ${attributes.join(' ')}` : ''}>\n\n${image}${captionText ? `\n\n${captionText}` : ''}\n\n</figure>`;
  }

  private inContainer<T>(name: string, render: () => T): T {
    this.containers.push(name);
    try {
      return render();
    } finally {
      this.containers.pop();
    }
  }

  private list(node: AdfNode, ordered: boolean): string {
    const start = Number(node.attrs?.order) || 1;
    const lines: string[] = [];
    (node.content ?? []).forEach((item, index) => {
      const marker = ordered ? `${start + index}. ` : '- ';
      const body = this.inContainer('list item', () => this.blocks(item.content, true));
      if (!body) {
        lines.push(marker.trimEnd());
        return;
      }
      const [first, ...rest] = body.split('\n');
      lines.push(marker + first);
      for (const line of rest) lines.push(line ? ' '.repeat(marker.length) + line : line);
    });
    return lines.join('\n');
  }

  private tasks(list: AdfNode): string[] {
    const lines: string[] = [];
    for (const item of list.content ?? []) {
      if (item.type === 'taskList') {
        for (const line of this.tasks(item)) lines.push(`  ${line}`);
      } else {
        const done = item.attrs?.state === 'DONE';
        lines.push(`${done ? '- [x] ' : '- [ ] '}${this.inline(item.content).trim()}`);
      }
    }
    return lines;
  }

  /** Columns (contract §1.2): 2 or 3 `<column>`s; more are merged into the third, and a layout inside a layout or a cell is stacked. */
  private layout(node: AdfNode): string {
    const columns = (node.content ?? []).filter((child) => child && typeof child === 'object');
    if (columns.length === 0) return '';
    const stack = (list: AdfNode[]) => list.map((column) => this.blocks(column.content)).filter(Boolean).join('\n\n');
    if (this.columnsDepth > 0 || this.cellDepth > 0 || this.containers.length > 0 || this.detailsDepth > 0) {
      const where = this.cellDepth > 0 ? 'a table cell' : this.containers.length > 0 ? `a ${this.containers[this.containers.length - 1]}` : this.detailsDepth > 0 ? 'an expand' : 'another layout';
      this.warn(`layout nested: inside ${where}, columns stacked`);
      return stack(columns);
    }
    if (columns.length === 1) return stack(columns);

    let groups: AdfNode[][] = columns.map((column) => [column]);
    if (groups.length > COLUMNS_MAX) {
      this.warn(`layout columns merged: ${columns.length} columns, the last ${columns.length - COLUMNS_MAX + 1} joined into the third`);
      groups = [...groups.slice(0, COLUMNS_MAX - 1), groups.slice(COLUMNS_MAX - 1).flat()];
    }
    this.columnsDepth++;
    let bodies: string[];
    try {
      bodies = groups.map((group) => group.map((column) => this.blocks(column.content)).filter(Boolean).join('\n\n'));
    } finally {
      this.columnsDepth--;
    }
    const widths = columnPercentages(groups.map((group) => group.reduce((sum, column) => sum + Number(column.attrs?.width), 0)));
    const open = widths ? `<columns data-widths="${widths.join(',')}">` : '<columns>';
    const parts = bodies.map((body) => (body ? `<column>\n\n${body}\n\n</column>` : '<column>\n</column>'));
    return [open, ...parts, '</columns>'].join('\n');
  }

  /** The block content of a cell. A fenced code block stays a block inside rich cells. */
  private cellBlocks(cell: AdfNode): string {
    this.cellDepth++;
    try {
      return this.blocks(cell.content);
    } finally {
      this.cellDepth--;
    }
  }

  private table(node: AdfNode): string {
    const all = (node.content ?? []).filter((row) => row && typeof row === 'object');
    // A row with no cells is not valid in the rich grammar (and means nothing in GFM): dropped.
    const rows = all.filter((row) => (row.content ?? []).some((cell) => cell && typeof cell === 'object'));
    if (rows.length < all.length) this.warn(`table empty row dropped: ${all.length - rows.length}`);
    if (rows.length === 0) return '';
    const grid = placeCells(rows);

    if (this.cellDepth > 0) {
      this.warn('table nested: inside a table cell, flattened');
      return this.gfmTable(rows);
    }
    if (rows.length > TABLE_MAX_ROWS || grid.columns > TABLE_MAX_COLUMNS) {
      this.warn(`table too large: ${rows.length} rows x ${grid.columns} columns, flattened`);
      return this.gfmTable(rows);
    }

    const backgrounds = new Map<AdfNode, string>();
    const colorWarnings: string[] = [];
    for (const placed of grid.cells) {
      const raw = placed.cell.attrs?.background;
      const result = paletteOf(raw);
      if (result.unrecognized) colorWarnings.push(`color unrecognized: ${String(raw).slice(0, 60)}`);
      else if (result.approximated) colorWarnings.push(`color approximated: ${String(raw).slice(0, 60)} -> ${result.name}`);
      if (result.name) backgrounds.set(placed.cell, result.name);
    }
    const widths = columnWidths(grid);
    const layout = tableLayout(node.attrs?.layout);
    const headerRow = rows[0] !== undefined && (rows[0].content ?? []).length > 0 && (rows[0].content ?? []).every((cell) => cell.type === 'tableHeader');
    // Every row starts with a header cell (a rowspan from above counts for the rows it covers).
    const headerColumn =
      rows.length > 1 &&
      rows.every((_row, rowIndex) =>
        grid.cells.some((placed) => placed.col === 0 && placed.cell.type === 'tableHeader' && placed.row <= rowIndex && rowIndex < placed.row + placed.rowspan),
      );

    const plain =
      headerRow &&
      !widths &&
      !layout &&
      backgrounds.size === 0 &&
      grid.cells.every((placed) => placed.colspan === 1 && placed.rowspan === 1) &&
      grid.cells.every((placed) => placed.row === 0 || placed.cell.type !== 'tableHeader') &&
      grid.cells.every((placed) => isOneLine(placed.cell));
    if (plain) return this.gfmTable(rows);
    if (this.containers.length > 0 || this.detailsDepth > 0) {
      // A `> ` or indent prefix would break the line-start rule of the tags, and an expand cannot hold a rich table.
      this.warn(`table nested: inside ${this.detailsDepth > 0 && this.containers.length === 0 ? 'an expand' : `a ${this.containers[this.containers.length - 1]}`}, flattened`);
      return this.gfmTable(rows);
    }
    for (const warning of colorWarnings) this.warn(warning);

    const attributes = [
      widths ? `data-widths="${widths.join(',')}"` : '',
      layout ? `data-layout="${layout}"` : '',
      headerRow ? 'data-header-row' : '',
      headerColumn ? 'data-header-column' : '',
    ].filter(Boolean);
    const lines = [attributes.length > 0 ? `<table ${attributes.join(' ')}>` : '<table>'];
    rows.forEach((_row, rowIndex) => {
      lines.push('<tr>');
      for (const placed of grid.cells.filter((candidate) => candidate.row === rowIndex)) {
        const tag = placed.cell.type === 'tableHeader' ? 'th' : 'td';
        const cellAttributes = [
          placed.colspan > 1 ? `colspan="${placed.colspan}"` : '',
          placed.rowspan > 1 ? `rowspan="${placed.rowspan}"` : '',
          backgrounds.has(placed.cell) ? `data-bg="${backgrounds.get(placed.cell)}"` : '',
        ].filter(Boolean);
        const open = cellAttributes.length > 0 ? `<${tag} ${cellAttributes.join(' ')}>` : `<${tag}>`;
        const body = this.cellBlocks(placed.cell);
        lines.push(body ? `${open}\n\n${body}\n\n</${tag}>` : `${open}\n</${tag}>`);
      }
      // A ragged row is completed with empty cells: the grammar needs the whole grid.
      for (let missing = grid.free[rowIndex] ?? 0; missing > 0; missing--) lines.push('<td>\n</td>');
      lines.push('</tr>');
    });
    lines.push('</table>');
    return lines.join('\n');
  }

  /** A GFM table: merged cells, colors and widths are lost; what is inside a cell is flattened to one line. */
  private gfmTable(rows: AdfNode[]): string {
    const cells = (row: AdfNode) =>
      (row.content ?? []).map((cell) => {
        const parts: string[] = [];
        this.cellDepth++;
        this.gfmDepth++;
        try {
          for (const child of cell.content ?? []) {
            if (child.type === 'codeBlock') {
              // A fenced block cannot live in a table row: one code span instead.
              const code = (child.content ?? []).map((c) => c.text ?? '').join('').split(/\s+/).filter(Boolean).join(' ');
              if (code) parts.push(codeSpan(code));
            } else {
              parts.push(this.block(child));
            }
          }
        } finally {
          this.cellDepth--;
          this.gfmDepth--;
        }
        return parts
          .filter(Boolean)
          .map((part) => part.replace(/\s*\n\s*/g, ' '))
          .join(' ')
          .replace(/\|/g, '\\|')
          .trim();
      });
    const grid = rows.map(cells);
    const width = Math.max(1, ...grid.map((row) => row.length));
    const padded = grid.map((row) => [...row, ...Array<string>(width - row.length).fill('')]);
    const firstRow = rows[0].content ?? [];
    const hasHeader = firstRow.length > 0 && firstRow.every((cell) => cell.type === 'tableHeader');
    const header = hasHeader ? padded[0] : Array<string>(width).fill('');
    const body = hasHeader ? padded.slice(1) : padded;
    const line = (row: string[]) => `| ${row.join(' | ')} |`;
    return [line(header), line(Array<string>(width).fill('---')), ...body.map(line)].join('\n');
  }

  private extension(node: AdfNode): string {
    const attrs = node.attrs ?? {};
    const key = String(attrs.extensionKey ?? attrs.extensionType ?? 'unknown');
    if (key === 'jira') {
      const params = (attrs.parameters as { macroParams?: { key?: { value?: unknown } } } | undefined)?.macroParams;
      const ticket = typeof params?.key?.value === 'string' ? params.key.value.trim() : '';
      const match = /^([A-Za-z][A-Za-z0-9_]*)-(\d+)$/.exec(ticket);
      if (match) {
        const mapped = this.ctx.jiraKeys[match[1]];
        if (mapped === undefined) this.warn(`jira key unmapped: ${match[1]}`);
        return escapeText(`${mapped ?? match[1]}-${match[2]}`);
      }
      this.warn('macro jira');
      return '';
    }
    if (RICH_MACROS.has(key)) return this.richMacro(node, key);
    if (INCLUDE_MACROS.has(key)) return this.includeMacro(node, key);
    this.warn(`macro ${key}`);
    if (DROPPED_MACROS.has(key) || node.type !== 'bodiedExtension') return '';
    return this.blocks(node.content);
  }

  /** toc, children/pagetree and contentbylabel → `<toc>`, `<children>`, `<pages-by-label>` (§1.4). */
  private richMacro(node: AdfNode, key: string): string {
    const open = (tag: string, attributes: string[]) => `<${tag}${attributes.length > 0 ? ` ${attributes.join(' ')}` : ''}>\n</${tag}>`;
    const lost = (names: string[]) => {
      for (const name of names) if (macroParam(node, name)) this.warn(`macro ${key}: ${name} lost`);
    };
    let tag: string;
    let note: string;
    const attributes: string[] = [];
    const dashboardLabels = key === 'recently-updated-dashboard' && !!macroParam(node, 'labels');
    if (key === 'recently-updated' || (key === 'recently-updated-dashboard' && !dashboardLabels)) {
      tag = 'recent-pages';
      note = 'Páginas recientes';
      const max = Number(macroParam(node, 'max'));
      let value = RECENT_LIMIT_DEFAULT;
      if (Number.isFinite(max) && max >= 1) {
        value = clampInt(max, 1, RECENT_LIMIT_MAX);
        if (value !== Math.round(max)) this.warn(`macro ${key}: max ${Math.round(max)} cut to ${value}`);
      }
      attributes.push(`data-limit="${value}"`);
      this.recentFiltersLost(node, key, key === 'recently-updated');
      if (key === 'recently-updated' && this.ctx.isSpaceHome === false) {
        this.warn('macro recently-updated: not the space homepage, it lists the pages below this page');
      }
    } else if (key === 'contributors') {
      tag = 'contributors';
      note = 'Colaboradores';
      const limit = Number(macroParam(node, 'limit'));
      let value = CONTRIBUTORS_LIMIT_DEFAULT;
      if (Number.isFinite(limit) && limit >= 1) {
        value = clampInt(limit, 1, RECENT_LIMIT_MAX);
        if (value !== Math.round(limit)) this.warn(`macro contributors: limit ${Math.round(limit)} cut to ${value}`);
      }
      attributes.push(`data-limit="${value}"`);
      const scope = macroParam(node, 'scope');
      if (scope && scope.toLowerCase() !== 'descendants') this.warn(`macro contributors: scope ${scope.slice(0, 30)} ignored, the page and the pages below it are counted`);
      lost(['include', 'order', 'mode']);
    } else if (key === 'toc') {
      tag = 'toc';
      note = 'Tabla de contenidos';
      const level = Number(macroParam(node, 'maxLevel'));
      if (Number.isFinite(level) && level >= 1) {
        const value = clampInt(level, 1, TOC_LEVEL_MAX);
        if (value !== Math.round(level)) this.warn(`macro toc: maxLevel ${Math.round(level)} cut to ${value}`);
        attributes.push(`data-max-level="${value}"`);
      }
      const min = Number(macroParam(node, 'minLevel'));
      if (Number.isFinite(min) && min > 1) this.warn(`macro toc: minLevel ${Math.round(min)} lost`);
      lost(['include', 'exclude']);
    } else if (key === 'contentbylabel' || dashboardLabels) {
      tag = 'pages-by-label';
      const cql = macroParam(node, 'cql') ?? '';
      const raw = macroParam(node, 'labels') ?? labelsOfCql(cql) ?? '';
      const labels: string[] = [];
      let and = /\band\b/i.test(cql) && (cql.match(/label\s*(?:=|in)/gi)?.length ?? 0) > 1;
      if (/label\s*(?:!=|not\s+in)/i.test(cql)) this.warn(`macro ${key}: label exclusion in the cql lost`);
      if (/\bspace\s*(?:=|in|\.key|!=|not)/i.test(cql)) this.warn(`macro ${key}: space filter lost`);
      for (const name of raw.split(/[\s,]+/).filter(Boolean)) {
        if (name.startsWith('-')) {
          this.warn(`macro ${key}: exclusion dropped: ${name.slice(0, 40)}`);
          continue;
        }
        if (name.startsWith('+')) and = true;
        const normal = normalizeLabel(name.replace(/^\+/, ''));
        if (!normal) {
          this.warn(`macro ${key}: label dropped: ${name.slice(0, 40)}`);
          continue;
        }
        if (!labels.includes(normal)) labels.push(normal);
      }
      if (and && labels.length > 1) this.warn(`macro ${key}: AND between labels became any of them`);
      if (dashboardLabels) this.recentFiltersLost(node, key, false);
      else lost(['spaces', 'type', 'sort']);
      if (labels.length > LABELS_MAX) {
        this.warn(`macro ${key}: ${labels.length} labels, only the first ${LABELS_MAX} kept`);
        labels.length = LABELS_MAX;
      }
      if (labels.length === 0) {
        this.warn(`macro ${key}: no labels, dropped`);
        return '';
      }
      note = `Páginas con las etiquetas: ${labels.join(', ')}`;
      attributes.push(`data-labels="${labels.join(',')}"`);
      const max = Number(macroParam(node, 'max'));
      if (Number.isFinite(max) && max >= 1) {
        const value = clampInt(max, 1, LABEL_LIMIT_MAX);
        if (value !== Math.round(max)) this.warn(`macro ${key}: max ${Math.round(max)} cut to ${value}`);
        if (value !== LABEL_LIMIT_DEFAULT || dashboardLabels) attributes.push(`data-limit="${value}"`);
      } else if (dashboardLabels) {
        attributes.push(`data-limit="${LABEL_LIMIT_DEFAULT}"`);
      }
    } else {
      tag = 'children';
      note = 'Páginas hijas';
      for (const name of ['page', 'root']) {
        const target = macroParam(node, name);
        if (target && target !== '@self') this.warn(`macro ${key}: ${name} ${target.slice(0, 30)} ignored, the current page is used`);
      }
      const depth = Number(macroParam(node, 'depth'));
      const all = macroParam(node, 'all')?.toLowerCase() === 'true';
      if (!all && Number.isFinite(depth) && depth > CHILDREN_DEPTH_MAX) this.warn(`macro ${key}: depth ${Math.round(depth)} cut to ${CHILDREN_DEPTH_MAX}`);
      const value = all ? CHILDREN_DEPTH_MAX : Number.isFinite(depth) && depth >= 1 ? clampInt(depth, 1, CHILDREN_DEPTH_MAX) : key === 'pagetree' ? CHILDREN_DEPTH_MAX : 1;
      if (value > 1) attributes.push(`data-depth="${value}"`);
    }
    if (this.cellDepth > 0 || !this.richOk) {
      this.warn(`macro ${key} nested: inside ${this.cellDepth > 0 && this.gfmDepth === 0 && this.containers.length === 0 ? 'a table cell' : this.where}, written as text`);
      return `*${note}*`;
    }
    return open(tag, attributes);
  }

  /** The filters of recently-updated / recently-updated-dashboard that the block cannot keep: it lists the whole subtree, any author, pages only. */
  private recentFiltersLost(node: AdfNode, key: string, withLabels: boolean): void {
    for (const name of withLabels ? ['spaces', 'labels', 'users'] : ['spaces', 'users']) {
      const value = macroParam(node, name);
      if (value && value !== '@self' && value !== '@all') this.warn(`macro ${key}: ${name} filter lost`);
    }
    const types = (macroParam(node, 'types') ?? '').split(',').map((type) => type.trim().toLowerCase()).filter(Boolean);
    if (types.some((type) => type !== 'page')) this.warn(`macro ${key}: types other than pages lost`);
  }

  /** include / excerpt-include → a link to the page they would show (§4.1): a block card alone, a chip inside a text. */
  private includeMacro(node: AdfNode, key: string): string {
    const raw = macroParam(node, '') ?? macroParam(node, 'page') ?? '';
    if (!raw) {
      this.warn(`macro ${key}: no page given, dropped`);
      return '';
    }
    const target = this.ctx.includeTargets?.get(raw);
    if (!target) {
      this.warn(`macro ${key}: page not found: ${raw.slice(0, 60)}, dropped`);
      return '';
    }
    this.warn(`macro ${key}: include became a link to "${target.title.slice(0, 60)}"`);
    const label = escapeText(tokenLabel(target.title));
    // Block card or chip is the card rule itself: a card alone in its paragraph is a block, anywhere else a chip.
    if (target.sophia || this.captionDepth > 0) return `[${label}](${hrefOf(target.href)})`;
    return `[${label}](card:${hrefOf(target.href)})`;
  }

  // ---- media ----

  /** The href of the `link` mark of a media node, or undefined. */
  private mediaHref(node: AdfNode): string | undefined {
    const href = (node.marks ?? []).find((mark) => mark?.type === 'link')?.attrs?.href;
    return typeof href === 'string' && href.trim() ? href : undefined;
  }

  /** A media node; one with a link mark stays a linked image `[![name](attachment:…)](url)`. */
  private linkedMedia(node: AdfNode): string {
    const image = this.media(node.attrs ?? {});
    const href = this.mediaHref(node);
    if (!href || !image.startsWith('![')) return image;
    const target = this.link(href);
    return target.kind === 'url' ? `[${image}](${hrefOf(target.href)})` : image;
  }

  media(attrs: Record<string, unknown>): string {
    if (this.captionDepth > 0) {
      this.warn('caption image dropped');
      return '';
    }
    const alt = typeof attrs.alt === 'string' ? attrs.alt.trim() : '';
    if (attrs.type === 'external') {
      const url = typeof attrs.url === 'string' ? attrs.url.trim() : '';
      if (/^https?:\/\//i.test(url)) return `![](${hrefOf(url)})`;
      this.warn('media external: not an http(s) url');
      return '';
    }
    const fileId = typeof attrs.id === 'string' ? attrs.id : '';
    const attachment = fileId ? this.ctx.attachments.get(fileId) : undefined;
    const name = attachment?.name ?? alt;
    if (!attachment) {
      this.warn(`file not available: ${name || fileId || 'unknown'}`);
      return `\\[file not available: ${escapeText(name || 'unknown')}\\]`;
    }
    if (this.profile === 'comment') return `\\[file: ${escapeText(name)}\\]`;
    return attachmentToken(importId('confluence_attachment', attachment.sourceId), name);
  }

  // ---- inline ----

  inline(nodes: AdfNode[] | AdfNode | undefined): string {
    const list = Array.isArray(nodes) ? nodes : (nodes?.content ?? []);
    const merged: AdfNode[] = [];
    for (const node of list) {
      const last = merged[merged.length - 1];
      if (
        node?.type === 'text' &&
        last?.type === 'text' &&
        JSON.stringify(last.marks ?? null) === JSON.stringify(node.marks ?? null)
      ) {
        merged[merged.length - 1] = { ...last, text: (last.text ?? '') + (node.text ?? '') };
      } else {
        merged.push(node);
      }
    }
    return merged.map((node) => this.inlineNode(node)).join('');
  }

  private inlineNode(node: AdfNode): string {
    if (!node || typeof node !== 'object') return '';
    const attrs = node.attrs ?? {};
    switch (node.type) {
      case 'text':
        return this.text(node);
      case 'hardBreak':
        return '  \n';
      case 'mention':
        return this.mention(attrs);
      case 'emoji':
      {
        const emoji = emojiOfNode(attrs);
        if (!emoji.literal) this.warn(`emoji unmapped: ${(emoji.text || String(attrs.id ?? 'unknown')).slice(0, 40)}`);
        return emoji.literal ? emoji.text : escapeText(emoji.text);
      }
      case 'date':
        return this.date(attrs);
      case 'status':
        return this.status(attrs);
      case 'inlineCard':
      case 'blockCard':
        return this.card(attrs);
      case 'media':
      case 'mediaInline':
        return this.linkedMedia(node);
      case 'extension':
      case 'inlineExtension':
      case 'bodiedExtension':
        if (isRichMacro(node)) {
          this.warn(`macro ${macroKeyOf(node)}: inside text, dropped`);
          return '';
        }
        return this.extension(node);
      case 'embedCard':
        return this.card(attrs, 'embed');
      case 'mediaSingle':
      case 'mediaGroup':
        return this.block(node);
      default: {
        const content = node.content ?? [];
        if (!BLOCK_TYPES.has(node.type ?? '')) this.warn(`unknown node: ${node.type ?? 'untyped'}`);
        if (content.length > 0) {
          return content.some((child) => BLOCK_TYPES.has(child.type ?? '')) ? this.blocks(content) : this.inline(content);
        }
        return escapeText(String(attrs.text ?? ''));
      }
    }
  }

  /** A date chip (§1.3): the UTC day of the timestamp. A missing or unreadable timestamp never becomes 1970. */
  private date(attrs: Record<string, unknown>): string {
    const raw = attrs.timestamp;
    const ms = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(raw) ? Number(raw) : Number.NaN;
    const day = Number.isFinite(ms) && Math.abs(ms) < 8.64e15 ? new Date(ms).toISOString().slice(0, 10) : '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(day)) return `[${day}](date:${day})`;
    this.warn(`date invalid: ${String(raw ?? 'no timestamp').slice(0, 40)}`);
    const text = typeof attrs.text === 'string' ? attrs.text.trim() : '';
    return text ? escapeText(text) : '';
  }

  /** A status chip (§1.4, A2): the label is plain text, so what could be markup is removed, not escaped, then it is cut at 50. */
  private status(attrs: Record<string, unknown>): string {
    const label = Array.from(String(attrs.text ?? '').replace(/[[\]\\`*_<>|~]/g, '').replace(/\s+/g, ' ').trim())
      .slice(0, STATUS_LABEL_MAX)
      .join('')
      .trim();
    if (!label) {
      this.warn('status empty');
      return '';
    }
    const color = String(attrs.color ?? '').toLowerCase();
    if (color && !STATUS_COLORS.has(color)) this.warn(`status color unknown: ${color.slice(0, 20)} (neutral)`);
    return `[${label}](status:${STATUS_COLORS.has(color) ? color : 'neutral'})`;
  }

  private mention(attrs: Record<string, unknown>): string {
    const id = typeof attrs.id === 'string' ? attrs.id : '';
    const shown = String(attrs.text ?? '').replace(/^@/, '').trim() || this.ctx.names?.[id] || '';
    const userId = this.ctx.people[id];
    // A mapped person is never dropped: without any name the token says "user".
    const label = tokenLabel(shown) || (userId ? 'user' : '');
    if (userId && label) return `@[${label}](user:${userId})`;
    this.warn(`mention unmapped: ${shown || 'someone'} (${id || 'no id'})`);
    return `@${escapeText(shown || 'user')}`;
  }

  /** A palette name for a text color or highlight mark; what cannot be mapped is dropped with a warning. */
  private inlineColor(raw: unknown, map: typeof textColorOf): string | undefined {
    if (raw === undefined || raw === null) return undefined;
    const result = map(raw);
    const shown = String(raw).slice(0, 60);
    if (result.unrecognized) this.warn(`color unrecognized: ${shown}`);
    else if (result.dropped) this.warn(`color dropped: ${shown}`);
    else if (result.approximated && result.name) this.warn(`color approximated: ${shown} -> ${result.name}`);
    return result.name;
  }

  private text(node: AdfNode): string {
    const text = node.text ?? '';
    if (!text) return '';
    const marks = new Map<string, AdfMark>();
    for (const mark of node.marks ?? []) if (mark?.type) marks.set(mark.type, mark);
    let core = text.trim();
    if (!core) return text;
    const lead = text.slice(0, text.length - text.trimStart().length);
    const trail = text.slice(text.trimEnd().length);

    let href: string | undefined;
    const rawHref = marks.get('link')?.attrs?.href;
    if (typeof rawHref === 'string' && rawHref.trim()) {
      const target = this.link(rawHref);
      if (target.kind === 'url') {
        href = target.href;
      } else if (target.kind === 'jira') {
        core = core.includes(target.original)
          ? core.split(target.original).join(target.mapped)
          : `${core} (${target.mapped})`;
      }
    }

    let out = marks.has('code') ? codeSpan(core) : escapeText(core);
    if (marks.has('strong')) out = `**${out}**`;
    if (marks.has('em')) out = `*${out}*`;
    if (marks.has('strike')) out = `~~${out}~~`;
    if (href) out = `[${out}](${hrefOf(href)})`;
    if (marks.has('underline')) out = `<u>${out}</u>`;
    const color = this.inlineColor(marks.get('textColor')?.attrs?.color, textColorOf);
    if (color) out = `<span data-color="${color}">${out}</span>`;
    const highlight = this.inlineColor(marks.get('backgroundColor')?.attrs?.color, highlightOf);
    if (highlight) out = `<mark data-color="${highlight}">${out}</mark>`;
    return lead + out + trail;
  }
}

/**
 * Markdown of an ADF document. `doc` is the parsed ADF (or its JSON string, as
 * Confluence sends it). Unknown nodes become their text and a warning; unknown
 * marks (colour, underline, sub/superscript, inline-comment markers) are ignored.
 */
export function adfToMarkdown(doc: unknown, ctx: AdfContext, profile: AdfProfile = 'page'): AdfResult {
  const root = parseAdf(doc);
  if (!root) return { markdown: typeof doc === 'string' ? doc.trim() : '', warnings: [] };
  const renderer = new Renderer(ctx, profile);
  const wrapped = root.type === 'doc' ? root : { type: 'doc', content: [root] };
  return { markdown: renderer.block(wrapped).trim(), warnings: renderer.warnings };
}

function parseAdf(doc: unknown): AdfNode | null {
  if (typeof doc === 'string') {
    const text = doc.trim();
    if (!text.startsWith('{')) return null;
    try {
      return parseAdf(JSON.parse(text));
    } catch {
      return null;
    }
  }
  return doc && typeof doc === 'object' && !Array.isArray(doc) ? (doc as AdfNode) : null;
}

/**
 * The pages the include and excerpt-include macros of a document point to, as the raw value of their parameter (a title of
 * the same space, or `SPACE:Title`). The importer resolves them through Confluence before converting.
 */
export function adfIncludeTargets(doc: unknown): Set<string> {
  const found = new Set<string>();
  const visit = (node: AdfNode | undefined, depth: number) => {
    if (!node || typeof node !== 'object' || depth > 200) return;
    if (node.type === 'extension' || node.type === 'inlineExtension' || node.type === 'bodiedExtension') {
      if (INCLUDE_MACROS.has(macroKeyOf(node))) {
        const raw = macroParam(node, '') ?? macroParam(node, 'page');
        if (raw) found.add(raw);
      }
    }
    for (const child of node.content ?? []) visit(child, depth + 1);
  };
  visit(parseAdf(doc) ?? undefined, 0);
  return found;
}

/**
 * The names the mentions that DO carry one give each accountId, as the converter writes them in the token label
 * (the leading @ and the characters a label cannot hold removed).
 */
export function adfMentionTexts(doc: unknown): Map<string, Set<string>> {
  const texts = new Map<string, Set<string>>();
  const walk = (node: AdfNode | null | undefined, depth: number) => {
    if (!node || typeof node !== 'object' || depth > 500) return;
    if (node.type === 'mention' && typeof node.attrs?.id === 'string') {
      const label = tokenLabel(String(node.attrs.text ?? '').replace(/^@/, '').trim());
      if (label) {
        const set = texts.get(node.attrs.id) ?? new Set<string>();
        set.add(label);
        texts.set(node.attrs.id, set);
      }
    }
    for (const child of node.content ?? []) walk(child, depth + 1);
  };
  walk(parseAdf(doc), 0);
  return texts;
}

/** Every accountId mentioned in an ADF document (the people the import must be able to map); onlyWithoutText keeps those whose mention carries no name. */
export function adfAccountIds(doc: unknown, onlyWithoutText = false): Set<string> {
  const ids = new Set<string>();
  const walk = (node: AdfNode | null | undefined, depth: number) => {
    if (!node || typeof node !== 'object' || depth > 500) return;
    if (node.type === 'mention') {
      const id = node.attrs?.id;
      const named = String(node.attrs?.text ?? '').replace(/^@/, '').trim() !== '';
      if (typeof id === 'string' && id && id !== 'all' && id !== 'here' && !(onlyWithoutText && named)) ids.add(id);
    }
    for (const child of node.content ?? []) walk(child, depth + 1);
  };
  walk(parseAdf(doc), 0);
  return ids;
}

/**
 * What the tiny, editor, folder and space links (and link cards) of a document on the given site origins point to: the
 * content ids (pages and folders) and the space keys. The importer looks them up (space homepages in Confluence, imported
 * pages in Sophia) and passes the result as AdfContext.linkedPages and spaceHomes.
 */
export function adfLinkRefs(doc: unknown, siteOrigins: readonly string[]): { contentIds: Set<string>; spaceKeys: Set<string> } {
  const origins = siteOrigins.map((origin) => origin.toLowerCase());
  const contentIds = new Set<string>();
  const spaceKeys = new Set<string>();
  for (const raw of adfUrls(doc)) {
    const url = siteUrl(raw, origins);
    const ref = url ? confluenceRef(url.pathname) : undefined;
    if (ref?.kind === 'space') spaceKeys.add(ref.key);
    else if (ref) contentIds.add(ref.id);
  }
  return { contentIds, spaceKeys };
}

/**
 * Ids of the Confluence pages that link cards (inlineCard, blockCard, embedCard) of a document point to,
 * on the given site origins: the importer fetches their titles to use them as the link text.
 */
export function adfCardPageIds(doc: unknown, siteOrigins: readonly string[]): Set<string> {
  const ids = new Set<string>();
  const origins = siteOrigins.map((origin) => origin.toLowerCase());
  const walk = (node: AdfNode | null | undefined, depth: number) => {
    if (!node || typeof node !== 'object' || depth > 500) return;
    if (node.type === 'inlineCard' || node.type === 'blockCard' || node.type === 'embedCard') {
      const attrs = node.attrs ?? {};
      const data = attrs.data as { url?: unknown } | undefined;
      const raw = typeof attrs.url === 'string' ? attrs.url : typeof data?.url === 'string' ? data.url : '';
      try {
        const url = new URL(raw.trim());
        if (origins.includes(url.origin.toLowerCase())) {
          const page = PAGE_URL.exec(url.pathname);
          const viewed = url.pathname === '/wiki/pages/viewpage.action' ? url.searchParams.get('pageId') : null;
          const ref = confluenceRef(url.pathname);
          const id = page?.[2] ?? (viewed && /^\d+$/.test(viewed) ? viewed : undefined) ?? (ref && ref.kind !== 'space' && ref.kind !== 'folder' ? ref.id : undefined);
          if (id) ids.add(id);
        }
      } catch {
        /* not a URL: the converter warns about it */
      }
    }
    for (const child of node.content ?? []) walk(child, depth + 1);
  };
  walk(parseAdf(doc), 0);
  return ids;
}
