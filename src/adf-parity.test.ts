import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { adfToMarkdown, warningKind } from './adf.js';
import type { AdfContext } from './adf.js';
import { ATLASSIAN_EMOJI, atlassianEmoji } from './emoji.js';
import { labelNamesOf, normalizeLabel, normalizeLabels } from './labels.js';
import { HIGHLIGHT_NAMES, PALETTE_NAMES, TEXT_COLOR_NAMES, highlightOf, paletteOf, textColorOf } from './palette.js';

const USER = '11111111-1111-4111-8111-111111111111';

const ctx: AdfContext = {
  people: { acc1: USER },
  attachments: new Map(),
  siteOrigins: ['https://x.atlassian.net'],
  spaces: { ENG: 'ENGX' },
  jiraKeys: {},
  currentSpaceKey: 'ENGX',
};

const doc = (...content: unknown[]) => ({ type: 'doc', version: 1, content });
const p = (...content: unknown[]) => ({ type: 'paragraph', content });
const t = (text: string, ...marks: string[]) => ({ type: 'text', text, ...(marks.length > 0 ? { marks: marks.map((type) => ({ type })) } : {}) });
const emoji = (id: string, shortName = '', text = '') => ({ type: 'emoji', attrs: { id, shortName, text } });
const heading = (level: number, ...content: unknown[]) => ({ type: 'heading', attrs: { level }, content });
const th = (attrs: Record<string, unknown>, ...content: unknown[]) => ({ type: 'tableHeader', attrs, content });
const td = (attrs: Record<string, unknown>, ...content: unknown[]) => ({ type: 'tableCell', attrs, content });
const tr = (...content: unknown[]) => ({ type: 'tableRow', content });
const table = (attrs: Record<string, unknown>, ...rows: unknown[]) => ({ type: 'table', attrs, content: rows });
const column = (width: number, ...content: unknown[]) => ({ type: 'layoutColumn', attrs: { width }, content });
const section = (...columns: unknown[]) => ({ type: 'layoutSection', content: columns });
const bullets = (...items: string[]) => ({ type: 'bulletList', content: items.map((item) => ({ type: 'listItem', content: [p(t(item))] })) });
const convert = (...nodes: unknown[]) => adfToMarkdown(doc(...nodes), ctx);

// ------------------------------------------------------------------ grammar ----
// A small validator of the batch-1 body grammar (contract §1.1 to §1.4, the same rules as
// nexo/sophia-body-fixtures): every block the converter writes must pass it.

const COLORS = new Set(PALETTE_NAMES);
const STATUS = new Set(['neutral', 'purple', 'blue', 'red', 'yellow', 'green']);
const STRAY_TAG = /^[\s>]*<\/?(table|tr|th|td|columns|column|figure|block|details|summary|toc|children|pages-by-label|recent-pages|contributors)\b/;
const TEXT_COLORS = new Set(TEXT_COLOR_NAMES);
const HIGHLIGHTS = new Set(HIGHLIGHT_NAMES);
const int = (text: string) => Number.parseInt(text, 10);

interface Allowed {
  table: boolean;
  columns: boolean;
  details: boolean;
  macros: boolean;
}

const TOP: Allowed = { table: true, columns: true, details: true, macros: true };
const CELL: Allowed = { table: false, columns: false, details: true, macros: false };
const COLUMN: Allowed = { table: true, columns: false, details: true, macros: true };

let richBlocks = 0;

function validateBody(markdown: string): string[] {
  const errors: string[] = [];
  validateLines(markdown.split('\n'), TOP, errors);
  return errors;
}

/** CommonMark fences (A1): the state after one more line. A line inside a fence is never a tag. */
type Fence = { char: string; length: number } | null;
function nextFence(fence: Fence, line: string): Fence {
  if (fence === null) {
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!open || (open[1][0] === '`' && open[2].includes('`'))) return null;
    return { char: open[1][0], length: open[1].length };
  }
  const close = /^ {0,3}(`+|~+)\s*$/.exec(line);
  return close && close[1][0] === fence.char && close[1].length >= fence.length ? null : fence;
}

function validateLines(lines: string[], allowed: Allowed, errors: string[]): void {
  let fence: Fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const was = fence;
    fence = nextFence(fence, line);
    if (was !== null || fence !== null) continue;
    validateChips(line, errors);
    validateInline(line, errors);
    if (line.startsWith('<figure')) {
      i = validateFigure(lines, i, errors);
    } else if (line.startsWith('<block')) {
      i = validateBlock(lines, i, errors);
    } else if (line.startsWith('<details')) {
      if (!allowed.details) errors.push('details where they are not allowed');
      i = validateDetails(lines, i, allowed, errors);
    } else if (/^<(toc|children|pages-by-label|recent-pages|contributors)\b/.test(line)) {
      // Where a macro block is not allowed (a table cell) its tags are plain text (B6): the converter must not write it, the tests check that.
      i = allowed.macros ? validateMacro(lines, i, errors) : i + 1;
    } else if (/^> \[!PANEL/.test(line)) {
      validatePanel(line, errors);
    } else if (line.startsWith('<table')) {
      if (!allowed.table) errors.push('rich table where it is not allowed');
      i = validateTable(lines, i, errors);
    } else if (line.startsWith('<columns')) {
      if (!allowed.columns) errors.push('columns where they are not allowed');
      i = validateColumns(lines, i, errors);
    } else if (STRAY_TAG.test(line)) {
      errors.push(`stray tag: ${line}`);
    }
  }
}

function validateChips(line: string, errors: string[]): void {
  for (const match of line.matchAll(/\[((?:[^\]\\]|\\.)*)\]\((date|status):([^)\s]*)\)/g)) {
    const [, label, kind, value] = match;
    if (kind === 'date') {
      const real = /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
      if (!real) errors.push(`bad date: ${value}`);
    } else {
      if (!STATUS.has(value)) errors.push(`bad status color: ${value}`);
      // A2: plain text of 1-50 raw characters, none of [ ] \ ` * _ < > | ~
      const length = Array.from(label).length;
      if (length < 1 || length > 50) errors.push(`bad status label length: ${length}`);
      if (/[[\]\\`*_<>|~]/.test(label)) errors.push(`bad status label characters: ${label}`);
    }
  }
}

const IMAGE = /^!\[[^\]]*\]\((?:attachment:[0-9a-f-]{36}|https?:\/\/[^)\s]+)\)$/;
const TAG_START = /^\s*<\/?[a-z]/;

function validateFigure(lines: string[], start: number, errors: string[]): number {
  const head = /^<figure((?: data-width="\d+"| data-percent="\d+"| data-align="[a-z-]+")*)>$/.exec(lines[start]);
  if (!head) {
    errors.push(`bad figure tag: ${lines[start]}`);
    return lines.length;
  }
  const width = /data-width="(\d+)"/.exec(head[1])?.[1];
  const percent = /data-percent="(\d+)"/.exec(head[1])?.[1];
  const align = /data-align="([a-z-]+)"/.exec(head[1])?.[1];
  if (width !== undefined && (int(width) < 40 || int(width) > 4000)) errors.push('bad data-width');
  if (percent !== undefined && (int(percent) < 10 || int(percent) > 100)) errors.push('bad data-percent');
  if (width !== undefined && percent !== undefined) errors.push('width and percent together');
  if (align !== undefined && !['center', 'start', 'end', 'wide', 'full', 'wrap-start', 'wrap-end'].includes(align)) errors.push(`bad figure align: ${align}`);
  const read = readContent(lines, start, '</figure>', errors);
  if (!read) return lines.length;
  const [image, blank, caption, ...rest] = read.content;
  if (!image || !IMAGE.test(image)) errors.push(`figure without exactly one image first: ${image}`);
  if (blank !== undefined && blank !== '') errors.push('figure image paragraph has more lines');
  if (caption !== undefined && (caption === '' || TAG_START.test(caption) || IMAGE.test(caption))) errors.push(`bad caption: ${caption}`);
  if (rest.length > 0) errors.push('figure has more than one caption paragraph');
  richBlocks++;
  return read.next;
}

function validateBlock(lines: string[], start: number, errors: string[]): number {
  const head = /^<block(?: data-align="(center|end)")?(?: data-indent="([1-6])")?>$/.exec(lines[start]);
  if (!head || (!head[1] && !head[2])) {
    errors.push(`bad block tag: ${lines[start]}`);
    return lines.length;
  }
  const read = readContent(lines, start, '</block>', errors);
  if (!read) return lines.length;
  if (read.content.length === 0) errors.push('empty block');
  for (const line of read.content) if (/^\s*([-+>|]|\d+[.)] |```|~~~)/.test(line) || /^\s*<\/?(block|figure|details|table|columns|toc|children|pages-by-label|recent-pages|contributors)/.test(line)) errors.push(`block holds more than paragraphs and headings: ${line}`);
  richBlocks++;
  return read.next;
}

function validateMacro(lines: string[], start: number, errors: string[]): number {
  const toc = /^<toc(?: data-max-level="([1-6])")?>$/.exec(lines[start]);
  const children = /^<children(?: data-depth="([1-3])")?>$/.exec(lines[start]);
  const byLabel = /^<pages-by-label data-labels="([a-z0-9._,-]+)"(?: data-limit="(\d+)")?>$/.exec(lines[start]);
  const recent = /^<(recent-pages|contributors)(?: data-limit="([1-9]\d*)")?>$/.exec(lines[start]);
  const closing = toc ? '</toc>' : children ? '</children>' : recent ? `</${recent[1]}>` : '</pages-by-label>';
  if (!toc && !children && !byLabel && !recent) errors.push(`bad macro tag: ${lines[start]}`);
  if (recent?.[2] !== undefined && int(recent[2]) > 50) errors.push('bad data-limit');
  if (byLabel) {
    const labels = byLabel[1].split(',');
    if (labels.length < 1 || labels.length > 10 || labels.some((label) => !/^[a-z0-9][a-z0-9._-]*$/.test(label))) errors.push(`bad labels: ${byLabel[1]}`);
    if (byLabel[2] !== undefined && (int(byLabel[2]) < 1 || int(byLabel[2]) > 50)) errors.push('bad data-limit');
  }
  if (lines[start + 1] !== closing) {
    errors.push(`${lines[start]} not closed on the next line`);
    return lines.length;
  }
  richBlocks++;
  return start + 1;
}

function validateDetails(lines: string[], start: number, allowed: Allowed, errors: string[]): number {
  if (lines[start] !== '<details>') {
    errors.push(`bad details tag: ${lines[start]}`);
    return lines.length;
  }
  const summary = /^<summary>([^<>]{0,200})<\/summary>$/.exec(lines[start + 1] ?? '');
  if (!summary) {
    errors.push('details without a one-line summary');
    return lines.length;
  }
  const read = readContent(lines, start + 1, '</details>', errors);
  if (!read) return lines.length;
  validateLines(read.content, { table: false, columns: false, details: false, macros: allowed.macros }, errors);
  richBlocks++;
  return read.next;
}

function validatePanel(line: string, errors: string[]): void {
  const head = /^> \[!PANEL(?: bg=([a-z-]+))?(?: icon=(\S+))?\]$/.exec(line);
  if (!head) errors.push(`bad panel marker: ${line}`);
  else if (head[1] !== undefined && !COLORS.has(head[1])) errors.push(`bad panel bg: ${head[1]}`);
  else if (head[2] !== undefined && Array.from(head[2]).length > 12) errors.push('bad panel icon');
}

/** Inline syntax: <u>, <span data-color>, <mark data-color> (paired in the line) and card/embed links. */
function validateInline(line: string, errors: string[]): void {
  const stack: string[] = [];
  for (const match of line.matchAll(/<(\/?)(u|span|mark)((?: [^>]*)?)>/g)) {
    const [, closing, tag, attrs] = match;
    if (closing) {
      if (stack.pop() !== tag) errors.push(`unpaired </${tag}>`);
      continue;
    }
    if (stack.includes(tag)) errors.push(`<${tag}> nested in itself`);
    stack.push(tag);
    const color = /^ data-color="([a-z-]+)"$/.exec(attrs)?.[1];
    if (tag === 'u' && attrs) errors.push('u with attributes');
    if (tag === 'span' && (!color || !TEXT_COLORS.has(color))) errors.push(`bad text color: ${attrs}`);
    if (tag === 'mark' && (!color || !HIGHLIGHTS.has(color))) errors.push(`bad highlight color: ${attrs}`);
  }
  if (stack.length > 0) errors.push(`unclosed <${stack.join('>, <')}>`);
  for (const match of line.matchAll(/\]\((card|embed):([^)]*)\)/g)) if (!/^https?:\/\/[^\s]+$/.test(match[2])) errors.push(`bad ${match[1]} url: ${match[2]}`);
}

/** The content between "blank line after the opening tag" and "blank line before the closing tag". */
function readContent(lines: string[], open: number, closeTag: string, errors: string[]): { content: string[]; next: number } | null {
  if (lines[open + 1] === closeTag) return { content: [], next: open + 1 };
  if (lines[open + 1] !== '') {
    errors.push(`no blank line after ${lines[open]}`);
    return null;
  }
  let fence: Fence = null;
  for (let j = open + 2; j < lines.length; j++) {
    if (fence === null && j > open + 2 && lines[j] === closeTag && lines[j - 1] === '') return { content: lines.slice(open + 2, j - 1), next: j };
    fence = nextFence(fence, lines[j]);
  }
  errors.push(`${lines[open]} is never closed with a blank line before ${closeTag}`);
  return null;
}

function validateTable(lines: string[], start: number, errors: string[]): number {
  const head = /^<table((?: data-widths="[a-z0-9,-]+"| data-layout="[a-z0-9-]+"| data-header-row| data-header-column)*)>$/.exec(lines[start]);
  if (!head) {
    errors.push(`bad table tag: ${lines[start]}`);
    return lines.length;
  }
  const widths = /data-widths="([^"]*)"/.exec(head[1])?.[1]?.split(',').map(int);
  if (widths && (widths.length > 100 || widths.some((w) => !(w >= 40 && w <= 2000)))) errors.push('bad data-widths');
  const layout = /data-layout="([^"]*)"/.exec(head[1])?.[1];
  if (layout !== undefined && !['default', 'wide', 'full'].includes(layout)) errors.push(`bad data-layout: ${layout}`);

  const occupied: boolean[][] = [];
  let rows = 0;
  let columns = 0;
  const spans: { row: number; rowspan: number }[] = [];
  let i = start + 1;
  while (i < lines.length && lines[i] === '<tr>') {
    const row = rows++;
    occupied[row] ??= [];
    let col = 0;
    i++;
    if (lines[i] === '</tr>') errors.push('row without cells');
    while (i < lines.length && lines[i] !== '</tr>') {
      const cell = /^<(th|td)((?: colspan="\d+"| rowspan="\d+"| data-bg="[a-z-]+")*)>$/.exec(lines[i]);
      if (!cell) {
        errors.push(`bad cell tag: ${lines[i]}`);
        return lines.length;
      }
      const colspan = int(/colspan="(\d+)"/.exec(cell[2])?.[1] ?? '1');
      const rowspan = int(/rowspan="(\d+)"/.exec(cell[2])?.[1] ?? '1');
      const bg = /data-bg="([^"]*)"/.exec(cell[2])?.[1];
      if (colspan < 1 || colspan > 100 || rowspan < 1 || rowspan > 100) errors.push('span out of range');
      if (bg !== undefined && !COLORS.has(bg)) errors.push(`bad data-bg: ${bg}`);
      while (occupied[row][col]) col++;
      for (let r = row; r < row + rowspan; r++) {
        occupied[r] ??= [];
        for (let c = col; c < col + colspan; c++) occupied[r][c] = true;
      }
      spans.push({ row, rowspan });
      col += colspan;
      columns = Math.max(columns, col);
      const read = readContent(lines, i, `</${cell[1]}>`, errors);
      if (!read) return lines.length;
      validateLines(read.content, CELL, errors);
      i = read.next + 1;
    }
    if (lines[i] !== '</tr>') {
      errors.push('row not closed');
      return lines.length;
    }
    i++;
  }
  if (lines[i] !== '</table>') {
    errors.push('table not closed');
    return lines.length;
  }
  richBlocks++;
  if (rows < 1 || rows > 500 || columns > 100) errors.push('table size out of range');
  if (spans.some((span) => span.row + span.rowspan > rows)) errors.push('rowspan leaves the grid');
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < columns; c++) if (!occupied[r][c]) errors.push(`ragged grid at row ${r}, column ${c}`);
  }
  if (widths && widths.length !== columns) errors.push('data-widths does not match the columns');
  return i;
}

