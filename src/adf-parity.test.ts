import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { adfToMarkdown, warningKind } from './adf.js';
import type { AdfContext } from './adf.js';
import { ATLASSIAN_EMOJI, atlassianEmoji } from './emoji.js';
import { labelNamesOf, normalizeLabel, normalizeLabels } from './labels.js';
import { PALETTE_NAMES, paletteOf } from './palette.js';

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
const STRAY_TAG = /^\s*<\/?(table|tr|th|td|columns|column)\b/;
const int = (text: string) => Number.parseInt(text, 10);

interface Allowed {
  table: boolean;
  columns: boolean;
}

function validateBody(markdown: string): string[] {
  const errors: string[] = [];
  validateLines(markdown.split('\n'), { table: true, columns: true }, errors);
  return errors;
}

function validateLines(lines: string[], allowed: Allowed, errors: string[]): void {
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = /^(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      if (fence === null) fence = fenceMatch[1];
      else if (line.startsWith(fence)) fence = null;
      continue;
    }
    if (fence !== null) continue;
    validateChips(line, errors);
    if (line.startsWith('<table')) {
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
      const length = Array.from(label.replace(/\\(.)/g, '$1')).length;
      if (length < 1 || length > 50) errors.push(`bad status label length: ${length}`);
    }
  }
}

/** The content between "blank line after the opening tag" and "blank line before the closing tag". */
function readContent(lines: string[], open: number, closeTag: string, errors: string[]): { content: string[]; next: number } | null {
  if (lines[open + 1] === closeTag) return { content: [], next: open + 1 };
  if (lines[open + 1] !== '') {
    errors.push(`no blank line after ${lines[open]}`);
    return null;
  }
  for (let j = open + 3; j < lines.length; j++) {
    if (lines[j] === closeTag && lines[j - 1] === '') return { content: lines.slice(open + 2, j - 1), next: j };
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
      validateLines(read.content, { table: false, columns: false }, errors);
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
    validateLines(read.content, { table: true, columns: false }, errors);
    count++;
    i = read.next + 1;
  }
  if (lines[i] !== '</columns>') {
    errors.push('columns not closed');
    return lines.length;
  }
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
  });

  it('status: the six colors, unknown goes to neutral, the label loses ] and is cut at 50', () => {
    const status = (text: string, color?: string) => convert(p({ type: 'status', attrs: { text, color } }));
    for (const color of STATUS) assert.equal(status('OK', color).markdown, `[OK](status:${color})`);
    const unknown = status('OK', 'pink');
    assert.equal(unknown.markdown, '[OK](status:neutral)');
    assert.deepEqual(unknown.warnings.map(warningKind), ['status color unknown']);
    assert.equal(status('A]B [C]', 'red').markdown, '[AB C](status:red)');
    const long = status('x'.repeat(80), 'blue').markdown;
    assert.equal(long, `[${'x'.repeat(50)}](status:blue)`);
    assert.equal(status('   ', 'blue').markdown, '');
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
