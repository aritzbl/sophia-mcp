/**
 * Counts which Confluence features pages use, from their ADF bodies. Only structure is counted: no text, link
 * paths, emails or account ids ever reach a result. Feature names are flat strings: `node:<type>`,
 * `mark:<type>`, `<group>.<thing>`, and `<group>.<thing>=<value>` for histograms.
 */

export const EXAMPLES_PER_FEATURE = 5;
const TITLE_MAX = 80;

type Json = Record<string, any>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const children = (node: Json): Json[] => (Array.isArray(node.content) ? node.content.filter(isObject) : []);
const attrs = (node: Json): Json => (isObject(node.attrs) ? node.attrs : {});
const label = (value: unknown, max = 40): string => String(value).replace(/\s+/g, ' ').slice(0, max);

/** Whether a node or anything under it has one of these types. */
function holds(node: Json, types: ReadonlySet<string>): boolean {
  return children(node).some((child) => types.has(child.type) || holds(child, types));
}

const set = (...types: string[]) => new Set(types);
const RICH = set('bulletList', 'orderedList', 'codeBlock', 'media', 'mediaSingle', 'mediaGroup', 'panel', 'expand', 'nestedExpand', 'table');
const MEDIA = set('media', 'mediaSingle', 'mediaGroup', 'mediaInline');
const CELL = set('tableCell', 'tableHeader');
const BLOCK_LEVEL_EXTENSIONS = ['extension', 'inlineExtension', 'bodiedExtension'];
const CARDS = ['inlineCard', 'blockCard', 'embedCard'];

function hostOf(value: unknown): string {
  if (typeof value !== 'string' || !value) return '(none)';
  try {
    return new URL(value).hostname.toLowerCase() || '(none)';
  } catch {
    return '(invalid)';
  }
}

function emojiKind(a: Json): string {
  const id = String(a.id ?? '');
  const short = String(a.shortName ?? '');
  if (/^[0-9a-f]+(-[0-9a-f]+)*$/i.test(id)) return 'standard';
  if (/^:?atlassian-/i.test(short) || /^atlassian-/i.test(id)) return 'atlassian';
  return 'custom';
}

/** Feature name -> occurrences in one ADF document. */
export function scanAdf(adf: unknown): Map<string, number> {
  const counts = new Map<string, number>();
  const add = (name: string, by = 1) => counts.set(name, (counts.get(name) ?? 0) + by);

  const table = (node: Json) => {
    const rows = children(node).filter((row) => row.type === 'tableRow');
    add('table.count');
    const cellsOf = (row: Json) => children(row).filter((cell) => CELL.has(cell.type));
    const cellsAll = rows.flatMap(cellsOf);
    const headerRow = rows.length > 0 && cellsOf(rows[0]).length > 0 && cellsOf(rows[0]).every((c) => c.type === 'tableHeader');
    if (headerRow) add('table.headerRow');
    const body = rows.slice(headerRow ? 1 : 0).map(cellsOf);
    if (body.length > 0 && body.every((cells) => cells.length > 0 && cells[0].type === 'tableHeader')) add('table.headerColumn');
    const a = attrs(node);
    if (a.isNumberColumnEnabled === true) add('table.numberColumn');
    add(`table.layout=${label(a.layout ?? 'default')}`);
    if (cellsAll.some((c) => Array.isArray(attrs(c).colwidth))) add('table.colwidth');
    for (const cell of cellsAll) {
      const ca = attrs(cell);
      if (Number(ca.colspan) > 1 || Number(ca.rowspan) > 1) add('table.mergedCell');
      if (ca.background) {
        add('table.cellBackground');
        add(`table.cellBackground=${label(ca.background, 20).toLowerCase()}`);
      }
      const blocks = children(cell);
      if (blocks.length > 1 || holds(cell, RICH)) add('table.richCell');
      if (holds(cell, set('date'))) add('table.cellWithDate');
      if (holds(cell, set('status'))) add('table.cellWithStatus');
      if (holds(cell, set('mention'))) add('table.cellWithMention');
    }
  };

  const walk = (node: Json, ancestors: string[], index: number, parent?: Json) => {
    const type = typeof node.type === 'string' ? node.type : '(none)';
    const a = attrs(node);
    add(`node:${type}`);
    if (Array.isArray(node.marks)) {
      for (const mark of node.marks.filter(isObject)) {
        const m = typeof mark.type === 'string' ? mark.type : '(none)';
        const ma = attrs(mark);
        add(`mark:${m}`);
        if (m === 'textColor') add(`mark.textColor=${label(ma.color, 20).toLowerCase()}`);
        if (m === 'backgroundColor') add(`mark.backgroundColor=${label(ma.color, 20).toLowerCase()}`);
        if (m === 'alignment') add(`mark.alignment=${label(ma.align)}`);
        if (m === 'indentation') add(`mark.indentation=${label(ma.level)}`);
      }
    }
    const inTableCell = ancestors.some((t) => CELL.has(t));
    const inLayout = ancestors.includes('layoutSection');

    switch (type) {
      case 'table':
        table(node);
        break;
      case 'layoutSection': {
        const columns = children(node).filter((c) => c.type === 'layoutColumn');
        add(`layout.columns=${columns.length}`);
        for (const column of columns) add(`layout.columnWidth=${label(attrs(column).width ?? 'unset')}`);
        if (holds(node, set('table'))) add('layout.withTable');
        if (holds(node, MEDIA)) add('layout.withMedia');
        if (holds(node, set('panel'))) add('layout.withPanel');
        break;
      }
      case 'panel':
        add(`panel.type=${label(a.panelType ?? 'unset')}`);
        if (a.panelIcon || a.panelIconText || a.panelColor) add('panel.custom');
        break;
      case 'expand':
      case 'nestedExpand':
        if (inTableCell) add('expand.inTable');
        if (inLayout) add('expand.inLayout');
        break;
      case 'mediaSingle':
        add(`media.single.layout=${label(a.layout ?? 'center')}`);
        if (a.width !== undefined && a.width !== null) add('media.single.width');
        break;
      case 'media':
        if (a.type === 'external') add('media.external');
        break;
      case 'status':
        add(`status.color=${label(a.color ?? 'unset', 20)}`);
        break;
      case 'emoji': {
        add('emoji.total');
        add(`emoji.kind=${emojiKind(a)}`);
        if (ancestors.includes('heading')) {
          add('emoji.inHeading');
          if (parent?.type === 'heading' && index === 0) add('emoji.atHeadingStart');
        }
        if (inTableCell) add('emoji.inTableCell');
        break;
      }
      case 'heading':
        add(`heading.level=${label(a.level ?? 'unset')}`);
        if (holds(node, set('emoji'))) add('heading.withEmoji');
        break;
      case 'codeBlock':
        add(`codeBlock.language=${label(a.language ?? 'none', 30).toLowerCase()}`);
        break;
      default:
        if (CARDS.includes(type)) add(`card.${type}.host=${hostOf(a.url)}`);
        else if (BLOCK_LEVEL_EXTENSIONS.includes(type)) add(`extension.${type}.key=${label(a.extensionKey ?? 'unset', 60)}`);
    }

    const next = [...ancestors, type];
    children(node).forEach((child, i) => walk(child, next, i, node));
  };

  let root: unknown = adf;
  if (typeof root === 'string') {
    try {
      root = JSON.parse(root);
    } catch {
      root = null;
    }
  }
  if (isObject(root)) walk(root, [], 0);
  return counts;
}