function validateColumns(lines: string[], start: number, errors: string[]): number {
  const head = /^<columns(?: data-widths="([0-9,]+)")?>$/.exec(lines[start]);
  if (!head) {
    errors.push(`bad columns tag: ${lines[start]}`);
    return lines.length;
  }
  let count = 0;
  let i = start + 1;
  while (lines[i] === '<column>') {
    const read = readContent(lines, i, '</column>', errors);
    if (!read) return lines.length;
    validateLines(read.content, COLUMN, errors);
    count++;
    i = read.next + 1;
  }
  if (lines[i] !== '</columns>') {
    errors.push('columns not closed');
    return lines.length;
  }
  richBlocks++;
  if (count < 2 || count > 3) errors.push(`${count} columns`);
  if (head[1]) {
    const widths = head[1].split(',').map(int);
    const sum = widths.reduce((a, b) => a + b, 0);
    if (widths.length !== count || Math.abs(sum - 100) > 1 || widths.some((w) => w < 1)) errors.push(`bad column widths: ${head[1]}`);
  }
  return i;
}

describe('body grammar validator', () => {
  it('accepts the shared fixtures and rejects the bad ones', () => {
    const good = '<table data-widths="160,320">\n<tr>\n<th colspan="2">\n\nResumen\n\n</th>\n</tr>\n<tr>\n<td>\n\nA\n\n</td>\n<td>\n</td>\n</tr>\n</table>';
    assert.deepEqual(validateBody(good), []);
    assert.deepEqual(validateBody('<columns data-widths="25,50,25">\n<column>\n\nA\n\n</column>\n<column>\n\n<table>\n<tr>\n<td>\n\nx\n\n</td>\n</tr>\n</table>\n\n</column>\n<column>\n</column>\n</columns>'), []);
    assert.notDeepEqual(validateBody('<table>\n<tr>\n<td colspan="3">\n\nX\n\n</td>\n</tr>\n<tr>\n<td>\n\nY\n\n</td>\n</tr>\n</table>'), [], 'ragged');
    assert.notDeepEqual(validateBody('<table>\n<tr>\n<td>\n\n<table>\n<tr>\n<td>\n\nN\n\n</td>\n</tr>\n</table>\n\n</td>\n</tr>\n</table>'), [], 'nested table');
    assert.notDeepEqual(validateBody('<columns>\n<column>\n\nA\n\n</column>\n<column>\n\nB\n\n</column>\n<column>\n\nC\n\n</column>\n<column>\n\nD\n\n</column>\n</columns>'), [], 'four columns');
    assert.notDeepEqual(validateBody('<table>\n<tr>\n<td data-bg="#fff">\n\nx\n\n</td>\n</tr>\n</table>'), [], 'color');
    assert.notDeepEqual(validateBody('[x](date:2025-02-30) [EN CURSO](status:orange)'), [], 'chips');
    assert.deepEqual(validateBody('Fecha: [2025-05-29](date:2025-05-29) y estado [EN CURSO](status:green).'), []);
  });
});

describe('shared body-syntax fixtures (nexo/sophia-body-fixtures, copied unchanged)', () => {
  const dir = new URL('../src/fixtures/body-syntax/', import.meta.url);
  const cases = (JSON.parse(readFileSync(new URL('cases.json', dir), 'utf8')) as { cases: { file: string; result: 'blocks' | 'text' | 'rejected' }[] }).cases;

  it('has the 25 cases', () => assert.equal(cases.length, 25));

  for (const { file, result } of cases) {
    it(`${file}: the validator says ${result}`, () => {
      richBlocks = 0;
      const errors = validateBody(readFileSync(new URL(file, dir), 'utf8').replace(/\r\n/g, '\n').replace(/\n$/, ''));
      if (result === 'blocks') assert.deepEqual(errors, []);
      else if (result === 'rejected') assert.notDeepEqual(errors, []);
      else assert.ok(errors.length > 0 || richBlocks === 0, 'text must not parse as a rich block');
    });
  }
});

// ---------------------------------------------------------------- converter ----

describe('ADF rich tables (contract §1.1, §7.1)', () => {
  it('a header-column table with a date and a mention matches the shared fixture', () => {
    const result = convert(
      table(
        { layout: 'default' },
        tr(th({ colwidth: [200] }, p(emoji('1f4c5', ':calendar_spiral:', '📅'), t(' '), t('Fecha', 'strong'))), td({ colwidth: [500] }, p({ type: 'date', attrs: { timestamp: '1748476800000' } }))),
        tr(th({ colwidth: [200] }, p(emoji('2b50', ':star:', '⭐'), t(' '), t('Producto', 'strong'))), td({ colwidth: [500] }, p(t('Última Milla')))),
        tr(th({ colwidth: [200] }, p(emoji('1f465', ':busts_in_silhouette:', '👥'), t(' '), t('Participantes', 'strong'))), td({ colwidth: [500] }, p({ type: 'mention', attrs: { id: 'acc1', text: '@Tomas Forman' } }))),
      ),
    );
    assert.equal(
      result.markdown,
      [
        '<table data-widths="200,500" data-header-column>',
        '<tr>', '<th>', '', '📅 **Fecha**', '', '</th>', '<td>', '', '[2025-05-29](date:2025-05-29)', '', '</td>', '</tr>',
        '<tr>', '<th>', '', '⭐ **Producto**', '', '</th>', '<td>', '', 'Última Milla', '', '</td>', '</tr>',
        '<tr>', '<th>', '', '👥 **Participantes**', '', '</th>', '<td>', '', `@[Tomas Forman](user:${USER})`, '', '</td>', '</tr>',
        '</table>',
      ].join('\n'),
    );
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(validateBody(result.markdown), []);
  });

  it('merged cells with color: black, a var(--ds-…) value, white and an approximated hex', () => {
    const result = convert(
      table(
        { layout: 'wide' },
        tr(th({ colspan: 2, colwidth: [150, 250], background: '#000000' }, p(t('PSP')))),
        tr(
          th({ rowspan: 2, colwidth: [150], background: 'var(--ds-background-accent-blue-subtler, #deebff)' }, p(t('Campo'))),
          td({ colwidth: [250], background: '#ffffff' }, p(t('a'))),
        ),
        tr(td({ colwidth: [250], background: '#3cb371' }, p(t('b'), { type: 'hardBreak' }, t('c')))),
      ),
    );
    const lines = result.markdown.split('\n');
    assert.equal(lines[0], '<table data-widths="150,250" data-layout="wide" data-header-row data-header-column>');
    assert.ok(lines.includes('<th colspan="2" data-bg="black">'));
    assert.ok(lines.includes('<th rowspan="2" data-bg="blue-light">'));
    assert.ok(lines.includes('<td>'), 'white gets no data-bg');
    assert.ok(lines.some((line) => /^<td data-bg="green-(light|medium|strong)">$/.test(line)), result.markdown);
    assert.deepEqual(result.warnings.map(warningKind), ['color approximated']);
    assert.ok(!/merged/.test(result.warnings.join()));
    assert.deepEqual(validateBody(result.markdown), []);
  });

  it('a simple table with only white or transparent backgrounds stays GFM', () => {
    const result = convert(
      table(
        { layout: 'default' },
        tr(th({ background: '#ffffff' }, p(t('A'))), th({ background: 'transparent' }, p(t('B')))),
        tr(td({ background: 'var(--ds-surface, #ffffff)' }, p(t('1'))), td({}, p(t('2')))),
      ),
    );
    assert.equal(result.markdown, '| A | B |\n| --- | --- |\n| 1 | 2 |');
    assert.deepEqual(result.warnings, []);
  });

  it('a status inside a cell is a chip, and the table stays GFM when nothing else needs HTML', () => {
    const result = convert(
      table({}, tr(th({}, p(t('Estado')))), tr(td({}, p({ type: 'status', attrs: { text: 'EN CURSO', color: 'green' } })))),
    );
    assert.equal(result.markdown, '| Estado |\n| --- |\n| [EN CURSO](status:green) |');
    assert.deepEqual(validateBody(result.markdown), []);
  });

  it('block content in a cell (list, code, status) makes it rich', () => {
    const result = convert(
      table(
        {},
        tr(th({}, p(t('Tema'))), th({}, p(t('Pendientes')))),
        tr(td({}, p(t('Lotes'))), td({}, bullets('uno', 'dos'), { type: 'codeBlock', content: [t('a\n\nb')] }, p({ type: 'status', attrs: { text: 'LISTO', color: 'blue' } }))),
      ),
    );
    assert.match(result.markdown, /^<table data-header-row>$/m);
    assert.match(result.markdown, /- uno\n- dos\n\n```\na\n\nb\n```\n\n\[LISTO\]\(status:blue\)\n\n<\/td>/);
    assert.deepEqual(validateBody(result.markdown), []);
  });

  it('a table with no header row is rich, an empty cell is <td></td>, and a ragged row is completed', () => {
    const result = convert(table({}, tr(td({}, p(t('a'))), td({}, p(t('b'))), td({})), tr(td({}, p(t('c'))))));
    assert.equal(
      result.markdown,
      ['<table>', '<tr>', '<td>', '', 'a', '', '</td>', '<td>', '', 'b', '', '</td>', '<td>', '</td>', '</tr>', '<tr>', '<td>', '', 'c', '', '</td>', '<td>', '</td>', '<td>', '</td>', '</tr>', '</table>'].join('\n'),
    );
    assert.deepEqual(validateBody(result.markdown), []);
  });

  it('spans that leave the grid are clamped', () => {
    const result = convert(table({}, tr(th({ rowspan: 9 }, p(t('x'))), td({}, p(t('y')))), tr(td({}, p(t('z'))))));
    assert.match(result.markdown, /<th rowspan="2">/);
    assert.deepEqual(validateBody(result.markdown), []);
  });

  it('a table nested in a cell is degraded to GFM with a warning', () => {
    const inner = table({}, tr(th({}, p(t('H')))), tr(td({}, p(t('v')))));
    const result = convert(table({}, tr(th({}, p(t('Outer')))), tr(td({}, p(t('before')), inner))));
    assert.deepEqual(result.warnings.map(warningKind), ['table nested']);
    assert.ok(result.markdown.includes('before\n\n| H |\n| --- |\n| v |\n\n</td>'), result.markdown);
    assert.equal(result.markdown.match(/<table/g)?.length, 1);
    assert.deepEqual(validateBody(result.markdown), []);
  });

  it('a table with a column width but only some of them has no data-widths', () => {
    const result = convert(table({}, tr(th({ colwidth: [200] }, p(t('A'))), th({}, p(t('B')))), tr(td({}, p(t('1'))), td({}, p(t('2'))))));
    assert.ok(!result.markdown.includes('data-widths'));
    assert.equal(result.markdown, '| A | B |\n| --- | --- |\n| 1 | 2 |');
  });
});

describe('ADF fences, containers and empty rows (review of PR 4)', () => {
  const codeBlock = (code: string, language?: string) => ({ type: 'codeBlock', attrs: language ? { language } : {}, content: [t(code)] });
  const TAGS = '</td>\n</tr>\n</table>\n<columns>\n<column>\n</column>\n</columns>';

  it('A1: a code block with tag lines in a cell and in a column stays opaque and closed', () => {
    const cell = convert(table({}, tr(th({}, p(t('H'))), th({}, p(t('X')))), tr(td({}, codeBlock(TAGS, 'html')), td({}, p(t('y'))))));
    assert.match(cell.markdown, /^<table data-header-row>/);
    assert.ok(cell.markdown.includes('```html\n</td>\n</tr>\n</table>\n<columns>'), cell.markdown);
    assert.deepEqual(validateBody(cell.markdown), []);
    richBlocks = 0;
    validateBody(cell.markdown);
    assert.equal(richBlocks, 1, 'the tags inside the fence are not blocks');

    const columns = convert(section(column(50, codeBlock(TAGS)), column(50, p(t('B')))));
    assert.deepEqual(validateBody(columns.markdown), []);
    richBlocks = 0;
    validateBody(columns.markdown);
    assert.equal(richBlocks, 1);
  });

  it('A1: the fence is longer than any backtick run inside the code, and always closed', () => {
    const result = convert(table({}, tr(td({}, codeBlock('a\n```\n</td>\n````\nb'))), tr(td({}, p(t('z'))))));
    assert.ok(result.markdown.includes('`````\na\n```\n</td>\n````\nb\n`````'), result.markdown);
    assert.deepEqual(validateBody(result.markdown), []);
    assert.deepEqual(validateBody(convert(codeBlock('plain')).markdown), []);
    assert.equal(convert(codeBlock('~~~\n</td>')).markdown, '```\n~~~\n</td>\n```');
  });

  it('S1: tables and layouts inside a panel, blockquote or list item are never prefixed', () => {
    const rich = table({}, tr(td({ colspan: 2 }, p(t('wide')))), tr(td({}, p(t('a'))), td({}, p(t('b')))));
    const gfm = table({}, tr(th({}, p(t('H')))), tr(td({}, p(t('v')))));
    const cols = section(column(50, p(t('A'))), column(50, p(t('B'))));
    const panel = (...content: unknown[]) => ({ type: 'panel', attrs: { panelType: 'info' }, content });
    const quote = (...content: unknown[]) => ({ type: 'blockquote', content });
    const listed = (...content: unknown[]) => ({ type: 'bulletList', content: [{ type: 'listItem', content }] });

    for (const [name, wrap] of [['panel', panel], ['blockquote', quote], ['list item', listed]] as const) {
      const table1 = convert(wrap(p(t('x')), rich));
      assert.deepEqual(table1.warnings, [`table nested: inside a ${name}, flattened`], name);
      assert.ok(!table1.markdown.includes('<table'), name);
      assert.ok(table1.markdown.includes('| wide |'), table1.markdown);
      const layout1 = convert(wrap(p(t('x')), cols));
      assert.deepEqual(layout1.warnings, [`layout nested: inside a ${name}, columns stacked`], name);
      assert.ok(!layout1.markdown.includes('<column'), name);
      assert.ok(layout1.markdown.includes('A') && layout1.markdown.includes('B'));
      // A table GFM can express is fine there, with no warning.
      assert.deepEqual(convert(wrap(gfm)).warnings, [], name);
    }
    assert.ok(convert(panel(gfm)).markdown.includes('> | H |'));
    // After the container the state is back: the same table is rich again.
    const after = convert(panel(p(t('x'))), rich);
    assert.ok(after.markdown.includes('<table>'));
    assert.deepEqual(validateBody(after.markdown), []);
  });

  it('N1: a row with no cells is dropped with a warning; an empty column is fine', () => {
    const result = convert(table({}, tr(), tr(th({}, p(t('H')))), tr(), tr(td({}, p(t('v'))))));
    assert.equal(result.markdown, '| H |\n| --- |\n| v |');
    assert.deepEqual(result.warnings, ['table empty row dropped: 2']);
    assert.equal(convert(table({}, tr())).markdown, '');
    const emptyColumn = convert(section(column(50, p(t('A'))), column(50)));
    assert.match(emptyColumn.markdown, /<column>\n<\/column>\n<\/columns>$/);
    assert.deepEqual(validateBody(emptyColumn.markdown), []);
  });
});

