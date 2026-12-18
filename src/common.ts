import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { describeError } from './errors.js';
import { cap } from './format.js';

export const READ = { readOnlyHint: true, openWorldHint: false } as const;
export const WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
} as const;
/** Import routes answer 200 `created: false` when the source id was already imported. */
export const IMPORT = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export type Result = CallToolResult;

/** Runs a tool and turns any failure into a message the AI can act on. */
export async function run(action: () => Promise<string>): Promise<Result> {
  try {
    return { content: [{ type: 'text', text: cap(await action()) }] };
  } catch (error) {
    return { content: [{ type: 'text', text: describeError(error) }], isError: true };
  }
}

/** For answers that manage their own length (a page body): no extra cut. */
export async function runRaw(action: () => Promise<string>): Promise<Result> {
  try {
    return { content: [{ type: 'text', text: await action() }] };
  } catch (error) {
    return { content: [{ type: 'text', text: describeError(error) }], isError: true };
  }
}

export const spaceKeySchema = z
  .string()
  .trim()
  .min(2)
  .max(50)
  .describe('Space key, e.g. ENG (uppercase letters and digits; see list_spaces).');

export const pageIdSchema = z.uuid().describe('Sophia page id (uuid), from get_page_tree, search_pages or recent_pages.');

export const userIdSchema = z.uuid().describe('Sophia user id (uuid) from import_find_users or import_ensure_user.');

export const isoSchema = z.iso
  .datetime({ offset: true })
  .describe('ISO 8601 date-time, e.g. 2023-05-02T10:11:12.000Z.');

export const limitSchema = z.number().int().min(1).max(50).default(10);

/** What the AI needs to know to write Markdown Sophia accepts (kept short on purpose). */
export const MARKDOWN_GUIDE =
  'Body = GitHub-flavoured Markdown (tables, task lists, fenced code). Raw HTML is NOT rendered (shown as text), so convert it. ' +
  'Sophia syntax: files `![name](attachment:<uuid>)`; mentions `@[Name](user:<uuid>)`; panels = blockquote whose first line is `> [!INFO]`, `> [!NOTE]`, `> [!SUCCESS]`, `> [!WARNING]` or `> [!ERROR]`; ' +
  'internal links `[Title](/sophia/spaces/<KEY>/pages/<pageId>)`; Kanbio ticket keys written as plain text (e.g. PROJ-12; not inside code or links) link automatically. ' +
  'Links may only point to http(s), mailto, /site-paths or #anchors; images only to attachment:<uuid> or http(s). ' +
  'Chips: date `[2025-05-29](date:2025-05-29)` (a real calendar date), status `[EN CURSO](status:green)` (neutral, purple, blue, red, yellow, green; label up to 50 characters, no `]`). ' +
  'A table with a header row, one line per cell and nothing else stays a GFM table. Merged cells, a header column, cell colors, widths or block content in cells use HTML tags, each ALONE on its line: ' +
  '`<table data-widths="160,320" data-layout="wide" data-header-row data-header-column>`, `<tr>`, `<th colspan="2" rowspan="2" data-bg="gray-light">` or `<td>`, then a blank line, the cell in Markdown, a blank line and `</th>`/`</td>`; an empty cell is `<td>` directly followed by `</td>`; ' +
  'every row must fill the whole grid; attributes use double quotes; data-bg is {gray,blue,teal,green,yellow,orange,red,purple}-{light,medium,strong}, white or black; no table or columns inside a cell. ' +
  'Columns: `<columns data-widths="33,67">` (optional percentages summing to 100), 2 or 3 blocks `<column>`, blank line, content, blank line, `</column>`; no columns inside columns (tables are fine). ' +
  'Inline: `<u>text</u>`, `<span data-color="red-strong">text</span>` (text colors: *-strong, *-medium, gray-light, black), `<mark data-color="yellow-light">text</mark>` (highlights: *-light, gray-medium). ' +
  'Blocks, each tag alone on its line with a blank line after the opening tag and before the closing one: `<figure data-width="480" data-align="center">` (or data-percent 10-100; align center, start, end, wide, full, wrap-start, wrap-end) holding one image paragraph and an optional caption paragraph; ' +
  '`<block data-align="center" data-indent="2">` (align center or end, indent 1-6) holding paragraphs and headings; `<details>` + `<summary>one line of plain text</summary>` + blank line + content + blank line + `</details>` (not inside another details, columns or a rich table). ' +
  'Content-less blocks on two consecutive lines (not inside table cells): `<toc data-max-level="3">` `</toc>`, `<children data-depth="2">` `</children>`, `<pages-by-label data-labels="backend,argocd" data-limit="10">` `</pages-by-label>` (1-10 labels), `<recent-pages data-limit="10">` `</recent-pages>` (the pages below this page, most recently edited first, with who edited; limit 1-50) and `<contributors data-limit="10">` `</contributors>` (the people who saved a version of this page or of the pages below it; limit 1-50). ' +
  'Cards: `[Title](card:https://host/path)`; embeds, alone in their paragraph: `[Title](embed:https://www.youtube.com/watch?v=ID)` (YouTube, Figma, Loom). Custom panel: `> [!PANEL bg=green-light icon=🍓]`. ' +
  'No block tag works inside a quote, panel or list item. A block that breaks these rules shows as plain text, never an error.';