export interface FeatureStats {
  total: number;
  pages: number;
  examples: { id: string; title: string }[];
}

/** Adds up the per-page counts. */
export class FeatureTally {
  readonly features = new Map<string, FeatureStats>();

  add(page: { id: string; title: string }, counts: Map<string, number>): void {
    for (const [name, count] of counts) {
      let stats = this.features.get(name);
      if (!stats) this.features.set(name, (stats = { total: 0, pages: 0, examples: [] }));
      stats.total += count;
      stats.pages += 1;
      if (stats.examples.length < EXAMPLES_PER_FEATURE) stats.examples.push({ id: page.id, title: page.title.slice(0, TITLE_MAX) });
    }
  }

  /** Features by number of pages (then total, then name). */
  sorted(): [string, FeatureStats][] {
    return [...this.features].sort((a, b) => b[1].pages - a[1].pages || b[1].total - a[1].total || a[0].localeCompare(b[0]));
  }

  toJSON(): Record<string, FeatureStats> {
    return Object.fromEntries(this.sorted());
  }
}

export const LABEL_NAMES_MAX = 200;

/** How many pages carry labels, which ones and of which kind (global, my, team). Label names are stored; nothing else is. */
export class LabelTally {
  pagesWithLabels = 0;
  labelsTotal = 0;
  private readonly names = new Map<string, number>();
  private readonly prefixes = new Map<string, number>();

  add(labels: { name: string; prefix: string }[]): void {
    if (labels.length === 0) return;
    this.pagesWithLabels++;
    const seen = new Set<string>();
    for (const { name, prefix } of labels) {
      this.labelsTotal++;
      this.names.set(name, (this.names.get(name) ?? 0) + 1);
      const kind = prefix || 'unknown';
      if (!seen.has(kind)) this.prefixes.set(kind, (this.prefixes.get(kind) ?? 0) + 1);
      seen.add(kind);
    }
  }

  /** Names by number of pages, top 200; prefixes by number of pages having one of that kind. */
  toJSON() {
    const sort = (map: Map<string, number>, limit: number) =>
      Object.fromEntries([...map].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit));
    return {
      pagesWithLabels: this.pagesWithLabels,
      labelsTotal: this.labelsTotal,
      names: sort(this.names, LABEL_NAMES_MAX),
      prefixes: sort(this.prefixes, 20),
    };
  }
}