describe('ADF layouts become columns (contract §1.2, §7.1)', () => {
  it('a 3-column layout with emoji headings', () => {
    const result = convert(
      section(
        column(33.33, heading(3, emoji('1f353', ':strawberry:', '🍓'), t(' Tema 1')), bullets('Uno')),
        column(33.33, heading(3, emoji('1f95d', ':kiwifruit:', '🥝'), t(' Tema 2')), bullets('Dos')),
        column(33.33, heading(3, emoji('atlassian-check_mark', ':check_mark:', ':check_mark:'), t(' Tema 3')), bullets('Tres')),
      ),
    );
    assert.equal(
      result.markdown,
      [
        '<columns>',
        '<column>', '', '### 🍓 Tema 1', '', '- Uno', '', '</column>',
        '<column>', '', '### 🥝 Tema 2', '', '- Dos', '', '</column>',
        '<column>', '', '### ✅ Tema 3', '', '- Tres', '', '</column>',
        '</columns>',
      ].join('\n'),
    );
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(validateBody(result.markdown), []);
  });

  it('widths: 33.33/66.66 -> 33,67; 25/50/25 kept; 50/50 omitted', () => {
    const open = (...widths: number[]) =>
      convert(section(...widths.map((width) => column(width, p(t('x')))))).markdown.split('\n')[0];
    assert.equal(open(33.33, 66.66), '<columns data-widths="33,67">');
    assert.equal(open(25, 50, 25), '<columns data-widths="25,50,25">');
    assert.equal(open(50, 50), '<columns>');
    assert.equal(open(66.66, 33.33), '<columns data-widths="67,33">');
  });

  it('more than 3 columns: the trailing ones are merged into the third, with a warning', () => {
    const result = convert(section(column(25, p(t('A'))), column(25, p(t('B'))), column(25, p(t('C'))), column(25, p(t('D')))));
    assert.deepEqual(result.warnings.map(warningKind), ['layout columns merged']);
    assert.match(result.markdown, /^<columns data-widths="25,25,50">/);
    assert.match(result.markdown, /<column>\n\nC\n\nD\n\n<\/column>/);
    assert.deepEqual(validateBody(result.markdown), []);
  });

  it('a table inside a column is rich; a layout inside a layout or a cell is stacked with a warning', () => {
    const rich = table({}, tr(td({}, p(t('x'))), td({}, p(t('y')))));
    const inside = convert(section(column(50, p(t('Izq'))), column(50, rich)));
    assert.deepEqual(inside.warnings, []);
    assert.match(inside.markdown, /<column>\n\n<table>/);
    assert.deepEqual(validateBody(inside.markdown), []);

    const nested = convert(section(column(50, section(column(50, p(t('A'))), column(50, p(t('B'))))), column(50, p(t('C')))));
    assert.deepEqual(nested.warnings.map(warningKind), ['layout nested']);
    assert.match(nested.markdown, /<column>\n\nA\n\nB\n\n<\/column>/);
    assert.deepEqual(validateBody(nested.markdown), []);

    const inCell = convert(table({}, tr(td({}, section(column(50, p(t('A'))), column(50, p(t('B'))))))));
    assert.deepEqual(inCell.warnings.map(warningKind), ['layout nested']);
    assert.deepEqual(validateBody(inCell.markdown), []);
  });

  it('a one-column layout is just its content', () => {
    assert.equal(convert(section(column(100, p(t('solo'))))).markdown, 'solo');
  });
});

describe('ADF chips and emoji (contract §1.3, §1.4, §1.6)', () => {
  it('date is the UTC day of the timestamp', () => {
    assert.equal(convert(p({ type: 'date', attrs: { timestamp: '1748563140000' } })).markdown, '[2025-05-29](date:2025-05-29)');
    assert.equal(convert(p(t('x '), { type: 'date', attrs: { timestamp: 'nope' } })).markdown, 'x');
    for (const timestamp of [null, '', Number.NaN, 'abc', undefined]) {
      const result = convert(p({ type: 'date', attrs: { timestamp } }));
      assert.equal(result.markdown, '', String(timestamp));
      assert.deepEqual(result.warnings.map(warningKind), ['date invalid']);
    }
    assert.equal(convert(p({ type: 'date', attrs: { timestamp: 'x', text: '5 may' } })).markdown, '5 may');
  });

  it('status: the six colors, unknown goes to neutral, the label loses ] and is cut at 50', () => {
    const status = (text: string, color?: string) => convert(p({ type: 'status', attrs: { text, color } }));
    for (const color of STATUS) assert.equal(status('OK', color).markdown, `[OK](status:${color})`);
    const unknown = status('OK', 'pink');
    assert.equal(unknown.markdown, '[OK](status:neutral)');
    assert.deepEqual(unknown.warnings.map(warningKind), ['status color unknown']);
    assert.equal(status('A]B [C]', 'red').markdown, '[AB C](status:red)');
    assert.equal(status('IN_PROGRESS *now* `x` a|b <c> ~d~ \\e', 'red').markdown, '[INPROGRESS now x ab c d e](status:red)');
    const long = status('x'.repeat(80), 'blue').markdown;
    assert.equal(long, `[${'x'.repeat(50)}](status:blue)`);
    for (const empty of ['   ', '', '[]*_']) {
      const result = status(empty, 'blue');
      assert.equal(result.markdown, '');
      assert.deepEqual(result.warnings, ['status empty']);
    }
    assert.deepEqual(validateBody(long), []);
  });

  it('Atlassian emoji become Unicode; an unmapped one keeps :shortName: and warns', () => {
    const one = (attrs: Record<string, unknown>) => convert(p({ type: 'emoji', attrs }));
    assert.equal(one({ id: 'atlassian-check_mark', shortName: ':check_mark:', text: ':check_mark:' }).markdown, '✅');
    assert.equal(one({ id: 'atlassian-cross_mark', shortName: ':cross_mark:', text: ':cross_mark:' }).markdown, '❌');
    assert.equal(one({ id: 'atlassian-warning', shortName: ':warning:', text: ':warning:' }).markdown, '⚠️');
    assert.equal(one({ id: 'atlassian-thumbs_up', shortName: ':thumbs_up:' }).markdown, '👍');
    assert.equal(one({ id: 'atlassian-question_mark', shortName: ':question_mark:' }).markdown, '❓');
    assert.equal(one({ id: 'atlassian-star_yellow', shortName: ':star_yellow:' }).markdown, '⭐');
    assert.equal(one({ id: 'atlassian-flag_on', shortName: ':flag_on:' }).markdown, '🚩');
    assert.equal(one({ id: 'atlassian-slight_smile', shortName: ':slight_smile:' }).markdown, '🙂');
    const unmapped = one({ id: 'atlassian-no_such_thing', shortName: ':no_such_thing:', text: ':no_such_thing:' });
    assert.equal(unmapped.markdown, ':no_such_thing:');
    assert.deepEqual(unmapped.warnings, ['emoji unmapped: :no_such_thing:']);
    const custom = one({ id: '8f2c0a7e-0000-4000-8000-000000000000', shortName: ':party_parrot:', text: ':party_parrot:' });
    assert.deepEqual(custom.warnings.map(warningKind), ['emoji unmapped']);
    assert.deepEqual(one({ id: '1f4d8', shortName: ':closed_book:' }).warnings, []);
  });

  it('every mapped Atlassian name resolves through its id, its short name and a hyphenated spelling', () => {
    assert.ok(Object.keys(ATLASSIAN_EMOJI).length >= 100);
    for (const [name, char] of Object.entries(ATLASSIAN_EMOJI)) {
      assert.equal(atlassianEmoji(`atlassian-${name}`), char, name);
      assert.equal(atlassianEmoji(`:${name}:`), char, name);
    }
    assert.equal(atlassianEmoji('Check-Mark'), '✅');
    assert.equal(atlassianEmoji('constructor'), undefined);
  });
});

describe('Palette (contract §1.5)', () => {
  it('known Atlassian colors map exactly', () => {
    const cases: Record<string, string> = {
      '#deebff': 'blue-light', '#b3d4ff': 'blue-medium', '#4c9aff': 'blue-strong',
      '#ffebe6': 'red-light', '#ffbdad': 'red-medium', '#ff8f73': 'red-strong',
      '#fffae6': 'yellow-light', '#fff0b3': 'yellow-medium', '#ffc400': 'yellow-strong',
      '#e3fcef': 'green-light', '#abf5d1': 'green-medium', '#57d9a3': 'green-strong',
      '#e6fcff': 'teal-light', '#b3f5ff': 'teal-medium',
      '#eae6ff': 'purple-light', '#c0b6f2': 'purple-medium', '#998dd9': 'purple-strong',
      '#f4f5f7': 'gray-light', '#b3bac5': 'gray-medium',
      '#000000': 'black', '#DEEBFF': 'blue-light',
    };
    for (const [hex, name] of Object.entries(cases)) assert.deepEqual(paletteOf(hex), { name }, hex);
  });

  it('white, transparent and nothing mean no color; var() uses its hex fallback', () => {
    for (const value of ['#ffffff', '#FFF', 'transparent', 'white', '', undefined, null, 'var(--ds-surface, #ffffff)', 'rgba(0,0,0,0)', '#fcfcfc']) {
      assert.deepEqual(paletteOf(value), {}, String(value));
    }
    assert.deepEqual(paletteOf('var(--ds-background-accent-blue-subtler, #deebff)'), { name: 'blue-light' });
    assert.deepEqual(paletteOf('var(--ds-background-neutral, #000000)'), { name: 'black' });
    assert.deepEqual(paletteOf('rgb(222, 235, 255)'), { name: 'blue-light' });
  });

  it('any other color goes to the nearest palette name and is flagged', () => {
    const near = paletteOf('#fbddcd');
    assert.equal(near.name, 'orange-light');
    assert.equal(near.approximated, true);
    assert.equal(paletteOf('#c00000').name, 'red-strong');
    assert.equal(paletteOf('#d9d9d9').name, 'gray-light');
    assert.ok(paletteOf('#0b0b0b').name === 'black' && paletteOf('#0b0b0b').approximated);
    for (const hex of ['#12ab34', '#fedcba', '#808080', '#123456']) assert.ok(COLORS.has(paletteOf(hex).name ?? ''), hex);
  });

  it('an unreadable value is flagged and gets no color', () => {
    assert.deepEqual(paletteOf('var(--ds-surface)'), { unrecognized: true });
    assert.deepEqual(paletteOf('papayawhip'), { unrecognized: true });
    assert.deepEqual(paletteOf(42), {});
  });

  it('the converter reports a color that cannot be read', () => {
    const result = convert(table({}, tr(td({ background: 'papayawhip' }, p(t('x')))), tr(td({}, p(t('y'))))));
    assert.deepEqual(result.warnings.map(warningKind), ['color unrecognized']);
    assert.ok(!result.markdown.includes('data-bg'));
  });
});

describe('Label names (contract §2)', () => {
  it('lowercases, folds accents and replaces other characters with a hyphen', () => {
    assert.equal(normalizeLabel('Revisión Legal'), 'revision-legal');
    assert.equal(normalizeLabel('how_to.v2'), 'how_to.v2');
    assert.equal(normalizeLabel('--Docs / API--'), 'docs-api');
    assert.equal(normalizeLabel('€€'), undefined);
    assert.equal(normalizeLabel('a'.repeat(150))?.length, 100);
  });

  it('de-duplicates, keeps the order, caps at 50 and warns about what it drops', () => {
    const result = normalizeLabels(['B', 'a', 'b', '???']);
    assert.deepEqual(result.labels, ['b', 'a']);
    assert.equal(result.warnings.length, 1);
    const many = normalizeLabels(Array.from({ length: 60 }, (_, i) => `l${i}`));
    assert.equal(many.labels.length, 50);
    assert.equal(many.warnings.length, 10);
  });

  it('reads the label names from the shapes an API may answer', () => {
    assert.deepEqual(labelNamesOf(['a', 'b']), ['a', 'b']);
    assert.deepEqual(labelNamesOf([{ name: 'a' }, { name: '' }]), ['a']);
    assert.deepEqual(labelNamesOf({ labels: ['a'] }), ['a']);
    assert.deepEqual(labelNamesOf({ labels: [{ name: 'a' }] }), ['a']);
    assert.deepEqual(labelNamesOf(null), []);
  });
});

// ------------------------------------------------------------ batch 2 (§4) ----

const ctx2: AdfContext = { ...ctx, attachments: new Map([['file-1', { sourceId: 'att1', name: 'diagram.png' }]]) };
const convert2 = (...nodes: unknown[]) => adfToMarkdown(doc(...nodes), ctx2);
const TOKEN = /attachment:[0-9a-f-]{36}/;
const single = (attrs: Record<string, unknown>, ...rest: unknown[]) => ({
  type: 'mediaSingle',
  attrs,
  content: [{ type: 'media', attrs: { id: 'file-1', type: 'file', collection: 'contentId-5', width: 900, height: 600 } }, ...rest],
});
const caption = (...content: unknown[]) => ({ type: 'caption', content });
const colored = (text: string, type: string, color: string) => ({ type: 'text', text, marks: [{ type, attrs: { color } }] });
const ext = (type: string, key: string, params: Record<string, string> = {}) => ({
  type,
  attrs: { extensionType: 'com.atlassian.confluence.macro.core', extensionKey: key, parameters: { macroParams: Object.fromEntries(Object.entries(params).map(([k, value]) => [k, { value }])) } },
});
const expandOf = (title: string, ...content: unknown[]) => ({ type: 'expand', attrs: { title }, content });
const panelOf = (attrs: Record<string, unknown>, ...content: unknown[]) => ({ type: 'panel', attrs, content });
const cardAttrs = (url: string, name?: string) => ({ url, ...(name ? { data: { name } } : {}) });

describe('ADF figures (contract §1.1, §4)', () => {
  it('pixel width, layout and caption', () => {
    const result = convert2(single({ layout: 'align-start', width: 480, widthType: 'pixel' }, caption(t('Pie con '), t('negrita', 'strong'))));
    const lines = result.markdown.split('\n');
    assert.equal(lines[0], '<figure data-width="480" data-align="start">');
    assert.match(lines[2], new RegExp(`^!\\[diagram.png\\]\\(${TOKEN.source}\\)$`));
    assert.equal(lines[4], 'Pie con **negrita**');
    assert.equal(lines[6], '</figure>');
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(validateBody(result.markdown), []);
  });

  it('percent width when the type is not pixel; wide layouts carry no size', () => {
    assert.match(convert2(single({ layout: 'center', width: 50 }, caption(t('x')))).markdown, /^<figure data-percent="50">/);
    assert.match(convert2(single({ layout: 'center', width: 33.4 })).markdown, /^<figure data-percent="33">/);
    assert.match(convert2(single({ layout: 'wrap-right', width: 40 })).markdown, /^<figure data-percent="40" data-align="wrap-end">/);
    assert.match(convert2(single({ layout: 'wrap-left', width: 40, widthType: 'percentage' })).markdown, /data-align="wrap-start"/);
    assert.match(convert2(single({ layout: 'wide', width: 70, widthType: 'pixel' })).markdown, /^<figure data-align="wide">/);
    assert.match(convert2(single({ layout: 'full-width', width: 100 })).markdown, /^<figure data-align="full">/);
    assert.match(convert2(single({ layout: 'align-end', width: 100 })).markdown, /^<figure data-align="end">/);
    assert.match(convert2(single({ layout: 'center', width: 5000, widthType: 'pixel' })).markdown, /data-width="4000"/);
    assert.match(convert2(single({ layout: 'center', width: 3, widthType: 'pixel' })).markdown, /data-width="40"/);
  });

  it('a plain centered image with nothing to say stays a bare image; a caption alone makes a figure', () => {
    assert.match(convert2(single({ layout: 'center' })).markdown, /^!\[diagram.png\]/);
    const withCaption = convert2(single({ layout: 'center' }, caption(t('Solo pie'))));
    assert.match(withCaption.markdown, /^<figure>\n\n!\[/);
    assert.deepEqual(validateBody(withCaption.markdown), []);
  });

  it('a missing file stays text, and a caption line cannot forge a tag or a list', () => {
    const missing = adfToMarkdown(doc({ type: 'mediaSingle', attrs: { layout: 'wide' }, content: [{ type: 'media', attrs: { id: 'nope', alt: 'x.png' } }] }), ctx2);
    assert.ok(!missing.markdown.includes('<figure'));
    assert.deepEqual(missing.warnings.map(warningKind), ['file not available']);
    const forged = convert2(single({ layout: 'wide' }, caption(t('</figure> - item'), { type: 'hardBreak' }, t('# x'))));
    assert.deepEqual(validateBody(forged.markdown), []);
    assert.equal(forged.markdown.match(/<\/figure>/g)?.length, 1);
  });

  it('is fine in columns, cells and expands; in a panel or list it drops to a bare image with a warning', () => {
    const fig = single({ layout: 'wide' });
    const cols = convert2(section(column(50, fig), column(50, p(t('B')))));
    assert.match(cols.markdown, /<column>\n\n<figure data-align="wide">/);
    assert.deepEqual(validateBody(cols.markdown), []);
    const cell = convert2(table({}, tr(td({}, fig), td({}, p(t('b')))), tr(td({}, p(t('c'))), td({}, p(t('d'))))));
    assert.match(cell.markdown, /<td>\n\n<figure/);
    assert.deepEqual(validateBody(cell.markdown), []);
    assert.deepEqual(validateBody(convert2(expandOf('E', fig)).markdown), []);
    const inPanel = convert2(panelOf({ panelType: 'info' }, fig));
    assert.ok(!inPanel.markdown.includes('<figure'));
    assert.deepEqual(inPanel.warnings.map(warningKind), ['figure nested']);
    const inList = convert2({ type: 'bulletList', content: [{ type: 'listItem', content: [fig] }] });
    assert.ok(!inList.markdown.includes('<figure'));
  });

  it('in a comment the file stays text', () => {
    const result = adfToMarkdown(doc(single({ layout: 'wide' })), ctx2, 'comment');
    assert.ok(!result.markdown.includes('<figure'));
  });
});

describe('ADF text color, highlight and underline (contract §1.2, §4)', () => {
  it('the Atlassian colors from the scan map exactly, with no warning', () => {
    const cases: [string, string, string][] = [
      ['textColor', '#0747a6', '<span data-color="blue-strong">x</span>'],
      ['textColor', '#97a0af', '<span data-color="gray-medium">x</span>'],
      ['textColor', '#ff5630', '<span data-color="red-strong">x</span>'],
      ['textColor', '#bf2600', '<span data-color="red-strong">x</span>'],
      ['textColor', '#4c9aff', '<span data-color="blue-medium">x</span>'],
      ['textColor', '#36b37e', '<span data-color="green-medium">x</span>'],
      ['backgroundColor', '#fdd0ec', '<mark data-color="red-light">x</mark>'],
      ['backgroundColor', '#fedec8', '<mark data-color="orange-light">x</mark>'],
      ['backgroundColor', '#c6edfb', '<mark data-color="teal-light">x</mark>'],
      ['backgroundColor', '#d3f1a7', '<mark data-color="green-light">x</mark>'],
      ['backgroundColor', '#f8e6a0', '<mark data-color="yellow-light">x</mark>'],
    ];
    for (const [mark, color, expected] of cases) {
      const result = convert2(p(colored('x', mark, color)));
      assert.equal(result.markdown, expected, color);
      assert.deepEqual(result.warnings, [], color);
      assert.deepEqual(validateBody(result.markdown), [], color);
    }
  });

  it('the default text color and a white highlight write nothing', () => {
    assert.equal(convert2(p(colored('x', 'textColor', '#172b4d'))).markdown, 'x');
    assert.equal(convert2(p(colored('x', 'backgroundColor', '#ffffff'))).markdown, 'x');
    assert.deepEqual(convert2(p(colored('x', 'textColor', '#172b4d'))).warnings, []);
  });

  it('var(--ds-…) uses its fallback hex; without one the hue in the token name is used', () => {
    assert.equal(convert2(p(colored('x', 'textColor', 'var(--ds-text-accent-blue, #0747a6)'))).markdown, '<span data-color="blue-strong">x</span>');
    const token = convert2(p(colored('x', 'backgroundColor', 'var(--ds-background-accent-green-subtler)')));
    assert.equal(token.markdown, '<mark data-color="green-light">x</mark>');
    assert.deepEqual(token.warnings.map(warningKind), ['color approximated']);
    assert.deepEqual(convert2(p(colored('x', 'textColor', 'var(--ds-surface)'))).warnings.map(warningKind), ['color unrecognized']);
  });

  it('any other color goes to the nearest allowed name with a warning; only allowed names are ever written', () => {
    for (const hex of ['#12ab34', '#fedcba', '#808080', '#123456', '#ff00ff', '#c8c8c8', '#0b0b0b']) {
      const text = convert2(p(colored('x', 'textColor', hex)));
      const high = convert2(p(colored('x', 'backgroundColor', hex)));
      assert.deepEqual(validateBody(text.markdown), [], hex);
      assert.deepEqual(validateBody(high.markdown), [], hex);
      assert.deepEqual(text.warnings.map(warningKind), ['color approximated'], hex);
      assert.deepEqual(high.warnings.map(warningKind), hex === '#0b0b0b' ? ['color dropped'] : ['color approximated'], hex);
    }
    assert.equal(textColorOf('#ffffff').dropped, true);
    assert.equal(highlightOf('#000000').dropped, true);
    assert.deepEqual(highlightOf('transparent'), {});
  });

  it('underline, color and highlight nest, each once, around links, outside the spaces', () => {
    const result = convert2(
      p(
        t('a '),
        { type: 'text', text: 'enlace', marks: [{ type: 'link', attrs: { href: 'https://example.com/' } }, { type: 'underline' }, { type: 'textColor', attrs: { color: '#ff5630' } }, { type: 'backgroundColor', attrs: { color: '#fffae6' } }, { type: 'strong' }] },
        t(' b'),
      ),
    );
    assert.equal(result.markdown, 'a <mark data-color="yellow-light"><span data-color="red-strong"><u>[**enlace**](https://example.com/)</u></span></mark> b');
    assert.deepEqual(validateBody(result.markdown), []);
    assert.equal(convert2(p(t('code', 'underline'), t(' '), { type: 'text', text: 'c', marks: [{ type: 'code' }, { type: 'underline' }] })).markdown, '<u>code</u> <u>`c`</u>');
  });

  it('user text cannot forge the tags', () => {
    const result = convert2(p(colored('</span><u>x</u>', 'textColor', '#ff5630')));
    assert.equal(result.markdown, '<span data-color="red-strong">\\</span\\>\\<u\\>x\\</u\\></span>');
    assert.deepEqual(validateBody(result.markdown), []);
  });

  it('the palettes hold the contract sets', () => {
    assert.ok(TEXT_COLOR_NAMES.every((name) => /-(strong|medium)$|^gray-|^black$/.test(name)));
    assert.ok(HIGHLIGHT_NAMES.every((name) => /-light$|^gray-medium$/.test(name)));
    assert.ok(TEXT_COLOR_NAMES.includes('gray-light') && HIGHLIGHT_NAMES.includes('gray-medium'));
  });
});

describe('ADF block alignment and indentation (contract §1.3, §4)', () => {
  const marked = (node: Record<string, unknown>, ...marks: unknown[]) => ({ ...node, marks });
  const align = (value: string) => ({ type: 'alignment', attrs: { align: value } });
  const indent = (level: number) => ({ type: 'indentation', attrs: { level } });

  it('a centered paragraph and an indented heading', () => {
    const result = convert2(marked(p(t('Centrado')), align('center')), marked(heading(2, t('Titulo')), indent(2), align('end')));
    assert.equal(result.markdown, '<block data-align="center">\n\nCentrado\n\n</block>\n\n<block data-align="end" data-indent="2">\n\n## Titulo\n\n</block>');
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(validateBody(result.markdown), []);
    assert.equal(convert2(marked(p(t('x')), indent(9))).markdown.split('\n')[0], '<block data-indent="6">');
  });

  it('start alignment, level 0 and empty paragraphs write nothing', () => {
    assert.equal(convert2(marked(p(t('x')), align('start'))).markdown, 'x');
    assert.equal(convert2(marked(p(t('x')), indent(0))).markdown, 'x');
    assert.equal(convert2(marked(p(), align('center'))).markdown, '');
  });

  it('works in cells, columns and expands; in a panel or list it is dropped with a warning', () => {
    const para = marked(p(t('x')), align('center'));
    const cell = convert2(table({}, tr(td({}, para), td({}, p(t('b')))), tr(td({}, p(t('c'))), td({}, p(t('d'))))));
    assert.match(cell.markdown, /<td>\n\n<block data-align="center">/);
    assert.deepEqual(validateBody(cell.markdown), []);
    assert.deepEqual(validateBody(convert2(section(column(50, para), column(50, p(t('B'))))).markdown), []);
    assert.deepEqual(validateBody(convert2(expandOf('E', para)).markdown), []);
    const inPanel = convert2(panelOf({ panelType: 'info' }, para));
    assert.equal(inPanel.markdown, '> [!INFO]\n> x');
    assert.deepEqual(inPanel.warnings.map(warningKind), ['block format dropped']);
    const gfm = convert2(table({}, tr(th({}, p(t('H')))), tr(td({}, marked(p(t('x')), indent(1))))));
    assert.match(gfm.markdown, /<table/, 'a cell with a block format makes the table rich');
    assert.deepEqual(validateBody(gfm.markdown), []);
  });
});

describe('ADF macros toc, children, pagetree and contentbylabel (contract §1.4, §4)', () => {
  it('toc with and without maxLevel, as extension, bodiedExtension and inside a paragraph', () => {
    assert.equal(convert2(ext('extension', 'toc')).markdown, '<toc>\n</toc>');
    assert.equal(convert2(ext('extension', 'toc', { maxLevel: '2' })).markdown, '<toc data-max-level="2">\n</toc>');
    assert.equal(convert2(ext('extension', 'toc', { maxLevel: '9' })).markdown, '<toc data-max-level="6">\n</toc>');
    const bodied = { ...ext('bodiedExtension', 'toc'), content: [p(t('ignored'))] };
    assert.equal(convert2(bodied).markdown, '<toc>\n</toc>');
    const inline = convert2(p(t('antes '), ext('inlineExtension', 'toc', { maxLevel: '3' }), t(' despues')));
    assert.equal(inline.markdown, 'antes\n\n<toc data-max-level="3">\n</toc>\n\ndespues');
    assert.deepEqual(inline.warnings, []);
    assert.deepEqual(validateBody(inline.markdown), []);
  });

  it('children and pagetree: depth, all and the defaults', () => {
    assert.equal(convert2(ext('extension', 'children')).markdown, '<children>\n</children>');
    assert.equal(convert2(ext('extension', 'children', { depth: '2' })).markdown, '<children data-depth="2">\n</children>');
    assert.equal(convert2(ext('extension', 'children', { depth: '8' })).markdown, '<children data-depth="3">\n</children>');
    assert.equal(convert2(ext('extension', 'children', { all: 'true', depth: '1' })).markdown, '<children data-depth="3">\n</children>');
    assert.equal(convert2(p(ext('inlineExtension', 'pagetree', { root: '@self' }))).markdown, '<children data-depth="3">\n</children>');
    assert.equal(convert2(p(ext('inlineExtension', 'pagetree'))).warnings.length, 0);
    assert.deepEqual(convert2(ext('extension', 'pagetree', { root: '@home' })).warnings.map(warningKind), ['macro pagetree']);
  });

  it('contentbylabel: labels, max, cql, normalization and the 10-label cap', () => {
    assert.equal(convert2(ext('extension', 'contentbylabel', { labels: 'backend, ArgoCD', max: '20' })).markdown, '<pages-by-label data-labels="backend,argocd" data-limit="20">\n</pages-by-label>');
    assert.equal(convert2(ext('extension', 'contentbylabel', { labels: 'a', max: '10' })).markdown, '<pages-by-label data-labels="a">\n</pages-by-label>');
    assert.match(convert2(ext('extension', 'contentbylabel', { labels: 'a', max: '500' })).markdown, /data-limit="50"/);
    assert.match(convert2(ext('extension', 'contentbylabel', { cql: 'label = "backend" and label in ("x","y")' })).markdown, /data-labels="backend,x,y"/);
    const odd = convert2(ext('extension', 'contentbylabel', { labels: 'how_to,v2.1' }));
    assert.match(odd.markdown, /data-labels="how_to,v2.1"/);
    assert.deepEqual(odd.warnings, []);
    assert.deepEqual(validateBody(odd.markdown), []);
    const many = convert2(ext('extension', 'contentbylabel', { labels: Array.from({ length: 12 }, (_, i) => `l${i}`).join(',') }));
    assert.equal(/data-labels="([^"]*)"/.exec(many.markdown)?.[1].split(',').length, 10);
    assert.deepEqual(validateBody(many.markdown), []);
    const none = convert2(ext('extension', 'contentbylabel'));
    assert.equal(none.markdown, '');
    assert.equal(none.warnings.length, 1);
  });

  it('works in columns and expands; in a table cell or a panel it becomes a text note with a warning', () => {
    const toc = ext('extension', 'toc');
    assert.deepEqual(validateBody(convert2(section(column(50, toc), column(50, p(t('B'))))).markdown), []);
    assert.deepEqual(validateBody(convert2(expandOf('E', toc)).markdown), []);
    const cell = convert2(table({}, tr(td({}, toc), td({}, p(t('b')))), tr(td({}, p(t('c'))), td({}, p(t('d'))))));
    assert.ok(!cell.markdown.includes('<toc'));
    assert.match(cell.markdown, /\*Tabla de contenidos\*/);
    assert.deepEqual(cell.warnings.map(warningKind), ['macro toc nested']);
    assert.deepEqual(validateBody(cell.markdown), []);
    const panel = convert2(panelOf({ panelType: 'note' }, ext('extension', 'children')));
    assert.equal(panel.markdown, '> [!NOTE]\n> *Páginas hijas*');
    const inCellExpand = convert2(table({}, tr(td({}, expandOf('E', toc)), td({}, p(t('b')))), tr(td({}, p(t('c'))), td({}, p(t('d'))))));
    assert.ok(!inCellExpand.markdown.includes('<toc'));
    assert.deepEqual(validateBody(inCellExpand.markdown), []);
  });

  it('a macro inside a heading is dropped, other macros still warn as before', () => {
    const result = convert2(heading(2, t('Titulo '), ext('inlineExtension', 'toc')));
    assert.equal(result.markdown, '## Titulo');
    assert.deepEqual(result.warnings.map(warningKind), ['macro toc']);
    assert.deepEqual(convert2(ext('extension', 'blog-posts')).warnings, ['macro blog-posts']);
  });
});

describe('ADF expand becomes details (contract §1.5, §4)', () => {
  it('expand at the top level, in a column and in a table cell', () => {
    const result = convert2(expandOf('Ver los pasos', p(t('uno')), { type: 'bulletList', content: [{ type: 'listItem', content: [p(t('a'))] }] }));
    assert.equal(result.markdown, '<details>\n<summary>Ver los pasos</summary>\n\nuno\n\n- a\n\n</details>');
    assert.deepEqual(validateBody(result.markdown), []);
    assert.deepEqual(validateBody(convert2(section(column(50, expandOf('E', p(t('x')))), column(50, p(t('B'))))).markdown), []);
    const cell = convert2(table({}, tr(td({}, { type: 'nestedExpand', attrs: { title: 'N' }, content: [p(t('x'))] }), td({}, p(t('b')))), tr(td({}, p(t('c'))), td({}, p(t('d'))))));
    assert.match(cell.markdown, /<details>\n<summary>N<\/summary>/);
    assert.deepEqual(validateBody(cell.markdown), []);
  });

  it('the summary is one line of plain text, kept literal, up to 200 characters; an empty one stays empty', () => {
    assert.match(convert2(expandOf('a </summary>\n<b>', p(t('x')))).markdown, /^<details>\n<summary>a \/summary b<\/summary>/);
    assert.match(convert2(expandOf('x'.repeat(300), p(t('x')))).markdown, new RegExp(`<summary>${'x'.repeat(200)}</summary>`));
    assert.match(convert2(expandOf('  ', p(t('x')))).markdown, /^<details>\n<summary><\/summary>\n\nx/);
    assert.match(convert2(expandOf('Usar **negrita** &amp; [x]', p(t('x')))).markdown, /<summary>Usar \*\*negrita\*\* &amp; \[x\]<\/summary>/);
    assert.deepEqual(validateBody(convert2(expandOf('<u>', p(t('x')))).markdown), []);
  });

  it('a nested expand is flattened with a warning', () => {
    const result = convert2(expandOf('Fuera', p(t('a')), { type: 'nestedExpand', attrs: { title: 'Dentro' }, content: [p(t('b'))] }));
    assert.equal(result.markdown, '<details>\n<summary>Fuera</summary>\n\na\n\n**Dentro**\n\nb\n\n</details>');
    assert.deepEqual(result.warnings, ['expand nested: inside an expand, flattened']);
    assert.deepEqual(validateBody(result.markdown), []);
  });

  it('a rich table or columns inside an expand are flattened with a warning', () => {
    const rich = table({}, tr(td({ colspan: 2 }, p(t('wide')))), tr(td({}, p(t('a'))), td({}, p(t('b')))));
    const inTable = convert2(expandOf('E', p(t('x')), rich));
    assert.deepEqual(inTable.warnings, ['table nested: inside an expand, flattened']);
    assert.ok(!inTable.markdown.includes('<table'));
    assert.deepEqual(validateBody(inTable.markdown), []);
    const inColumns = convert2(expandOf('E', section(column(50, p(t('A'))), column(50, p(t('B'))))));
    assert.deepEqual(inColumns.warnings, ['layout nested: inside an expand, columns stacked']);
    assert.ok(!inColumns.markdown.includes('<column'));
    assert.deepEqual(validateBody(inColumns.markdown), []);
    assert.ok(convert2(expandOf('E', p(t('x'))), rich).markdown.includes('<table>'));
  });

  it('in a panel it keeps the old bold title, with a warning; an empty expand is a details with no content', () => {
    const inPanel = convert2(panelOf({ panelType: 'info' }, expandOf('T', p(t('x')))));
    assert.equal(inPanel.markdown, '> [!INFO]\n> **T**\n>\n> x');
    assert.deepEqual(inPanel.warnings.map(warningKind), ['expand nested']);
    const empty = convert2(expandOf('Solo', p()));
    assert.equal(empty.markdown, '<details>\n<summary>Solo</summary>\n</details>');
    assert.deepEqual(validateBody(empty.markdown), []);
    const flat = convert2(
      table({}, tr(th({}, p(t('H')))), tr(td({}, expandOf('T', p(t('x')))))),
      table({}, tr(td({}, table({}, tr(td({}, expandOf('T', p(t('y')))))))), tr(td({}, p(t('z'))))),
    );
    assert.deepEqual(validateBody(flat.markdown), []);
  });
});

describe('ADF cards and embeds (contract §1.6, §4)', () => {
  it('inlineCard becomes a card with its title; a Jira key and a Confluence page keep the old behaviour', () => {
    const url = 'https://gitlab.com/group/repo/-/merge_requests/12';
    const result = convert2(p(t('Ver '), { type: 'inlineCard', attrs: cardAttrs(url, 'Fix [the] bug') }, t(' y '), { type: 'inlineCard', attrs: cardAttrs('https://example.com/a(b)') }));
    assert.equal(result.markdown, `Ver [Fix the bug](card:${url}) y [](card:https://example.com/a%28b%29)`);
    assert.deepEqual(validateBody(result.markdown), []);
    const page = convert2(p({ type: 'inlineCard', attrs: { url: 'https://x.atlassian.net/wiki/spaces/ENG/pages/100/Runbook' } }));
    assert.match(page.markdown, /^\[Runbook\]\(\/sophia\/spaces\/ENGX\/pages\/[0-9a-f-]+\)$/);
    assert.equal(convert2(p({ type: 'inlineCard', attrs: { url: 'https://x.atlassian.net/browse/ZZ-3' } })).markdown, 'ZZ-3');
    const other = convert2(p({ type: 'inlineCard', attrs: { url: 'https://x.atlassian.net/wiki/spaces/ENG/overview' } }));
    assert.match(other.markdown, /^\[\]\(card:https:\/\/x.atlassian.net\/wiki\/spaces\/ENG\/overview\)$/);
  });

  it('blockCard is a card alone in its paragraph and embedCard an embed; a bad scheme stays text', () => {
    const url = 'https://www.youtube.com/watch?v=abc';
    const result = convert2(p(t('antes')), { type: 'blockCard', attrs: { url, data: { name: 'Video' } } }, { type: 'embedCard', attrs: { url, layout: 'center', width: 100 } });
    assert.equal(result.markdown, `antes\n\n[Video](card:${url})\n\n[](embed:${url})`);
    assert.deepEqual(validateBody(result.markdown), []);
    const bad = convert2({ type: 'blockCard', attrs: { url: 'javascript:alert(1)' } });
    assert.ok(!bad.markdown.includes('card:'));
    assert.deepEqual(bad.warnings.map(warningKind), ['link scheme']);
    assert.equal(convert2({ type: 'embedCard', attrs: {} }).markdown, '');
  });

  it('a title cannot break out of the link, and a data.url is read', () => {
    const result = convert2({ type: 'blockCard', attrs: { data: { url: 'https://example.com/x', name: 'a](card:https://evil.example) <b>*x*' } } });
    assert.deepEqual(validateBody(result.markdown), []);
    assert.equal(result.markdown.match(/\]\(card:/g)?.length, 1, result.markdown);
  });
});

describe('ADF custom panels (contract §1.7, §4)', () => {
  it('panelColor and panelIconText become bg and icon', () => {
    const result = convert2(panelOf({ panelType: 'custom', panelColor: '#e3fcef', panelIcon: ':strawberry:', panelIconId: '1f353', panelIconText: '🍓' }, p(t('Contenido'))));
    assert.equal(result.markdown, '> [!PANEL bg=green-light icon=🍓]\n> Contenido');
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(validateBody(result.markdown), []);
  });

  it('the icon falls back to the hex id and the short name; a color alone or an icon alone is fine', () => {
    assert.equal(convert2(panelOf({ panelType: 'custom', panelColor: '#deebff', panelIconId: '1f353' }, p(t('x')))).markdown, '> [!PANEL bg=blue-light icon=🍓]\n> x');
    assert.equal(convert2(panelOf({ panelType: 'custom', panelIcon: ':check_mark:' }, p(t('x')))).markdown, '> [!PANEL icon=✅]\n> x');
    assert.equal(convert2(panelOf({ panelType: 'custom', panelColor: '#ffebe6' }, p(t('x')))).markdown, '> [!PANEL bg=red-light]\n> x');
  });

  it('an approximated color warns; an unmapped icon is dropped with a warning; a bare custom panel stays a PANEL', () => {
    const approx = convert2(panelOf({ panelType: 'custom', panelColor: '#3cb371' }, p(t('x'))));
    assert.match(approx.markdown, /^> \[!PANEL bg=green-(light|medium|strong)\]/);
    assert.deepEqual(approx.warnings.map(warningKind), ['color approximated']);
    const icon = convert2(panelOf({ panelType: 'custom', panelColor: '#e3fcef', panelIcon: ':no_such:' }, p(t('x'))));
    assert.equal(icon.markdown, '> [!PANEL bg=green-light]\n> x');
    assert.deepEqual(icon.warnings.map(warningKind), ['panel icon unmapped']);
    assert.equal(convert2(panelOf({ panelType: 'custom' }, p(t('x')))).markdown, '> [!PANEL]\n> x');
    assert.equal(convert2(panelOf({ panelType: 'warning' }, p(t('x')))).markdown, '> [!WARNING]\n> x');
  });
});

// ------------------------------------------------ batch 2 reference parser ----
// A small reader of the batch-2 grammar (contract §1 and the amendments B1-B19): it tells, for a body,
// which rich blocks, inline marks, cards, embeds and panels are recognised, so the shared fixtures
// (cases-2.json) can be checked outcome by outcome. It is test code, not part of the package.

type Where = 'top' | 'column' | 'cell' | 'details';
type Item = Record<string, unknown>;
interface Parsed {
  rejected: boolean;
  blocks: Item[];
  u: string[];
  span: { text: string; color: string }[];
  mark: { text: string; color: string }[];
  cards: Item[];
  embeds: Item[];
  panels: Item[];
}
class Fail extends Error {}

const emptyParsed = (): Parsed => ({ rejected: false, blocks: [], u: [], span: [], mark: [], cards: [], embeds: [], panels: [] });
function mergeParsed(into: Parsed, from: Parsed): void {
  into.rejected ||= from.rejected;
  into.blocks.push(...from.blocks);
  into.u.push(...from.u);
  into.span.push(...from.span);
  into.mark.push(...from.mark);
  into.cards.push(...from.cards);
  into.embeds.push(...from.embeds);
  into.panels.push(...from.panels);
}

const RICH_TAG = /^<(figure|block|details|toc|children|pages-by-label|recent-pages|contributors|table|columns)\b/;
const LABEL_NAME = /^[a-z0-9][a-z0-9._-]*$/;
const ALIGNS = ['center', 'start', 'end', 'wide', 'full', 'wrap-start', 'wrap-end'];
const ICON_HOSTS: [string, string[]][] = [
  ['gitlab', ['gitlab.com']], ['github', ['github.com']], ['figma', ['figma.com']], ['sharepoint', ['sharepoint.com', 'onedrive.live.com', '1drv.ms']],
  ['google-docs', ['docs.google.com', 'drive.google.com']], ['youtube', ['youtube.com', 'youtu.be']], ['atlassian', ['atlassian.net', 'atlassian.com']],
  ['miro', ['miro.com']], ['mermaid', ['mermaid.live', 'mermaid.ink']], ['kubernetes', ['kubernetes.io']],
];

const hostIcon = (host: string): string => ICON_HOSTS.find(([, hosts]) => hosts.some((h) => host === h || host.endsWith(`.${h}`)))?.[0] ?? 'link';

function embedRender(url: string): { render: string; embedHost?: string } {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { render: 'block-card' };
  }
  const host = u.hostname;
  const path = u.pathname;
  const yt = /^[A-Za-z0-9_-]{11}$/;
  if (['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(host)) {
    const id = path === '/watch' ? u.searchParams.get('v') : /^\/(?:embed|shorts)\/([^/]+)$/.exec(path)?.[1];
    if (id && yt.test(id)) return { render: 'youtube', embedHost: 'www.youtube-nocookie.com' };
  }
  if (host === 'youtu.be' && yt.test(path.slice(1))) return { render: 'youtube', embedHost: 'www.youtube-nocookie.com' };
  if (['figma.com', 'www.figma.com'].includes(host) && /^\/(?:file|design|proto|board)\/[^/]+/.test(path)) return { render: 'figma', embedHost: 'embed.figma.com' };
  if (['loom.com', 'www.loom.com'].includes(host) && /^\/(?:share|embed)\/[0-9a-f]{32}$/.test(path)) return { render: 'loom', embedHost: 'www.loom.com' };
  return { render: 'block-card' };
}

const flatten = (text: string): string =>
  text
    .replace(/!?\[((?:[^\]\\]|\\.)*)\]\([^)]*\)/g, '$1')
    .replace(/\\(.)/g, '$1')
    .replace(/\*\*|__|~~|`|\*/g, '');

/** Hides code spans (same length) so no tag or card inside them is read. */
const maskCode = (text: string): string => text.replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (match) => '\u0000'.repeat(match.length));

function readAttrs(line: string, name: string, allowed: string[]): Map<string, string> | null {
  const head = new RegExp(`^<${name}((?: [a-z-]+="[a-z0-9._,-]*")*)>$`).exec(line);
  if (!head) return null;
  const attrs = new Map<string, string>();
  for (const match of head[1].matchAll(/ ([a-z-]+)="([^"]*)"/g)) {
    if (!allowed.includes(match[1]) || attrs.has(match[1]) || match[2] === '') return null;
    attrs.set(match[1], match[2]);
  }
  return attrs;
}

const intIn = (value: string | undefined, min: number, max: number): number | null | undefined => {
  if (value === undefined) return null;
  if (!/^[1-9]\d*$/.test(value)) return undefined;
  const n = int(value);
  return n >= min && n <= max ? n : undefined;
};

/** Index of the line holding the closing tag that matches the opener at `start` (nested same-name tags counted; fences skipped). -1 when there is none. */
function findClose(lines: string[], start: number, name: string): number {
  let depth = 0;
  let fence: Fence = null;
  for (let j = start; j < lines.length; j++) {
    const was = fence;
    fence = nextFence(fence, lines[j]);
    if (was !== null || fence !== null) continue;
    if (lines[j].startsWith(`<${name}`) && /^<[a-z-]+[ >]/.test(lines[j])) depth++;
    else if (lines[j] === `</${name}>`) {
      depth--;
      if (depth === 0) return j;
    }
  }
  return -1;
}

const PANEL_KINDS = ['info', 'note', 'success', 'warning', 'error'];

function panelMarker(text: string): { kind: string; bg?: string; icon?: string | null; rest: string } | null {
  const standard = /^\[!(INFO|NOTE|SUCCESS|WARNING|ERROR)\]/.exec(text);
  if (standard) return { kind: standard[1].toLowerCase(), rest: text.slice(standard[0].length) };
  const open = /^\[!panel/i.exec(text);
  if (!open) return null;
  let rest = text.slice(open[0].length);
  let bg: string | undefined;
  let icon: string | undefined;
  for (;;) {
    const attr = /^ (bg|icon)=([^\s\]]+)/.exec(rest);
    if (!attr) break;
    if (attr[1] === 'bg') {
      if (bg !== undefined || !COLORS.has(attr[2])) return null;
      bg = attr[2];
    } else {
      const graphemes = Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(attr[2]));
      if (icon !== undefined || graphemes.length !== 1 || !(/^\p{Regional_Indicator}{2}$/u.test(attr[2]) || (/\p{Extended_Pictographic}/u.test(attr[2]) && !/\u20e3/.test(attr[2])))) return null;
      icon = attr[2];
    }
    rest = rest.slice(attr[0].length);
  }
  if (!rest.startsWith(']')) return null;
  return { kind: 'custom', bg: bg ?? 'gray-light', icon: icon ?? null, rest: rest.slice(1) };
}

/** Inline syntax of one paragraph: marks, cards and embeds. `alone` = the paragraph holds nothing else; `chipOnly` = a GFM cell. */
function scanInline(raw: string, out: Parsed, alone: boolean, chipOnly: boolean): void {
  const masked = maskCode(raw);
  // cards and embeds
  for (const match of masked.matchAll(/\[((?:[^\]\\]|\\.)*)\]\((card|embed):([^)]*)\)/g)) {
    const url = match[3];
    if (!/^https?:\/\/[^\s]+$/.test(url)) {
      out.rejected = true;
      continue;
    }
    const title = flatten(raw.slice(match.index + 1, match.index + 1 + match[1].length));
    const block = alone && !chipOnly && masked.trim() === match[0];
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch {
      /* the regex above already needs a URL */
    }
    if (match[2] === 'card') out.cards.push({ title, url, display: block ? 'block' : 'chip', icon: hostIcon(host) });
    else out.embeds.push({ title, url, ...(block ? embedRender(url) : { render: 'chip' }) });
  }
  // marks: a stack per paragraph; a mismatched closer, a repeated opener and a pair that crosses emphasis or a link stay literal
  const stack: { name: string; start: number; end: number; color: string }[] = [];
  const pairs: { name: string; color: string; open: number; openEnd: number; close: number; closeEnd: number }[] = [];
  for (const token of masked.matchAll(/<(\/?)(u|span|mark)((?: [^<>]*)?)>/g)) {
    const [whole, closing, name, attrs] = token;
    const at = token.index;
    if (!closing) {
      if (stack.some((entry) => entry.name === name)) continue;
      let color = '';
      if (name === 'u') {
        if (attrs !== '') continue;
      } else {
        const found = /^ data-color="([a-z-]+)"$/.exec(attrs)?.[1];
        if (!found || !(name === 'span' ? TEXT_COLORS : HIGHLIGHTS).has(found)) continue;
        color = found;
      }
      stack.push({ name, start: at, end: at + whole.length, color });
    } else if (stack[stack.length - 1]?.name === name) {
      const open = stack.pop() as (typeof stack)[number];
      const inner = masked.slice(open.end, at);
      const balanced = (inner.match(/\*\*/g)?.length ?? 0) % 2 === 0 && (inner.match(/~~/g)?.length ?? 0) % 2 === 0 && (inner.match(/\[/g)?.length ?? 0) === (inner.match(/\]/g)?.length ?? 0);
      if (balanced) pairs.push({ name, color: open.color, open: open.start, openEnd: open.end, close: at, closeEnd: at + whole.length });
    }
  }
  pairs.sort((a, b) => a.open - b.open);
  for (const pair of pairs) {
    let inner = '';
    let cursor = pair.openEnd;
    for (const other of pairs) {
      if (other === pair || other.open < pair.openEnd || other.closeEnd > pair.close) continue;
      inner += raw.slice(cursor, other.open) + raw.slice(other.openEnd, other.close);
      cursor = other.closeEnd;
    }
    inner += raw.slice(cursor, pair.close);
    const text = flatten(inner);
    if (pair.name === 'u') out.u.push(text);
    else out[pair.name as 'span' | 'mark'].push({ text, color: pair.color });
  }
}

/** Blocks of one container. `where` is the nearest container; a forbidden child throws Fail up to the container that cannot hold it. */
function parseBlocks(lines: string[], where: Where, out: Parsed): string[] {
  const kinds: string[] = [];
  let i = 0;
  const paragraph = (stop: number, alone: boolean, kind = 'paragraph') => {
    scanInline(lines.slice(i, stop).join('\n'), out, alone, false);
    kinds.push(kind);
    i = stop;
  };
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') {
      i++;
      continue;
    }
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence && !(fence[1][0] === '`' && fence[2].includes('`'))) {
      let state: Fence = nextFence(null, line);
      i++;
      while (i < lines.length && state !== null) state = nextFence(state, lines[i++]);
      kinds.push('code');
      continue;
    }
    const tag = RICH_TAG.exec(line);
    if (tag) {
      const name = tag[1];
      if (where === 'details' && ['details', 'columns', 'table'].includes(name) && /^<[a-z-]+[ >]/.test(line)) throw new Fail(`${name} inside details`);
      if (where === 'cell' && ['table', 'columns'].includes(name) && /^<[a-z-]+[ >]/.test(line)) throw new Fail(`${name} inside a cell`);
      if (where === 'column' && name === 'columns' && /^<[a-z-]+[ >]/.test(line)) throw new Fail('columns inside a column');
      const done = tryBlock(lines, i, name, where, out);
      if (done) {
        kinds.push(done.kind);
        i = done.next;
        continue;
      }
    }
    const quote = /^ {0,3}> ?(.*)$/.exec(line);
    if (quote) {
      let end = i;
      const content: string[] = [];
      while (end < lines.length && /^ {0,3}>/.test(lines[end])) content.push(lines[end++].replace(/^ {0,3}> ?/, ''));
      const marker = panelMarker(content[0]);
      if (marker) {
        out.panels.push(marker.kind === 'custom' ? { kind: 'custom', bg: marker.bg, icon: marker.icon } : { kind: marker.kind });
        scanInline([marker.rest, ...content.slice(1)].join('\n'), out, false, false);
        kinds.push('panel');
      } else {
        scanInline(content.join('\n'), out, false, false);
        kinds.push('quote');
      }
      i = end;
      continue;
    }
    const heading = /^ {0,3}#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      scanInline(heading[1], out, false, false);
      kinds.push('heading');
      i++;
      continue;
    }
    if (/^ {0,3}([-*_])( *\1){2,} *$/.test(line)) {
      kinds.push('rule');
      i++;
      continue;
    }
    if (line.includes('|') && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[i + 1] ?? '')) {
      let end = i;
      while (end < lines.length && lines[end].trim() !== '') {
        if (end !== i + 1) for (const cell of lines[end].split('|')) scanInline(cell, out, false, true);
        end++;
      }
      kinds.push('table');
      i = end;
      continue;
    }
    if (/^ {0,3}([-+*]|\d{1,9}[.)])\s/.test(line)) {
      let end = i;
      for (;;) {
        scanInline(lines[end].replace(/^\s*([-+*]|\d{1,9}[.)])\s+/, ''), out, false, false);
        end++;
        let next = end;
        while (next < lines.length && lines[next].trim() === '') next++;
        if (next >= lines.length || (next > end && !/^( {2,}|\s*([-+*]|\d{1,9}[.)])\s)/.test(lines[next])) || (next === end && /^(#|>|```|~~~)/.test(lines[next]))) break;
        end = next;
      }
      kinds.push('list');
      i = end;
      continue;
    }
    let stop = i + 1;
    while (stop < lines.length && lines[stop].trim() !== '') stop++;
    paragraph(stop, true);
  }
  return kinds;
}

const MACRO_BLOCKS = ['toc', 'children', 'pages-by-label', 'recent-pages', 'contributors'];

/** One rich block at `start`. Null: the tag is plain text where it sits (the following lines are read as usual). */
function tryBlock(lines: string[], start: number, name: string, where: Where, out: Parsed): { kind: string; next: number } | null {
  const close = findClose(lines, start, name);
  const literalTo = MACRO_BLOCKS.includes(name) ? start + 2 : close >= 0 ? close + 1 : start + 1;
  const text = (): { kind: string; next: number } => ({ kind: 'paragraph', next: Math.min(literalTo, lines.length) });
  if (MACRO_BLOCKS.includes(name) && where === 'cell') return text();
  const sub = emptyParsed();
  try {
    const result = readBlock(lines, start, name, close, where, sub);
    if (!result) return text();
    mergeParsed(out, sub);
    return result;
  } catch (error) {
    if (error instanceof Fail) return text();
    throw error;
  }
}

function readBlock(lines: string[], start: number, name: string, close: number, where: Where, sub: Parsed): { kind: string; next: number } | null {
  const head = lines[start];
  if (MACRO_BLOCKS.includes(name)) {
    const spec: Record<string, string[]> = { toc: ['data-max-level'], children: ['data-depth'], 'pages-by-label': ['data-labels', 'data-limit'], 'recent-pages': ['data-limit'], contributors: ['data-limit'] };
    const attrs = readAttrs(head, name, spec[name]);
    if (!attrs || lines[start + 1] !== `</${name}>`) return null;
    if (name === 'toc') {
      const level = intIn(attrs.get('data-max-level'), 1, 6);
      if (level === undefined) return null;
      sub.blocks.push({ type: 'toc', in: where, maxLevel: level ?? 3 });
    } else if (name === 'recent-pages' || name === 'contributors') {
      const limit = intIn(attrs.get('data-limit'), 1, 50);
      if (limit === undefined) return null;
      sub.blocks.push({ type: name, in: where, limit: limit ?? 10 });
    } else if (name === 'children') {
      const depth = intIn(attrs.get('data-depth'), 1, 3);
      if (depth === undefined) return null;
      sub.blocks.push({ type: 'children', in: where, depth: depth ?? 1 });
    } else {
      const raw = attrs.get('data-labels');
      const limit = intIn(attrs.get('data-limit'), 1, 50);
      const labels = raw?.split(',');
      if (!labels || limit === undefined || labels.length > 10 || new Set(labels).size !== labels.length || labels.some((label) => label.length > 100 || !LABEL_NAME.test(label))) return null;
      sub.blocks.push({ type: 'pages-by-label', in: where, labels, limit: limit ?? 10 });
    }
    return { kind: name, next: start + 2 };
  }
  if (close < 0) return null;

  if (name === 'table') {
    const errors: string[] = [];
    validateTable(lines, start, errors);
    if (errors.length > 0) return null;
    const end = close;
    const cells: { rows: number; cols: number; headers: number } = { rows: 0, cols: 0, headers: 0 };
    const occupied: boolean[][] = [];
    for (let i = start + 1; i < end; i++) {
      if (lines[i] === '<tr>') {
        occupied[cells.rows] ??= [];
        let col = 0;
        const row = cells.rows++;
        for (let j = i + 1; lines[j] !== '</tr>'; j++) {
          const cell = /^<(td|th)((?: colspan="\d+"| rowspan="\d+"| data-bg="[a-z-]+")*)>$/.exec(lines[j]);
          if (!cell) continue;
          const colspan = int(/colspan="(\d+)"/.exec(cell[2])?.[1] ?? '1');
          const rowspan = int(/rowspan="(\d+)"/.exec(cell[2])?.[1] ?? '1');
          while (occupied[row][col]) col++;
          for (let r = row; r < row + rowspan; r++) for (let c = col; c < col + colspan; c++) (occupied[r] ??= [])[c] = true;
          if (cell[1] === 'th') cells.headers++;
          col += colspan;
          cells.cols = Math.max(cells.cols, col);
        }
      }
    }
    sub.blocks.push({ type: 'table', in: where, grid: [cells.rows, cells.cols], headerCells: cells.headers });
    for (let i = start + 1; i < end; i++) {
      const cell = /^<(td|th)(?: [^>]*)?>$/.exec(lines[i]);
      if (cell) {
        const read = readContent(lines, i, `</${cell[1]}>`, []);
        if (read) parseBlocks(read.content, 'cell', sub);
        i = read ? read.next : i;
      }
    }
    return { kind: 'rich-table', next: end + 1 };
  }

  if (name === 'columns') {
    const errors: string[] = [];
    validateColumns(lines, start, errors);
    if (errors.length > 0) return null;
    let count = 0;
    const contents: string[][] = [];
    for (let i = start + 1; i < close; i++) {
      if (lines[i] === '<column>') {
        count++;
        const read = readContent(lines, i, '</column>', []);
        contents.push(read?.content ?? []);
        i = read ? read.next : i;
      }
    }
    sub.blocks.push({ type: 'columns', in: where, count });
    for (const content of contents) parseBlocks(content, 'column', sub);
    return { kind: 'columns', next: close + 1 };
  }

  // figure, block and details: a blank line after the opening tag (after the summary) and before the closing one
  let bodyStart = start + 1;
  let summary = '';
  if (name === 'details') {
    if (where === 'details' || head !== '<details>') return null;
    const line = /^<summary>([^<>]*)<\/summary>$/.exec(lines[start + 1] ?? '');
    if (!line) return null;
    summary = line[1].trim();
    if (Array.from(summary).length > 200) return null;
    bodyStart = start + 2;
    if (close === bodyStart) {
      sub.blocks.push({ type: 'details', in: where, summary, childKinds: [] });
      return { kind: 'details', next: close + 1 };
    }
  }
  if (lines[bodyStart] !== '' || lines[close - 1] !== '' || close - 1 <= bodyStart) return null;
  const body = lines.slice(bodyStart + 1, close - 1);

  if (name === 'details') {
    const placeholder: Item = { type: 'details', in: where, summary, childKinds: [] };
    sub.blocks.push(placeholder);
    placeholder.childKinds = parseBlocks(body, 'details', sub);
    return { kind: 'details', next: close + 1 };
  }

  if (name === 'figure') {
    const attrs = readAttrs(head, 'figure', ['data-width', 'data-percent', 'data-align']);
    if (!attrs) return null;
    const width = intIn(attrs.get('data-width'), 40, 4000);
    const percent = intIn(attrs.get('data-percent'), 10, 100);
    const align = attrs.get('data-align');
    if (width === undefined || percent === undefined || (width !== null && percent !== null) || (align !== undefined && !ALIGNS.includes(align))) return null;
    const paragraphs: string[][] = [[]];
    for (const line of body) {
      if (line === '') paragraphs.push([]);
      else paragraphs[paragraphs.length - 1].push(line);
    }
    const [image, captionLines, ...rest] = paragraphs.filter((paragraph) => paragraph.length > 0);
    if (!image || image.length !== 1 || !IMAGE.test(image[0]) || rest.length > 0) return null;
    const hasCaption = captionLines !== undefined;
    if (hasCaption && captionLines.some((line) => /^\s*(<|>|#|[-+*] |\d+[.)] |```|~~~|\|)/.test(line) || /!\[/.test(line))) return null;
    sub.blocks.push({ type: 'figure', in: where, width, percent, align: align ?? 'center', caption: hasCaption, image: image[0].includes('(attachment:') ? 'attachment' : 'external' });
    if (hasCaption) scanInline(captionLines.join('\n'), sub, false, false);
    return { kind: 'figure', next: close + 1 };
  }

  // block
  const attrs = readAttrs(head, 'block', ['data-align', 'data-indent']);
  if (!attrs || attrs.size === 0) return null;
  const align = attrs.get('data-align');
  const indent = intIn(attrs.get('data-indent'), 1, 6);
  if (indent === undefined || (align !== undefined && !['center', 'end'].includes(align))) return null;
  const placeholder: Item = { type: 'block', in: where, align: align ?? null, indent: indent ?? null, childKinds: [] };
  sub.blocks.push(placeholder);
  const kinds = parseBlocks(body, where, sub);
  if (kinds.length === 0 || kinds.some((kind) => kind !== 'paragraph' && kind !== 'heading')) return null;
  placeholder.childKinds = kinds;
  return { kind: 'block', next: close + 1 };
}

interface Outcome {
  result: 'blocks' | 'text' | 'rejected';
  parsed: Parsed;
}

function parseBody(markdown: string): Outcome {
  const parsed = emptyParsed();
  parseBlocks(markdown.split('\n'), 'top', parsed);
  const recognised = parsed.blocks.length + parsed.u.length + parsed.span.length + parsed.mark.length + parsed.cards.length + parsed.embeds.length + parsed.panels.length;
  return { result: parsed.rejected ? 'rejected' : recognised > 0 ? 'blocks' : 'text', parsed };
}

/** Attachment ids shown outside code, lower case, once each, in order. */
function attachmentIdsOf(markdown: string): string[] {
  const ids: string[] = [];
  let fence: Fence = null;
  for (const line of markdown.split('\n')) {
    const was = fence;
    fence = nextFence(fence, line);
    if (was !== null || fence !== null) continue;
    for (const match of maskCode(line).matchAll(/!\[[^\]]*\]\(attachment:([0-9a-fA-F-]{36})\)/g)) if (!ids.includes(match[1].toLowerCase())) ids.push(match[1].toLowerCase());
  }
  return ids;
}

describe('shared batch 2 fixtures (nexo/sophia-body-fixtures, copied unchanged)', () => {
  interface Case2 {
    file: string;
    result: 'blocks' | 'text' | 'rejected';
    blocks?: Item[];
    inline?: { u?: string[]; span?: Item[]; mark?: Item[] };
    cards?: Item[];
    embeds?: Item[];
    panels?: Item[];
    attachmentIds?: string[];
  }
  const dir = new URL('../src/fixtures/body-syntax/', import.meta.url);
  const cases2 = (JSON.parse(readFileSync(new URL('cases-2.json', dir), 'utf8')) as { cases: Case2[] }).cases;
  const plain = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;

  it('has the 247 cases', () => assert.equal(cases2.length, 247));

  for (const expected of cases2) {
    it(`${expected.file}: ${expected.result}`, () => {
      const markdown = readFileSync(new URL(expected.file, dir), 'utf8').replace(/\r\n/g, '\n').replace(/\n$/, '');
      const { result, parsed } = parseBody(markdown);
      if (expected.result === 'rejected') return assert.equal(result, 'rejected');
      assert.notEqual(result, 'rejected');
      const got = {
        blocks: parsed.blocks.filter((block) => block.type !== 'table' && block.type !== 'columns'),
        inline: { u: parsed.u, span: parsed.span, mark: parsed.mark },
        cards: parsed.cards,
        embeds: parsed.embeds,
        panels: parsed.panels,
      };
      const want = {
        blocks: (expected.blocks ?? []).filter((block) => block.type !== 'table' && block.type !== 'columns'),
        inline: { u: expected.inline?.u ?? [], span: expected.inline?.span ?? [], mark: expected.inline?.mark ?? [] },
        cards: expected.cards ?? [],
        embeds: expected.embeds ?? [],
        panels: expected.panels ?? [],
      };
      assert.deepEqual(plain(got), plain(want));
      // the batch 1 blocks are compared on the keys the fixture lists
      const rich = (list: Item[]) => list.filter((block) => block.type === 'table' || block.type === 'columns');
      const wantRich = rich(expected.blocks ?? []);
      assert.equal(rich(parsed.blocks).length, wantRich.length);
      wantRich.forEach((block, index) => {
        for (const [key, value] of Object.entries(block)) assert.deepEqual(plain(rich(parsed.blocks)[index][key]), value, `${block.type}.${key}`);
      });
      if (expected.attachmentIds) assert.deepEqual(attachmentIdsOf(markdown), expected.attachmentIds);
    });
  }
});

describe('ADF batch 2 output is read back by the reference parser', () => {
  it('a page that uses every feature converts to blocks the grammar recognises', () => {
    const marks = (type: string, attrs: Record<string, unknown>) => [{ type, attrs }];
    const result = convert2(
      heading(1, t('Guia')),
      ext('extension', 'toc', { maxLevel: '2' }),
      { ...p(t('Centrado')), marks: marks('alignment', { align: 'center' }) },
      single({ layout: 'wrap-left', width: 320, widthType: 'pixel' }, caption(t('Pie'))),
      panelOf({ panelType: 'custom', panelColor: '#fffae6', panelIconText: '⚠️' }, p(t('Revisar'))),
      expandOf('Pasos', p(t('Abrir '), { type: 'inlineCard', attrs: cardAttrs('https://gitlab.com/g/r/-/merge_requests/1', 'MR') }), single({ layout: 'wide' }, caption(t('x'))), ext('extension', 'children', { depth: '2' })),
      { type: 'embedCard', attrs: { url: 'https://www.youtube.com/watch?v=abcDEF12345' } },
      p(colored('rojo', 'textColor', '#ff5630'), t(' '), colored('amarillo', 'backgroundColor', '#fffae6')),
      ext('extension', 'contentbylabel', { labels: 'backend,argocd', max: '5' }),
    );
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(validateBody(result.markdown), []);
    const { result: outcome, parsed } = parseBody(result.markdown);
    assert.equal(outcome, 'blocks');
    assert.deepEqual(parsed.blocks.map((block) => `${block.type}:${block.in}`), ['toc:top', 'block:top', 'figure:top', 'details:top', 'figure:details', 'children:details', 'pages-by-label:top']);
    assert.equal(parsed.panels.length, 1);
    assert.equal(parsed.cards.length, 1);
    assert.deepEqual(parsed.embeds.map((embed) => embed.render), ['youtube']);
    assert.equal(parsed.span.length + parsed.mark.length, 2);
  });
});

describe('ADF batch 2 review fixes', () => {
  const kinds = (warnings: string[]) => warnings.map(warningKind);

  it('1. children: the page and root parameters keep the block and warn', () => {
    const page = convert2(ext('extension', 'children', { page: 'Other page', depth: '2' }));
    assert.equal(page.markdown, '<children data-depth="2">\n</children>');
    assert.deepEqual(page.warnings, ['macro children: page Other page ignored, the current page is used']);
    assert.deepEqual(convert2(ext('extension', 'children', { page: '@self' })).warnings, []);
    assert.deepEqual(convert2(ext('extension', 'pagetree', { root: '@home' })).warnings, ['macro pagetree: root @home ignored, the current page is used']);
  });

  it('2. contentbylabel: exclusions are dropped, AND warns, lost filters warn; toc warns about what it loses', () => {
    const excluded = convert2(ext('extension', 'contentbylabel', { labels: 'a,-b' }));
    assert.match(excluded.markdown, /data-labels="a"/);
    assert.deepEqual(excluded.warnings, ['macro contentbylabel: exclusion dropped: -b']);
    const onlyExcluded = convert2(ext('extension', 'contentbylabel', { labels: '-b' }));
    assert.equal(onlyExcluded.markdown, '');
    const and = convert2(ext('extension', 'contentbylabel', { labels: '+a,+b' }));
    assert.match(and.markdown, /data-labels="a,b"/);
    assert.deepEqual(and.warnings, ['macro contentbylabel: AND between labels became any of them']);
    const cql = convert2(ext('extension', 'contentbylabel', { cql: 'label = "a" and label = "b" and space = "ENG"' }));
    assert.deepEqual(cql.warnings, ['macro contentbylabel: space filter lost', 'macro contentbylabel: AND between labels became any of them']);
    const notIn = convert2(ext('extension', 'contentbylabel', { cql: 'label = "a" and label != "c"' }));
    assert.ok(notIn.warnings.some((warning) => /exclusion/.test(warning)));
    const filters = convert2(ext('extension', 'contentbylabel', { labels: 'a', spaces: 'ENG', type: 'page', sort: 'title', max: '99' }));
    assert.deepEqual(filters.warnings, ['macro contentbylabel: spaces lost', 'macro contentbylabel: type lost', 'macro contentbylabel: sort lost', 'macro contentbylabel: max 99 cut to 50']);
    assert.match(filters.markdown, /data-limit="50"/);
    const toc = convert2(ext('extension', 'toc', { minLevel: '2', maxLevel: '4', include: 'x', exclude: 'y' }));
    assert.equal(toc.markdown, '<toc data-max-level="4">\n</toc>');
    assert.deepEqual(toc.warnings, ['macro toc: minLevel 2 lost', 'macro toc: include lost', 'macro toc: exclude lost']);
  });

  it('3. a card with no url warns', () => {
    for (const node of [{ type: 'blockCard', attrs: { datasource: { id: 'x' } } }, { type: 'blockCard', attrs: {} }, { type: 'embedCard' }]) {
      const result = convert2(node);
      assert.equal(result.markdown, '');
      assert.deepEqual(result.warnings, ['card: no url, dropped']);
    }
    assert.deepEqual(convert2(p({ type: 'inlineCard', attrs: {} })).warnings, ['card: no url, dropped']);
  });

  it('4. a custom panel never becomes a note: white, missing and unrecognised colours', () => {
    const custom = (attrs: Record<string, unknown>) => convert2(panelOf({ panelType: 'custom', ...attrs }, p(t('x'))));
    assert.equal(custom({ panelColor: '#ffffff' }).markdown, '> [!PANEL bg=white]\n> x');
    assert.equal(custom({ panelColor: 'white' }).markdown, '> [!PANEL bg=white]\n> x');
    assert.equal(custom({}).markdown, '> [!PANEL]\n> x');
    assert.equal(custom({ panelColor: 'transparent' }).markdown, '> [!PANEL]\n> x');
    const unknown = custom({ panelColor: 'var(--ds-background-accent-blue-subtler)' });
    assert.equal(unknown.markdown, '> [!PANEL bg=blue-light]\n> x');
    assert.deepEqual(kinds(unknown.warnings), ['color unrecognized']);
    const odd = custom({ panelColor: 'papayawhip' });
    assert.equal(odd.markdown, '> [!PANEL]\n> x');
    assert.deepEqual(kinds(odd.warnings), ['color unrecognized']);
    assert.deepEqual(validateBody(custom({ panelColor: '#ffffff' }).markdown), []);
  });

  it('5. a caption drops images with a warning and turns cards into plain links', () => {
    const result = convert2(
      single(
        { layout: 'wide' },
        caption(t('Ver '), { type: 'inlineCard', attrs: cardAttrs('https://gitlab.com/g/r/-/merge_requests/1', 'MR') }, t(' '), { type: 'embedCard', attrs: { url: 'https://www.youtube.com/watch?v=abcDEF12345' } }, { type: 'mediaInline', attrs: { id: 'file-1' } }),
      ),
    );
    assert.match(result.markdown, /\n\nVer \[MR\]\(https:\/\/gitlab\.com\/g\/r\/-\/merge_requests\/1\) \[https:\/\/www\.youtube\.com\/watch\?v=abcDEF12345\]\(https:\/\/www\.youtube\.com\/watch\?v=abcDEF12345\)\n\n<\/figure>$/);
    assert.deepEqual(result.warnings, ['caption image dropped']);
    assert.deepEqual(validateBody(result.markdown), []);
    // outside a caption a card is still a card
    assert.match(convert2(p({ type: 'inlineCard', attrs: cardAttrs('https://gitlab.com/g', 'G') })).markdown, /card:/);
  });

  it('6. the panel icon must be exactly one emoji on every path', () => {
    const icon = (attrs: Record<string, unknown>) => convert2(panelOf({ panelType: 'custom', panelColor: '#e3fcef', ...attrs }, p(t('x'))));
    assert.equal(icon({ panelIconText: '👍🏽' }).markdown, '> [!PANEL bg=green-light icon=👍🏽]\n> x');
    assert.equal(icon({ panelIconText: '🇦🇷' }).markdown, '> [!PANEL bg=green-light icon=🇦🇷]\n> x');
    assert.equal(icon({ panelIconText: '👨‍👩‍👧' }).markdown, '> [!PANEL bg=green-light icon=👨‍👩‍👧]\n> x');
    for (const bad of [{ panelIconText: '🇦' }, { panelIconText: '1️⃣' }, { panelIconText: '🍓🍓' }, { panelIconId: '0031-20e3' }, { panelIconId: '1f1e6' }, { panelIconId: '1f353-1f353' }, { panelIconText: '7' }]) {
      const result = icon(bad);
      assert.equal(result.markdown, '> [!PANEL bg=green-light]\n> x', JSON.stringify(bad));
      assert.deepEqual(kinds(result.warnings), ['panel icon unmapped'], JSON.stringify(bad));
    }
    // an unusable text falls through to a good id
    assert.equal(icon({ panelIconText: '🍓🍓', panelIconId: '1f353' }).markdown, '> [!PANEL bg=green-light icon=🍓]\n> x');
  });

  it('7. a link mark on media: a linked image when bare, dropped with a warning in a figure', () => {
    const link = { type: 'link', attrs: { href: 'https://example.com/page' } };
    const linkedMedia = { type: 'media', attrs: { id: 'file-1', type: 'file' }, marks: [link] };
    const bare = convert2({ type: 'mediaSingle', attrs: { layout: 'center' }, content: [linkedMedia] });
    assert.match(bare.markdown, /^\[!\[diagram\.png\]\(attachment:[0-9a-f-]{36}\)\]\(https:\/\/example\.com\/page\)$/);
    assert.deepEqual(bare.warnings, []);
    const figure = convert2({ type: 'mediaSingle', attrs: { layout: 'wide' }, content: [linkedMedia] });
    assert.match(figure.markdown, /^<figure data-align="wide">\n\n!\[diagram\.png\]\(attachment:[0-9a-f-]{36}\)\n\n<\/figure>$/);
    assert.equal(kinds(figure.warnings)[0], 'figure link dropped');
    assert.deepEqual(validateBody(figure.markdown), []);
    const inGroup = convert2({ type: 'mediaGroup', content: [linkedMedia] });
    assert.match(inGroup.markdown, /^\[!\[diagram\.png\]/);
  });

  it('8. silent clamps warn; comments take the same block syntax, only files change', () => {
    const long = convert2(expandOf('y'.repeat(250), p(t('x'))));
    assert.deepEqual(long.warnings, ['expand title cut: 250 characters to 200']);
    const tall = convert2(single({ layout: 'center', width: 150 }));
    assert.deepEqual(kinds(tall.warnings), ['figure width over 100%']);
    assert.match(tall.markdown, /^!\[/);
    assert.deepEqual(kinds(convert2(single({ layout: 'center', width: 2, widthType: 'pixel' })).warnings), ['figure width clamped']);
    assert.deepEqual(kinds(convert2(ext('extension', 'toc', { maxLevel: '9' })).warnings), ['macro toc']);
    assert.deepEqual(kinds(convert2(ext('extension', 'children', { depth: '9' })).warnings), ['macro children']);
    // sophia-api gives comments the same body analysis as pages (only attachments differ), so only figures change
    const comment = adfToMarkdown(doc(expandOf('E', p(t('x'))), ext('extension', 'toc'), single({ layout: 'wide' }, caption(t('Pie')))), ctx2, 'comment');
    assert.match(comment.markdown, /^<details>\n<summary>E<\/summary>\n\nx\n\n<\/details>\n\n<toc>\n<\/toc>\n\n/);
    assert.ok(!comment.markdown.includes('<figure'));
  });

  it('9. the purple highlight is #dfd8fd', () => {
    assert.deepEqual(highlightOf('#dfd8fd'), { name: 'purple-light' });
  });
});

// ------------------------------------------------------------- batch 3 ----
// recent-pages, contributors and the include macros (contract nexo/sophia-paridad-tanda3.md §1, §4.1, §5).

describe('shared batch 3 fixtures (nexo/sophia-body-fixtures, copied unchanged)', () => {
  interface Case3 {
    file: string;
    result: 'blocks' | 'text';
    blocks?: Item[];
    plainTextIncludes?: string[];
  }
  const dir = new URL('../src/fixtures/body-syntax/', import.meta.url);
  const cases3 = (JSON.parse(readFileSync(new URL('cases-3.json', dir), 'utf8')) as { cases: Case3[] }).cases;
  const plain = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;

  it('has the cases (every 3-* and bad3-* file)', () => {
    assert.equal(cases3.length, 52);
    const files = new Set(cases3.map((entry) => entry.file));
    assert.equal(files.size, cases3.length);
  });

  for (const expected of cases3) {
    it(`${expected.file}: ${expected.result}`, () => {
      const markdown = readFileSync(new URL(expected.file, dir), 'utf8').replace(/\r\n/g, '\n').replace(/\n$/, '');
      const { result, parsed } = parseBody(markdown);
      assert.notEqual(result, 'rejected');
      const own = (list: Item[]) => list.filter((block) => block.type === 'recent-pages' || block.type === 'contributors');
      assert.deepEqual(plain(own(parsed.blocks)), plain(own(expected.blocks ?? [])));
      const rich = (list: Item[]) => list.filter((block) => block.type === 'table' || block.type === 'columns');
      const wantRich = rich(expected.blocks ?? []);
      assert.equal(rich(parsed.blocks).length, wantRich.length);
      wantRich.forEach((block, index) => {
        for (const [key, value] of Object.entries(block)) assert.deepEqual(plain(rich(parsed.blocks)[index][key]), value, `${block.type}.${key}`);
      });
      if (expected.result === 'text') {
        assert.equal(result, 'text');
        for (const line of expected.plainTextIncludes ?? []) assert.ok(markdown.includes(line.replace(/^> /, '')), line);
      }
      // the converter's own validator agrees: what the fixtures call a block parses, a text case is not a macro block
      const errors = (() => {
        richBlocks = 0;
        return validateBody(markdown);
      })();
      if (expected.result === 'blocks' && !/<table|<columns/.test(markdown)) assert.deepEqual(errors, []);
    });
  }
});

describe('ADF recently-updated, recently-updated-dashboard and contributors (contract batch 3 §4.1)', () => {
  const kinds = (warnings: string[]) => warnings.map(warningKind);
  const read = (markdown: string) => {
    const { parsed } = parseBody(markdown);
    return parsed.blocks.map((block) => `${block.type}:${block.in}:${block.limit ?? ''}`);
  };

  it('recently-updated with the real parameters of the space homes', () => {
    const wide = convert2(ext('extension', 'recently-updated', { types: 'page,whiteboard,database,blog', max: '10', theme: 'concise', hideHeading: 'true' }));
    assert.equal(wide.markdown, '<recent-pages data-limit="10">\n</recent-pages>');
    assert.deepEqual(wide.warnings, ['macro recently-updated: types other than pages lost']);
    const pages = convert2(ext('extension', 'recently-updated', { types: 'page', max: '10', hideHeading: 'true' }));
    assert.equal(pages.markdown, '<recent-pages data-limit="10">\n</recent-pages>');
    assert.deepEqual(pages.warnings, []);
    assert.equal(convert2(ext('extension', 'recently-updated', {})).markdown, '<recent-pages data-limit="15">\n</recent-pages>');
    assert.equal(convert2(ext('extension', 'recently-updated', { max: '5' })).markdown, '<recent-pages data-limit="5">\n</recent-pages>');
    for (const result of [wide, pages]) assert.deepEqual(validateBody(result.markdown), []);
  });

  it('max is clamped to 1-50 with a warning; a max that is not a number or is below 1 is the default', () => {
    const big = convert2(ext('extension', 'recently-updated', { max: '99' }));
    assert.equal(big.markdown, '<recent-pages data-limit="50">\n</recent-pages>');
    assert.deepEqual(big.warnings, ['macro recently-updated: max 99 cut to 50']);
    assert.match(convert2(ext('extension', 'recently-updated', { max: '0' })).markdown, /data-limit="15"/);
    assert.match(convert2(ext('extension', 'recently-updated', { max: 'many' })).markdown, /data-limit="15"/);
    assert.match(convert2(ext('extension', 'recently-updated', { max: '1' })).markdown, /data-limit="1"/);
  });

  it('spaces, labels and users narrow the list in Confluence: they warn; @self does not', () => {
    const narrowed = convert2(ext('extension', 'recently-updated', { spaces: 'HTC', labels: 'backend', users: 'acc1' }));
    assert.deepEqual(narrowed.warnings, ['macro recently-updated: spaces filter lost', 'macro recently-updated: labels filter lost', 'macro recently-updated: users filter lost']);
    assert.deepEqual(convert2(ext('extension', 'recently-updated', { spaces: '@self', users: '' })).warnings, []);
  });

  it('warns when the page is not the homepage of its space, and only then', () => {
    const notHome = adfToMarkdown(doc(ext('extension', 'recently-updated')), { ...ctx2, isSpaceHome: false });
    assert.deepEqual(notHome.warnings, ['macro recently-updated: not the space homepage, it lists the pages below this page']);
    assert.equal(notHome.markdown, '<recent-pages data-limit="15">\n</recent-pages>');
    assert.deepEqual(adfToMarkdown(doc(ext('extension', 'recently-updated')), { ...ctx2, isSpaceHome: true }).warnings, []);
    assert.deepEqual(adfToMarkdown(doc(ext('extension', 'recently-updated')), ctx2).warnings, []);
  });

  it('it also works as an inline macro, inside a layout column and inside an expand', () => {
    const inline = convert2(p(t('Antes '), ext('inlineExtension', 'recently-updated', { max: '10' }), t(' despues')));
    assert.equal(inline.markdown, 'Antes\n\n<recent-pages data-limit="10">\n</recent-pages>\n\ndespues');
    const inColumn = convert2(section(column(50, p(t('Hola'))), column(50, ext('extension', 'recently-updated', { max: '10', hideHeading: 'true' }))));
    assert.deepEqual(validateBody(inColumn.markdown), []);
    assert.deepEqual(read(inColumn.markdown), ['columns:top:', 'recent-pages:column:10']);
    const inExpand = convert2(expandOf('Reciente', ext('extension', 'recently-updated', { max: '5' })));
    assert.deepEqual(validateBody(inExpand.markdown), []);
    assert.deepEqual(read(inExpand.markdown), ['details:top:', 'recent-pages:details:5']);
    const both = convert2(
      section(column(50, p(t('Hola'))), column(50, expandOf('Reciente', ext('extension', 'recently-updated', { max: '5' })), ext('extension', 'contributors', { limit: '3' }))),
    );
    assert.deepEqual(validateBody(both.markdown), []);
    assert.ok(read(both.markdown).includes('contributors:column:3'), both.markdown);
    assert.ok(read(both.markdown).some((entry) => entry.startsWith('recent-pages:')), both.markdown);
  });

  it('inside a table cell, a quote, a panel or a list item it becomes a text note, like children', () => {
    const cell = convert2(table({}, tr(td({}, ext('extension', 'recently-updated')), td({}, ext('extension', 'contributors')))));
    assert.ok(!/<recent-pages|<contributors/.test(cell.markdown), cell.markdown);
    assert.match(cell.markdown, /\*Páginas recientes\*/);
    assert.match(cell.markdown, /\*Colaboradores\*/);
    assert.deepEqual(kinds(cell.warnings), ['macro recently-updated nested', 'macro contributors nested']);
    const panel = convert2(panelOf({ panelType: 'note' }, ext('extension', 'contributors')));
    assert.equal(panel.markdown, '> [!NOTE]\n> *Colaboradores*');
    assert.deepEqual(kinds(panel.warnings), ['macro contributors nested']);
  });

  it('recently-updated-dashboard: labels become pages-by-label (batch 2 rules), without labels it is recent-pages', () => {
    const labelled = convert2(ext('extension', 'recently-updated-dashboard', { types: 'page', showProfilePic: 'true', spaces: 'HTC', users: '', labels: 'backend' }));
    assert.equal(labelled.markdown, '<pages-by-label data-labels="backend" data-limit="10">\n</pages-by-label>');
    assert.deepEqual(labelled.warnings, ['macro recently-updated-dashboard: spaces filter lost']);
    assert.deepEqual(validateBody(labelled.markdown), []);
    const messy = convert2(ext('extension', 'recently-updated-dashboard', { labels: 'Backend, ArgoCD,bad name!' }));
    assert.match(messy.markdown, /data-labels="backend,argocd,bad-name-?"|data-labels="backend,argocd/);
    const plainDashboard = convert2(ext('extension', 'recently-updated-dashboard', { types: 'page', showProfilePic: 'true', spaces: '', users: '', labels: '' }));
    assert.equal(plainDashboard.markdown, '<recent-pages data-limit="15">\n</recent-pages>');
    assert.deepEqual(plainDashboard.warnings, []);
  });

  it('contributors with the real parameters, the limit bounds and what the block cannot keep', () => {
    const real = convert2(ext('extension', 'contributors', { scope: 'descendants', limit: '10' }));
    assert.equal(real.markdown, '<contributors data-limit="10">\n</contributors>');
    assert.deepEqual(real.warnings, []);
    assert.equal(convert2(ext('extension', 'contributors', {})).markdown, '<contributors data-limit="10">\n</contributors>');
    const big = convert2(ext('extension', 'contributors', { limit: '80' }));
    assert.match(big.markdown, /data-limit="50"/);
    assert.deepEqual(big.warnings, ['macro contributors: limit 80 cut to 50']);
    const other = convert2(ext('extension', 'contributors', { scope: 'children', include: 'authors', order: 'name', mode: 'list' }));
    assert.deepEqual(other.warnings, [
      'macro contributors: scope children ignored, the page and the pages below it are counted',
      'macro contributors: include lost',
      'macro contributors: order lost',
      'macro contributors: mode lost',
    ]);
    assert.deepEqual(validateBody(other.markdown), []);
  });

  it('the out-of-scope macros keep being dropped with a warning', () => {
    for (const key of ['blog-posts', 'livesearch', 'listlabels', 'popular-labels', 'project-linker']) {
      const result = convert2(p(t('antes')), ext('extension', key, { x: '1' }), { type: 'bodiedExtension', attrs: { extensionKey: key }, content: [p(t('contenido'))] });
      assert.equal(result.markdown, 'antes', key);
      assert.deepEqual(result.warnings, [`macro ${key}`, `macro ${key}`]);
    }
  });

  it('one page with the batch 2 and batch 3 blocks together parses', () => {
    const result = convert2(
      ext('extension', 'toc', { maxLevel: '2' }),
      ext('extension', 'recently-updated', { max: '10' }),
      ext('extension', 'contributors', { limit: '10' }),
      ext('extension', 'contentbylabel', { labels: 'backend' }),
    );
    assert.deepEqual(validateBody(result.markdown), []);
    assert.deepEqual(read(result.markdown), ['toc:top:', 'recent-pages:top:10', 'contributors:top:10', 'pages-by-label:top:10']);
  });
});

describe('ADF include and excerpt-include (contract batch 3 §4.1)', () => {
  const GENERAL = { title: 'General', href: '/sophia/spaces/ENGX/pages/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', sophia: true };
  const GATEKEEPER = { title: 'Gatekeeper', href: 'https://x.atlassian.net/wiki/spaces/OPS/pages/9/Gatekeeper', sophia: false };
  const withTargets = { ...ctx2, includeTargets: new Map([['General', GENERAL], ['OPS:Gatekeeper', GATEKEEPER]]) };
  const run = (...nodes: unknown[]) => adfToMarkdown(doc(...nodes), withTargets);
  const cardOf = (markdown: string) => parseBody(markdown).parsed.cards;

  it('adfIncludeTargets collects the parameters of both macros, wherever they are', async () => {
    const { adfIncludeTargets } = await import('./adf.js');
    const found = adfIncludeTargets(
      doc(ext('extension', 'include', { '': 'General' }), p(t('x'), ext('inlineExtension', 'excerpt-include', { '': 'OPS:Gatekeeper', nopanel: 'true' })), expandOf('E', ext('extension', 'include', { '': 'General' })), ext('extension', 'toc')),
    );
    assert.deepEqual([...found].sort(), ['General', 'OPS:Gatekeeper']);
    assert.equal(adfIncludeTargets('not json').size, 0);
  });

  it('a block include of a page in a mapped space is an internal link on its own paragraph, with the warning', () => {
    const result = run(ext('extension', 'include', { '': 'General' }));
    assert.equal(result.markdown, `[General](${GENERAL.href})`);
    assert.deepEqual(result.warnings, ['macro include: include became a link to "General"']);
  });

  it('an inline excerpt-include alone in its paragraph is a block card; with text around it, a chip', () => {
    const alone = run(p(ext('inlineExtension', 'excerpt-include', { '': 'OPS:Gatekeeper', nopanel: 'true' })));
    assert.equal(alone.markdown, `[Gatekeeper](card:${GATEKEEPER.href})`);
    assert.deepEqual(cardOf(alone.markdown).map((card) => card.display), ['block']);
    assert.deepEqual(alone.warnings, ['macro excerpt-include: include became a link to "Gatekeeper"']);
    const chip = run(p(t('Ver '), ext('inlineExtension', 'excerpt-include', { '': 'OPS:Gatekeeper' }), t(' para mas')));
    assert.equal(chip.markdown, `Ver [Gatekeeper](card:${GATEKEEPER.href}) para mas`);
    assert.deepEqual(cardOf(chip.markdown).map((card) => card.display), ['chip']);
    const block = run(ext('extension', 'include', { '': 'OPS:Gatekeeper' }));
    assert.deepEqual(cardOf(block.markdown).map((card) => card.display), ['block']);
  });

  it('a page that is not found, or a macro with no page, is dropped with a warning', () => {
    const missing = run(p(t('antes')), ext('extension', 'include', { '': 'Nope' }), ext('extension', 'include', {}));
    assert.equal(missing.markdown, 'antes');
    assert.deepEqual(missing.warnings, ['macro include: page not found: Nope, dropped', 'macro include: no page given, dropped']);
    assert.deepEqual(adfToMarkdown(doc(ext('extension', 'include', { '': 'General' })), ctx2).warnings, ['macro include: page not found: General, dropped']);
  });

  it('inside a table cell it is a chip, and the title cannot forge markup', () => {
    const cell = run(table({}, tr(th({}, p(t('A'))), th({}, p(t('B')))), tr(td({}, p(ext('inlineExtension', 'excerpt-include', { '': 'OPS:Gatekeeper' }))), td({}, p(t('x'))))));
    assert.match(cell.markdown, /\[Gatekeeper\]\(card:https/);
    const evil = adfToMarkdown(doc(ext('extension', 'include', { '': 'x' })), { ...ctx2, includeTargets: new Map([['x', { title: 'a](javascript:alert(1)) <b>', href: 'https://x.atlassian.net/wiki/spaces/OPS/pages/1/a', sophia: false }]]) });
    assert.ok(!evil.markdown.includes('](javascript'), evil.markdown);
  });
});
