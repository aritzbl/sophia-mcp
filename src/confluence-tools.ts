import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { adfAccountIds, adfCardPageIds, adfIncludeTargets, adfLinkRefs, adfMentionTexts, adfToMarkdown, escapeText, warningKind } from './adf.js';
import type { AdfContext, IncludeTarget, LinkedPage } from './adf.js';
import { absolutePath, importAttachment } from './attachments.js';
import type { PreparedFile } from './attachments.js';
import { chunkVersions } from './chunks.js';
import { SophiaApiError } from './client.js';
import { coverPolicy, downloadCover } from './cover.js';
import { ConfluenceClient, ConfluenceError, mapLimit } from './confluence.js';
import type { CfAttachment, CfComment, CfNode, CfPageVersion, CfSpaceDetail, CfVersionRef } from './confluence.js';
import { parseEmojiProperty, withTitleEmoji } from './emoji.js';
import { describeError } from './errors.js';
import { importId } from './ids.js';
import { normalizeLabels } from './labels.js';
import { READ, run, spaceKeySchema } from './common.js';
import { pagePath, Sophia, ToolInputError } from './sophia.js';
import { FeatureTally, LabelTally, scanAdf } from './feature-scan.js';
import { downloadSpaceLogo, shownPath } from './space-logo.js';
import type { RemoteLogo } from './space-logo.js';
import type { ImportVersion } from './sophia.js';
import type { ToolConfig } from './tools.js';

/** Sophia's page body limit (PAGE_BODY_MAX_BYTES); the server may be set lower. */
export const PAGE_BODY_MAX_BYTES = 200_000;
const PREVIEW_CHARS = 4000;
const MB = 1024 * 1024;

const NEEDS_CONFLUENCE =
  'Reads Confluence over its REST API (read only) with ATLASSIAN_SITE_URL, ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN. ';

// ----------------------------------------------------------------- mapping ----

const mappingSchema = z.object({
  people: z.record(z.string(), z.uuid()).default({}),
  spaces: z.record(z.string(), z.string()).default({}),
  jiraKeys: z.record(z.string(), z.string()).default({}),
});

export type Mapping = z.infer<typeof mappingSchema>;

/** Reads and validates the mapping file: { people, spaces, jiraKeys }. */
export async function loadMapping(given: string): Promise<Mapping> {
  const path = absolutePath(given);
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    throw new ToolInputError(`Mapping file not found: ${path}. Give the absolute path of a JSON file on the machine running the Sophia MCP server.`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new ToolInputError(`The mapping file ${path} is not valid JSON.`);
  }
  const parsed = mappingSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
    throw new ToolInputError(
      `The mapping file is not valid: ${issues.slice(0, 5).join('; ')}. Expected {"people": {"<accountId>": "<sophia user uuid>"}, "spaces": {"<CONFLUENCE_KEY>": "<SOPHIA_KEY>"}, "jiraKeys": {"<JIRA_KEY>": "<KANBIO_KEY>"}}.`,
    );
  }
  return parsed.data;
}

function confluenceClient(config: ToolConfig, titleCache?: Map<string, string | null>): ConfluenceClient {
  if (!config.atlassian) {
    throw new ToolInputError(
      'Confluence is not configured: set ATLASSIAN_SITE_URL, ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN in the MCP server environment (all three) and restart it. See the README for the token to create.',
    );
  }
  return new ConfluenceClient(config.atlassian, undefined, titleCache);
}

// ------------------------------------------------------------- page loading ----

interface PageData {
  versions: CfVersionRef[];
  /** Parallel to `versions`; empty when bodies were not requested. */
  bodies: CfPageVersion[];
  attachments: CfAttachment[];
  comments: CfComment[];
}

async function loadPage(client: ConfluenceClient, id: string, withBodies: boolean, concurrency: number): Promise<PageData> {
  const versions = await client.versions(id);
  const bodies = withBodies
    ? await mapLimit(versions, concurrency, (version) => client.pageVersion(id, version.number))
    : [];
  const attachments = await client.attachments(id);
  const footer = await client.footerComments(id);
  const inline = await client.inlineComments(id);
  return { versions, bodies, attachments, comments: [...footer, ...inline] };
}

/** Who is seen and where, to count people (inventory) and to explain a refusal (import). */
class People {
  readonly seen = new Map<string, { count: number; roles: string[] }>();

  add(accountId: string | undefined, role: string): void {
    if (!accountId) return;
    const entry = this.seen.get(accountId) ?? { count: 0, roles: [] };
    entry.count++;
    if (entry.roles.length < 3 && !entry.roles.includes(role)) entry.roles.push(role);
    this.seen.set(accountId, entry);
  }
}

function contextFor(
  client: ConfluenceClient,
  mapping: Mapping,
  attachments: CfAttachment[],
  currentSpaceKey: string | undefined,
  confluenceSpaceKey: string | undefined,
  names: Record<string, string> = {},
  pageTitles: ReadonlyMap<string, string> = new Map(),
  extra: Pick<AdfContext, 'isSpaceHome' | 'includeTargets' | 'linkedPages' | 'spaceHomes'> = {},
): AdfContext {
  return {
    people: mapping.people,
    names,
    attachments: new Map(
      attachments.filter((a) => a.fileId).map((a) => [a.fileId, { sourceId: a.id, name: a.title }]),
    ),
    siteOrigins: [...client.siteOrigins],
    spaces: spacesFor(mapping, confluenceSpaceKey, currentSpaceKey),
    jiraKeys: mapping.jiraKeys,
    currentSpaceKey,
    pageTitles,
    ...extra,
  };
}

/** Confluence space key → Sophia space key: the mapping, plus the space being converted. */
function spacesFor(mapping: Mapping, confluenceSpaceKey: string | undefined, currentSpaceKey: string | undefined): Record<string, string> {
  return confluenceSpaceKey && currentSpaceKey ? { [confluenceSpaceKey]: currentSpaceKey, ...mapping.spaces } : mapping.spaces;
}

/**
 * Where the include / excerpt-include macros of these documents point (batch 3 §4.1). The converter is synchronous, so this
 * runs first: one read-only lookup per distinct target (space key and exact title through Confluence). A target in a space of the
 * migration mapping becomes the Sophia page (the importer's deterministic id); any other, the Confluence page. A page that is
 * not found is left out (the converter drops the macro with a warning); a lookup that fails is a warning too.
 */
async function resolveIncludes(
  client: ConfluenceClient,
  docs: unknown[],
  args: { confluenceSpaceKey: string | undefined; spaces: Readonly<Record<string, string>>; warnings: Set<string> },
): Promise<Map<string, IncludeTarget>> {
  const raws = new Set<string>();
  for (const doc of docs) for (const raw of adfIncludeTargets(doc)) raws.add(raw);
  const targets = new Map<string, IncludeTarget>();
  await mapLimit([...raws], client.concurrency, async (raw) => {
    // `SPACE:Title`, or a title of the same space (which may itself hold a colon).
    const candidates: { space: string; title: string }[] = [];
    const prefixed = /^([^\s:]{1,255}):(.+)$/.exec(raw);
    if (prefixed) candidates.push({ space: prefixed[1], title: prefixed[2].trim() });
    if (args.confluenceSpaceKey) candidates.push({ space: args.confluenceSpaceKey, title: raw });
    for (const candidate of candidates) {
      try {
        const found = await client.findPageByTitle(candidate.space, candidate.title);
        if (!found) continue;
        const sophiaSpace = args.spaces[found.spaceKey];
        targets.set(
          raw,
          sophiaSpace
            ? { title: found.title, href: pagePath(sophiaSpace, importId('confluence_page', found.id)), sophia: true }
            : { title: found.title, href: found.url, sophia: false },
        );
        return;
      } catch (error) {
        const why = error instanceof ConfluenceError && error.status > 0 ? `HTTP ${error.status}` : 'network error';
        args.warnings.add(`include target unreadable: ${raw.slice(0, 60)} (${why})`);
        return;
      }
    }
  });
  return targets;
}

/** How many source ids one GET /import/map asks for. */
const IMPORT_MAP_CHUNK = 100;

/**
 * Where the tiny, editor, folder and space links of these documents point (see adfLinkRefs). The converter is synchronous,
 * so this runs first, and it only reads: the homepage of each linked space in Confluence (GET /spaces?keys=, which also
 * answers for the old key of a renamed space), then which of the linked ids are imported into Sophia (GET /import/map) and
 * the space and title of each (GET /pages/:id). A target that is not imported, or is in the trash, is left out, so the
 * converter keeps its Confluence URL with a warning; a lookup that fails is a warning too.
 */
async function resolveLinkedPages(
  client: ConfluenceClient,
  sophia: Sophia,
  docs: unknown[],
  warnings: Set<string>,
): Promise<{ linkedPages: Map<string, LinkedPage>; spaceHomes: Map<string, string> }> {
  const contentIds = new Set<string>();
  const spaceKeys = new Set<string>();
  for (const doc of docs) {
    const refs = adfLinkRefs(doc, [...client.siteOrigins]);
    for (const id of refs.contentIds) contentIds.add(id);
    for (const key of refs.spaceKeys) spaceKeys.add(key);
  }
  const linkedPages = new Map<string, LinkedPage>();
  const spaceHomes = new Map<string, string>();
  await mapLimit([...spaceKeys], client.concurrency, async (key) => {
    try {
      const space = await client.space(key);
      if (!space.homepageId) return;
      spaceHomes.set(key, space.homepageId);
      contentIds.add(space.homepageId);
    } catch (error) {
      if (error instanceof ToolInputError) return; // no such space: the converter warns about the link
      const why = error instanceof ConfluenceError && error.status > 0 ? `HTTP ${error.status}` : 'network error';
      warnings.add(`space link unreadable: ${key.slice(0, 60)} (${why})`);
    }
  });
  if (contentIds.size === 0) return { linkedPages, spaceHomes };
  const ids = [...contentIds];
  const rows: { sourceId: string; entityId: string }[] = [];
  try {
    for (let start = 0; start < ids.length; start += IMPORT_MAP_CHUNK) {
      rows.push(...(await sophia.importMap('confluence_page', ids.slice(start, start + IMPORT_MAP_CHUNK))));
    }
  } catch (error) {
    warnings.add(`link targets unreadable: ${ids.length} id(s), Sophia import map failed (${describeError(error).slice(0, 80)})`);
    return { linkedPages, spaceHomes };
  }
  // Sophia throttles a token at a few parallel requests: keep this low.
  await mapLimit(rows, Math.min(2, client.concurrency), async (row) => {
    try {
      const page = await sophia.page(row.entityId);
      if (page.trashedAt) return;
      linkedPages.set(row.sourceId, { href: pagePath(page.space.key, page.id), title: page.title });
    } catch (error) {
      if (error instanceof SophiaApiError && error.status === 404) return;
      warnings.add(`link target unreadable: ${row.sourceId} (${describeError(error).slice(0, 80)})`);
    }
  });
  return { linkedPages, spaceHomes };
}

/** Titles of the Confluence pages the link cards of these documents point to (one GET per page id, cached by the client). */
async function linkTitles(client: ConfluenceClient, docs: unknown[], warnings: Set<string>): Promise<Map<string, string>> {
  const ids = new Set<string>();
  for (const doc of docs) for (const id of adfCardPageIds(doc, [...client.siteOrigins])) ids.add(id);
  const titles = new Map<string, string>();
  await mapLimit([...ids], client.concurrency, async (id) => {
    try {
      const title = await client.pageTitle(id);
      if (title) titles.set(id, title);
    } catch (error) {
      const why = error instanceof ConfluenceError && error.status > 0 ? `HTTP ${error.status}` : 'network error';
      warnings.add(`link title unreadable: ${id} (${why})`);
    }
  });
  return titles;
}

/** A page property, or undefined when the page has none or it cannot be read (a warning says so, the import goes on). */
async function readProperty(client: ConfluenceClient, pageId: string, key: string, warnings: Set<string>): Promise<unknown> {
  try {
    return await client.property(pageId, key);
  } catch (error) {
    if (error instanceof ConfluenceError && error.status === 404) return undefined;
    warnings.add(`property ${key} unreadable: ${error instanceof ConfluenceError ? `HTTP ${error.status}` : describeError(error)}`);
    return undefined;
  }
}

const EMOJI_PROPERTY = 'emoji-title-published';
const COVER_PROPERTY = 'cover-picture-id-published';
const DEFAULT_COVER_POSITION = 50;

/** What the cover property asks for: a file of the page (by its file id) or an image URL, and where to place it. */
export type CoverSpec = { kind: 'file'; id: string; position: number } | { kind: 'url'; url: string; position: number };

/**
 * `cover-picture-id-published`: JSON `{"id": ..., "position": n}` (as a string or an object), a plain file id or
 * an http(s) URL. Anything else is a warning, never an error. Position: 0-100, default 50.
 */
export function parseCover(value: unknown, headerImage?: { fileId?: string; position?: unknown }): { cover?: CoverSpec; warnings: string[] } {
  const warnings: string[] = [];
  let current: unknown = value ?? (headerImage?.fileId ? { id: headerImage.fileId, position: headerImage.position } : undefined);
  if (current === undefined || current === null) return { warnings };
  let position: unknown;
  let raw: string | undefined;
  for (let depth = 0; depth < 4 && raw === undefined; depth++) {
    if (typeof current === 'string') {
      const text = current.trim();
      if (!text) return { warnings };
      if (/^["{]/.test(text)) {
        try {
          current = JSON.parse(text);
          continue;
        } catch {
          /* not JSON: it is the id or URL itself */
        }
      }
      raw = text;
    } else if (typeof current === 'number' && Number.isFinite(current)) {
      raw = String(current);
    } else if (current && typeof current === 'object' && !Array.isArray(current)) {
      const row = current as Record<string, unknown>;
      position = row.position ?? position;
      current = row.id ?? row.fileId ?? row.url;
      if (current === undefined || current === null || current === '') return { warnings };
    } else {
      break;
    }
  }
  const shown = (typeof value === 'string' ? value : JSON.stringify(value) ?? '').slice(0, 60);
  if (raw === undefined || raw.length > 2000 || /\s/.test(raw)) {
    warnings.push(`cover format unknown: ${shown}`);
    return { warnings };
  }
  let place = DEFAULT_COVER_POSITION;
  if (position !== undefined && position !== null && position !== '') {
    const n = Number(position);
    if (Number.isFinite(n) && n >= 0 && n <= 100) place = Math.round(n);
    else warnings.push(`cover position out of range: ${String(position).slice(0, 20)} (using ${DEFAULT_COVER_POSITION})`);
  }
  if (/^https?:\/\//i.test(raw)) {
    try {
      return { cover: { kind: 'url', url: new URL(raw).href, position: place }, warnings };
    } catch {
      warnings.push(`cover format unknown: ${shown}`);
      return { warnings };
    }
  }
  if (!/^[\w.:-]+$/.test(raw)) {
    warnings.push(`cover format unknown: ${shown}`);
    return { warnings };
  }
  return { cover: { kind: 'file', id: raw, position: place }, warnings };
}

/** The attachment of the page a cover file id points to (its fileId, or the Confluence attachment id). */
function coverAttachment(attachments: CfAttachment[], id: string): CfAttachment | undefined {
  return attachments.find((a) => a.fileId === id || a.id === id || a.id === `att${id}`);
}

/** What the space logo is: a file of the homepage, one to download from the site, or nothing (with the reason). */
export interface SpaceLogo {
  attachment?: CfAttachment;
  remote?: RemoteLogo;
  reason?: string;
}

/**
 * The space logo of a homepage. Skips the default logos (`/images/...`, `default-space-logo`) and personal
 * spaces (`~key`: the icon is the user's avatar). A logo that is a file of the homepage is that attachment; any
 * other logo (the usual case in Confluence Cloud: an attachment of the hidden space description, or a path of
 * a shape not seen before) is returned as `remote` to download.
 */
export function spaceLogo(space: CfSpaceDetail, homepageId: string, attachments: CfAttachment[]): SpaceLogo {
  if (space.key.startsWith('~') || space.type === 'personal') return { reason: 'personal space' };
  if (!space.iconPath) return { reason: 'no logo' };
  let path = space.iconPath;
  try {
    path = new URL(space.iconPath, 'https://site.invalid').pathname;
  } catch {
    /* keep the raw path */
  }
  if (/^(\/wiki)?\/images\//.test(path) || space.iconPath.includes('default-space-logo')) return { reason: 'default logo' };
  const match = /\/download\/attachments\/(\d+)\/([^/?#]+)/.exec(path);
  if (!match) return { remote: { path: space.iconPath, known: false } };
  let name = match[2];
  try {
    name = decodeURIComponent(name);
  } catch {
    /* keep it */
  }
  if (match[1] === homepageId) {
    const found = attachments.find((a) => a.title === name || a.id === name || a.id === `att${name}`);
    if (found) return { attachment: found };
  }
  return { remote: { path: space.iconPath, known: true, contentId: match[1], fileName: name } };
}

/** Display names of the mapped people whose mentions carry no text (read only; unknown names stay out). */
async function mentionNames(client: ConfluenceClient, mapping: Mapping, docs: unknown[]): Promise<Record<string, string>> {
  const ids = new Set<string>();
  for (const doc of docs) for (const id of adfAccountIds(doc, true)) if (mapping.people[id]) ids.add(id);
  const names: Record<string, string> = {};
  await mapLimit([...ids], client.concurrency, async (id) => {
    const { displayName } = await client.user(id);
    if (displayName) names[id] = displayName;
  });
  return names;
}

const MENTION_TOKEN = /@\[([^\]]*)\]\(user:([0-9a-fA-F-]{36})\)/g;

/**
 * For a reconversion: the names of the people mentioned WITHOUT a name in Confluence, as the stored Sophia bodies already
 * show them. At import time those names were asked to Confluence, which may answer something else today for the same
 * account (for example "Name (Unlicensed)" once the account loses its licence), and a reconversion must not rewrite every
 * version for that. For each such person who is mapped, the label Sophia has for their user, leaving out the names that
 * mentions WITH a name give them (those are not the asked name), unless nothing else is left: the current Confluence name
 * when it is one of them, else the most used (newest versions first on a tie). A person Sophia shows nowhere keeps the
 * Confluence name.
 */
export function keepSophiaMentionNames(
  asked: Readonly<Record<string, string>>,
  storedBodies: readonly string[],
  people: Readonly<Record<string, string>>,
  docs: readonly unknown[],
): Record<string, string> {
  const labels = new Map<string, Map<string, number>>();
  for (const body of [...storedBodies].reverse()) {
    for (const match of body.matchAll(MENTION_TOKEN)) {
      const userId = match[2].toLowerCase();
      const counts = labels.get(userId) ?? new Map<string, number>();
      counts.set(match[1], (counts.get(match[1]) ?? 0) + 1);
      labels.set(userId, counts);
    }
  }
  const explicit = new Map<string, Set<string>>();
  const silent = new Set<string>();
  for (const doc of docs) {
    for (const id of adfAccountIds(doc, true)) silent.add(id);
    for (const [id, texts] of adfMentionTexts(doc)) for (const text of texts) (explicit.get(id) ?? explicit.set(id, new Set()).get(id)!).add(text);
  }
  const names: Record<string, string> = { ...asked };
  for (const accountId of silent) {
    const userId = people[accountId]?.toLowerCase();
    const counts = userId ? labels.get(userId) : undefined;
    if (!counts) continue;
    const others = [...counts].filter(([label]) => !explicit.get(accountId)?.has(label));
    const candidates = others.length > 0 ? others : [...counts];
    const current = asked[accountId];
    if (current !== undefined && candidates.some(([label]) => label === current)) continue;
    // Map order is first seen, newest version first; sort is stable, so a tie keeps that order.
    names[accountId] = [...candidates].sort((a, b) => b[1] - a[1])[0][0];
  }
  return names;
}

const megabytes = (bytes: number) => `${Math.round((bytes / MB) * 10) / 10} MB`;

/** "toc ×3" lines, biggest first. */
function countKinds(warnings: Iterable<string>): string[] {
  const counts = new Map<string, number>();
  for (const warning of warnings) counts.set(warningKind(warning), (counts.get(warningKind(warning)) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]).map(([kind, count]) => `${kind} ×${count}`);
}

/** A Sophia page uuid or a Confluence content id (digits). */
const rootParentSchema = z
  .string()
  .trim()
  .refine((value) => /^\d+$/.test(value) || z.uuid().safeParse(value).success, 'Expected a Sophia page uuid or a Confluence content id (digits).');

// ------------------------------------------------------------------- tools ----

export function registerConfluenceTools(server: McpServer, sophia: Sophia, config: ToolConfig): void {
  /** Link titles live as long as the server process (see ConfluenceClient.pageTitle). */
  const titleCache = new Map<string, string | null>();
  server.registerTool(
    'confluence_inventory',
    {
      title: 'Inventory a Confluence space',
      description:
        NEEDS_CONFLUENCE +
        'Lists every current page and folder of a space in import order (parents before children) with author, dates, number of versions, attachments (count and bytes) and comments, the archived/trashed counts, and every person seen (authors of pages, versions, files and comments, and mentions) with display name, email when the profile shows it, and how many times they appear. It also reports the space name and its homepageId (the page to import first when everything goes into one Sophia space). Writes it all as JSON to out_path and answers only a short summary, so you can plan the migration (people mapping, order) without reading the data. It reads every version body to find mentions, so a big space takes a while (scan_mentions=false skips that). Writes nothing to Confluence or Sophia.',
      inputSchema: {
        space_key: z.string().trim().min(1).max(255).describe('Confluence space key, e.g. ENG (case sensitive).'),
        out_path: z.string().trim().min(1).max(1024).regex(/\.json$/i, 'out_path must end in .json.').describe('Where to write the JSON file (absolute path ending in .json; folders are created). An existing file is not overwritten unless overwrite is true.'),
        overwrite: z.boolean().default(false).describe('Allow replacing an existing out_path file.'),
        scan_mentions: z.boolean().default(true).describe('Read every version body to find @mentions (slower, more complete people list).'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (input) =>
      run(async () => {
        const outFile = absolutePath(input.out_path);
        if (!input.overwrite && (await stat(outFile).then(() => true, () => false))) {
          throw new ToolInputError(`${outFile} already exists. Nothing was written. Pick another out_path or pass overwrite: true.`);
        }
        const client = confluenceClient(config, titleCache);
        const space = await client.space(input.space_key);
        const pages = await client.spacePages(space.id, 'current');
        const count = async (status: 'archived' | 'trashed') => {
          try {
            return (await client.spacePages(space.id, status)).length;
          } catch {
            return null;
          }
        };
        const archived = await count('archived');
        const trashed = await count('trashed');

        // Folders show up only as parents: follow them up until none is new.
        const nodes = new Map<string, CfNode>(pages.map((page) => [page.id, page]));
        for (let pending = missingFolders(nodes); pending.length > 0; pending = missingFolders(nodes)) {
          for (const folder of await mapLimit(pending, client.concurrency, (id) => client.folder(id))) nodes.set(folder.id, folder);
        }
        const ordered = importOrder([...nodes.values()]);

        const people = new People();
        const rows = await mapLimit(ordered, client.concurrency, async (item) => {
          people.add(item.authorId, 'author');
          if (item.type === 'folder') {
            return { ...rowOf(item), versionCount: 1, attachmentCount: 0, attachmentBytes: 0, footerCommentCount: 0, inlineCommentCount: 0 };
          }
          const data = await loadPage(client, item.id, input.scan_mentions, 1);
          for (const version of data.versions) people.add(version.authorId, 'version author');
          for (const attachment of data.attachments) people.add(attachment.authorId, 'attachment uploader');
          for (const comment of data.comments) {
            people.add(comment.authorId, 'comment author');
            for (const id of adfAccountIds(comment.adf)) people.add(id, 'mention');
          }
          for (const body of data.bodies) for (const id of adfAccountIds(body.adf)) people.add(id, 'mention');
          return {
            ...rowOf(item),
            versionCount: data.versions.length,
            attachmentCount: data.attachments.length,
            attachmentBytes: data.attachments.reduce((sum, a) => sum + a.fileSize, 0),
            footerCommentCount: data.comments.filter((c) => c.kind === 'footer').length,
            inlineCommentCount: data.comments.filter((c) => c.kind === 'inline').length,
          };
        });

        const accountIds = [...people.seen.keys()];
        const users = await mapLimit(accountIds, client.concurrency, (id) => client.user(id));
        const peopleRows = users
          .map((user) => ({ ...user, seen: people.seen.get(user.accountId)?.count ?? 0 }))
          .sort((a, b) => b.seen - a.seen);

        const sum = (pick: (row: (typeof rows)[number]) => number) => rows.reduce((total, row) => total + pick(row), 0);
        const totals = {
          pages: rows.filter((row) => row.type === 'page').length,
          folders: rows.filter((row) => row.type === 'folder').length,
          archived,
          trashed,
          versions: sum((row) => row.versionCount),
          attachments: sum((row) => row.attachmentCount),
          attachmentBytes: sum((row) => row.attachmentBytes),
          footerComments: sum((row) => row.footerCommentCount),
          inlineComments: sum((row) => row.inlineCommentCount),
        };
        const path = outFile;
        await mkdir(dirname(path), { recursive: true });
        await writeFile(
          path,
          JSON.stringify({ generatedAt: new Date().toISOString(), space, totals, items: rows, people: peopleRows }, null, 2),
          'utf8',
        );
        return [
          `Space ${space.key} (${space.name}), homepage ${space.homepageId || 'unknown'}: ${totals.pages} pages, ${totals.folders} folders · archived ${archived ?? '?'}, trashed ${trashed ?? '?'}`,
          `${totals.versions} versions · ${totals.attachments} files (${megabytes(totals.attachmentBytes)}) · ${totals.footerComments + totals.inlineComments} comments (${totals.footerComments} footer, ${totals.inlineComments} inline)`,
          `${peopleRows.length} people (${peopleRows.filter((p) => p.email).length} with a visible email)${input.scan_mentions ? '' : '; mentions NOT scanned'}`,
          `Written to ${path}`,
        ].join('\n');
      }),
  );

  server.registerTool(
    'confluence_feature_scan',
    {
      title: 'Count the Confluence features a space or a list of pages uses',
      description:
        NEEDS_CONFLUENCE +
        'Read only. Fetches ONLY the current version body of each current page of a space (space_key, personal ~keys included; folders are skipped) or of each page in page_ids (up to 500 ids, for archived pages), and counts, per feature, the total occurrences and the number of distinct pages, with up to 5 example pages (id and title). Features: every node and mark type, tables (header row/column, merged and colored cells, widths, layout, rich cells, dates/statuses/mentions in cells), layouts (columns and widths), panels, expands, media, text colors and other marks, status, dates, emoji (in headings, in cells, kinds), mentions, cards (hostname only), extensions (macro keys), heading levels, code languages, task and decision lists. Also reads the labels of each page (names and prefixes global/my/team: how many pages have labels, and which). Writes JSON to out_path and answers the top 25 features by number of pages. It never writes body text, link paths, emails or account ids. Writes nothing to Confluence or Sophia.',
      inputSchema: {
        space_key: z.string().trim().min(1).max(255).optional().describe('Confluence space key (case sensitive; personal spaces start with ~). Give this or page_ids.'),
        page_ids: z.array(z.string().trim().regex(/^\d+$/, 'A Confluence page id is a number.')).min(1).max(500).optional().describe('Confluence page ids (up to 500), e.g. archived pages. Give this or space_key.'),
        out_path: z.string().trim().min(1).max(1024).regex(/\.json$/i, 'out_path must end in .json.').describe('Where to write the JSON file (absolute path ending in .json; folders are created). An existing file is not overwritten unless overwrite is true.'),
        overwrite: z.boolean().default(false).describe('Allow replacing an existing out_path file.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (input) =>
      run(async () => {
        if (!input.space_key === !input.page_ids) throw new ToolInputError('Give exactly one of space_key or page_ids.');
        const outFile = absolutePath(input.out_path);
        if (!input.overwrite && (await stat(outFile).then(() => true, () => false))) {
          throw new ToolInputError(`${outFile} already exists. Nothing was written. Pick another out_path or pass overwrite: true.`);
        }
        const client = confluenceClient(config, titleCache);
        let source: { key: string; name: string } | 'page_ids';
        let targets: { id: string; title?: string }[];
        if (input.space_key) {
          const space = await client.space(input.space_key);
          source = { key: space.key, name: space.name };
          targets = (await client.spacePages(space.id, 'current')).filter((node) => node.type === 'page').map((node) => ({ id: node.id, title: node.title }));
        } else {
          source = 'page_ids';
          targets = [...new Set(input.page_ids)].map((id) => ({ id }));
        }
        const tally = new FeatureTally();
        const labelTally = new LabelTally();
        const failed: { id: string; reason: string }[] = [];
        let scanned = 0;
        await mapLimit(targets, client.concurrency, async (target) => {
          let title = target.title ?? '';
          try {
            const body = await client.pageVersion(target.id);
            title = target.title ?? body.title;
            tally.add({ id: target.id, title }, scanAdf(body.adf));
            scanned++;
          } catch (error) {
            failed.push({ id: target.id, reason: describeError(error).slice(0, 160) });
            return;
          }
          try {
            labelTally.add(await client.labels(target.id));
          } catch (error) {
            failed.push({ id: target.id, reason: `labels: ${error instanceof ConfluenceError && error.status ? error.status : 'error'}` });
          }
        });
        failed.sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));
        await mkdir(dirname(outFile), { recursive: true });
        await writeFile(
          outFile,
          JSON.stringify({ generatedAt: new Date().toISOString(), space: source, pagesScanned: scanned, pagesFailed: failed, labels: labelTally, features: tally }, null, 2),
          'utf8',
        );
        const top = tally.sorted().slice(0, 25).map(([name, stats]) => `${name}: ${stats.pages} pages, ${stats.total} total`);
        return [
          `${source === 'page_ids' ? 'Page list' : `Space ${source.key} (${source.name})`}: ${scanned} pages scanned, ${failed.length} failed${failed.length ? ` (first: ${failed[0].id} ${failed[0].reason})` : ''}`,
          `labels: ${labelTally.pagesWithLabels} pages with labels, ${labelTally.labelsTotal} in total (${Object.entries(labelTally.toJSON().prefixes).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'})`,
          `${tally.features.size} distinct features. Top ${top.length} by number of pages:`,
          ...top,
          `Written to ${outFile}`,
        ].join('\n');
      }),
  );

  server.registerTool(
    'confluence_preview',
    {
      title: 'Preview a Confluence page as Sophia Markdown',
      description:
        NEEDS_CONFLUENCE +
        'Converts one page (or one version of it) to Sophia Markdown with the same code the import uses, and shows the result with the conversion warnings (dropped macros, unmapped people, missing files, links left as they were, approximated colors, unmapped emoji, flattened nested tables, text colors, nested expands, cards and panels that could not be kept). Tables, columns, chips, figures (image size, alignment, caption), text color, highlight, underline, block alignment and indentation, toc / children / pages-by-label / recent-pages / contributors blocks, details (expands), link cards and embeds and custom panels show in the Sophia body syntax; the recently-updated, recently-updated-dashboard and contributors macros become blocks, and include / excerpt-include become a link to the page they show, which is looked up in Confluence by space key and title. The title shows its emoji (property emoji-title-published). Truncated to about 4000 characters. Use it to check the conversion before importing. Writes nothing.',
      inputSchema: {
        page_id: z.string().trim().regex(/^\d+$/, 'A Confluence page id is a number.').describe('Confluence page id.'),
        version: z.number().int().min(1).optional().describe('Version number; default the current one.'),
        mapping_path: z.string().trim().min(1).max(1024).describe('Path of the mapping JSON file (people, spaces, jiraKeys).'),
      },
      annotations: { ...READ, openWorldHint: true },
    },
    (input) =>
      run(async () => {
        const client = confluenceClient(config, titleCache);
        const mapping = await loadMapping(input.mapping_path);
        const page = await client.page(input.page_id);
        const spaceDetail = await client.spaceDetail(page.spaceId);
        const confluenceSpace = spaceDetail.key;
        const [body, attachments] = await Promise.all([client.pageVersion(input.page_id, input.version), client.attachments(input.page_id)]);
        const names = await mentionNames(client, mapping, [body.adf]);
        const propertyWarnings = new Set<string>();
        const pageTitles = await linkTitles(client, [body.adf], propertyWarnings);
        const emoji = parseEmojiProperty(await readProperty(client, input.page_id, EMOJI_PROPERTY, propertyWarnings));
        const includeTargets = await resolveIncludes(client, [body.adf], {
          confluenceSpaceKey: confluenceSpace,
          spaces: spacesFor(mapping, confluenceSpace, mapping.spaces[confluenceSpace]),
          warnings: propertyWarnings,
        });
        const linked = await resolveLinkedPages(client, sophia, [body.adf], propertyWarnings);
        const ctx = contextFor(client, mapping, attachments, mapping.spaces[confluenceSpace], confluenceSpace, names, pageTitles, {
          isSpaceHome: spaceDetail.homepageId === input.page_id,
          includeTargets,
          ...linked,
        });
        const { markdown, warnings } = adfToMarkdown(body.adf, ctx, 'page');
        const unique = [...new Set([...propertyWarnings, ...warnings])];
        const cut = markdown.length > PREVIEW_CHARS;
        return [
          `"${withTitleEmoji(body.title, emoji)}" · page ${input.page_id} · version ${input.version ?? `${page.version.number} (current)`} · ${Buffer.byteLength(markdown)} bytes · ${unique.length} warning(s)`,
          unique.length > 0 ? `Warnings: ${countKinds(unique).join(', ')}\n${unique.slice(0, 10).map((w) => `- ${w}`).join('\n')}` : 'Warnings: none',
          '--- markdown ---',
          cut ? `${markdown.slice(0, PREVIEW_CHARS)}\n… (cut: ${markdown.length - PREVIEW_CHARS} more characters)` : markdown,
        ].join('\n');
      }),
  );

  server.registerTool(
    'import_confluence_page',
    {
      title: 'Import a Confluence page or folder into Sophia (import)',
      description:
        NEEDS_CONFLUENCE +
        'Needs a Sophia token with the import:write scope whose owner is a global admin. Reads ONE page (or folder) from Confluence and imports it into the Sophia space space_key (created with import_create_space): ALL its versions converted to Sophia Markdown (rich tables, columns, figures with size and caption, text color, highlight, underline, indentation, toc / children / pages-by-label / recent-pages / contributors, expands as details, link cards, embeds and custom panels use the Sophia HTML-like body syntax, see confluence_preview) with their authors and dates, its files (downloaded and uploaded by their uploaders with their dates; the page is created first, because files need it) and its comments (footer and inline, replies included; inline ones start with a quote of the text they were about; resolved ones too). A folder becomes a page with an empty body. The parent must already be imported (import parents first, in the order confluence_inventory gives), else it says so; a parent that is not published (a draft, or deleted) can never be, so the page then goes where a top-level one would (root_parent_id, or the root of the space) with a warning. BEFORE writing anything it checks that every person the page needs (authors of the page, versions, files and comments, and everybody mentioned) is in mapping.people, and if not it lists the missing accountIds and writes nothing. Also, for pages: the title emoji (property emoji-title-published) is prefixed to the title of every version; the cover (property cover-picture-id-published: an attachment of the page or an image URL, which is downloaded and imported as one more file) and, for the homepage of a space, the space logo as the page icon are set after the files; links to Confluence pages use the page title as their text; tiny (/wiki/x/…), editor (pages/edit-v2/<id>), folder and space links become internal links when their target is already imported, else they keep the Confluence URL with a warning. Idempotent: running it again only appends versions the page does not have yet (files and comments are matched by their Confluence id; cover, icon and labels are set again). The page labels are copied too (names normalized: lowercase, a-z 0-9 . _ -; personal "my" labels are skipped; the set is always sent, an empty one too, so every run REPLACES the labels of the Sophia page with the Confluence ones; an older Sophia without label routes only gets a warning). A page that is archived in Confluence (status archived; folders are never archived) is archived in Sophia at the very end, after everything else, with PUT /import/pages/:id/archive: the archiver and the date are the author and date of the LAST Confluence version (the version Confluence creates when archiving; with a single version there is no better data); only that page is archived, not its children, and a re-run answers `archived: already`. Answers a short summary with warning counts and the lines `title emoji`, `cover` (set, none or failed), `icon` and `labels`, plus `archived` (set, already or failed) for archived pages. For one Sophia space that holds many Confluence spaces ("Legacy"), import each space homepage with title = the space name, then everything else with root_parent_id = that homepage.',
      inputSchema: {
        content_id: z.string().trim().regex(/^\d+$/, 'A Confluence content id is a number.').describe('Confluence page or folder id.'),
        content_type: z.enum(['page', 'folder']),
        space_key: spaceKeySchema.describe('SOPHIA space key to import into (not the Confluence key).'),
        mapping_path: z.string().trim().min(1).max(1024).describe('Path of the mapping JSON file: {"people": {accountId: sophiaUserUuid}, "spaces": {CONFLUENCE_KEY: SOPHIA_KEY}, "jiraKeys": {JIRA_KEY: KANBIO_KEY}}.'),
        title: z.string().trim().min(1).max(200).optional().describe('Optional. Replaces the title of EVERY version it sends (pages and folders), so the history shows no title change, e.g. to name a space homepage after its space. On a re-run it applies to the appended versions too. Omit it to keep the Confluence titles.'),
        root_parent_id: rootParentSchema.optional().describe('Optional. Parent used ONLY when the Confluence page/folder has no page/folder parent, or its parent is not published (a draft or deleted page; otherwise ignored): a Sophia page uuid, or the Confluence content id (digits) of a page already imported. A Confluence id that is not imported yet is refused and nothing is written. Without it a top-level item goes to the root of the space.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (input) => run(() => importContent(sophia, config, input, titleCache)),
  );

  server.registerTool(
    'import_reconvert_page',
    {
      title: 'Convert an imported Confluence page again (import)',
      description:
        NEEDS_CONFLUENCE +
        'Needs a Sophia token with the import:write scope whose owner is a global admin. For a page that was imported with an older converter (for example a space home that lost its recently-updated list, or a page whose tiny, editor, folder or space links were left as Confluence URLs because their targets were not imported yet): reads the page and ALL its versions from Confluence again, converts them with the current converter and replaces the body of every Sophia version in place with PUT /import/pages/:id/bodies. Authors, dates, version numbers, titles, comments, files, labels, cover, icon, archived state and position do not change, and nothing is purged. Mentions that carry no name in Confluence keep the name the Sophia body already shows (Confluence may answer another name today, such as "Name (Unlicensed)"), so they do not change either. The title of each Sophia version is kept as it is. It refuses, writing nothing, when the page is a folder, is not imported, has a different number of versions in Confluence and in Sophia, or when Sophia answers 409 IMPORT_PAGE_NOT_RECONVERTIBLE (the page was not created by the import, or somebody saved a version in Sophia after it). dry_run writes nothing: it converts, compares each version with the body Sophia has now and says which versions would change, with the conversion warnings. Idempotent: running it twice leaves the same bodies. mapping_path is the same file import_confluence_page takes (people, spaces, jiraKeys).',
      inputSchema: {
        content_id: z.string().trim().regex(/^\d+$/, 'A Confluence page id is a number.').describe('Confluence page id (the page must already be imported).'),
        mapping_path: z.string().trim().min(1).max(1024).describe('Path of the mapping JSON file: {"people": {accountId: sophiaUserUuid}, "spaces": {CONFLUENCE_KEY: SOPHIA_KEY}, "jiraKeys": {JIRA_KEY: KANBIO_KEY}}.'),
        dry_run: z.boolean().optional().describe('Default false. true: write nothing, report which versions would change and the warnings.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (input) => run(() => reconvertPage(sophia, config, input, titleCache)),
  );
}

interface ReconvertInput {
  content_id: string;
  mapping_path: string;
  dry_run?: boolean;
}

/** Normalizes line ends and the final newline, so a body that only differs in them counts as the same. */
const sameBody = (a: string, b: string): boolean => a.replace(/\r\n/g, '\n').trim() === b.replace(/\r\n/g, '\n').trim();

/** The first line where two bodies differ, for the dry run. */
function firstDifference(before: string, after: string): string {
  const a = before.replace(/\r\n/g, '\n').trim().split('\n');
  const b = after.replace(/\r\n/g, '\n').trim().split('\n');
  const line = a.findIndex((text, index) => text !== b[index]);
  const at = line === -1 ? Math.min(a.length, b.length) : line;
  const cut = (text: string | undefined) => (text === undefined ? '(end)' : text.length > 100 ? `${text.slice(0, 100)}…` : text);
  return `line ${at + 1}: "${cut(a[at])}" → "${cut(b[at])}"`;
}

async function reconvertPage(sophia: Sophia, config: ToolConfig, input: ReconvertInput, titleCache: Map<string, string | null>): Promise<string> {
  const client = confluenceClient(config, titleCache);
  const mapping = await loadMapping(input.mapping_path);

  // 1. Confluence: a page, not a folder.
  let info: Awaited<ReturnType<ConfluenceClient['page']>>;
  try {
    info = await client.page(input.content_id);
  } catch (error) {
    if (error instanceof ConfluenceError && error.status === 404) {
      const folder = await client.folder(input.content_id).then(() => true, () => false);
      if (folder) {
        throw new ToolInputError(`Confluence ${input.content_id} is a folder: folders have no body, so there is nothing to convert again. Nothing was changed.`);
      }
    }
    throw error;
  }

  // 2. Sophia: imported, and the same number of versions.
  const [row] = await sophia.importMap('confluence_page', [input.content_id]);
  if (!row) {
    throw new ToolInputError(`Confluence page ${input.content_id} is not imported into Sophia (no import map row), so there is nothing to convert again. Import it with import_confluence_page. Nothing was changed.`);
  }
  const pageId = row.entityId;
  const [sophiaPage, sophiaVersions] = await Promise.all([sophia.page(pageId), sophia.versions(pageId)]);
  const stored = [...sophiaVersions].sort((a, b) => a.version - b.version);
  const versions = await client.versions(input.content_id);
  if (versions.length === 0) throw new ToolInputError(`Confluence page ${input.content_id} has no versions.`);
  if (versions.length !== stored.length) {
    const edited =
      stored.length > versions.length
        ? ` Sophia has MORE versions than Confluence, which almost always means somebody saved a version of this page in Sophia after the import (it was edited in Sophia), so converting it again would overwrite their work. If those edits can be lost, import_purge_page and import_confluence_page bring it back from Confluence.`
        : ` Run import_confluence_page to append the missing versions, then try again.`;
    throw new ToolInputError(
      `Confluence has ${versions.length} version(s) of page ${input.content_id} and Sophia has ${stored.length} (page ${pageId}). They have to match to replace the bodies one by one, so nothing was changed.${edited}`,
    );
  }

  // 3. Convert with the current converter (reads only).
  const warnings = new Set<string>();
  const spaceDetail = await client.spaceDetail(info.spaceId);
  const bodies = await mapLimit(versions, client.concurrency, (version) => client.pageVersion(input.content_id, version.number));
  const attachments = await client.attachments(input.content_id);
  const docs = bodies.map((body) => body.adf);
  // The bodies Sophia has now: the dry run compares with them, and mentions keep the names they show.
  const current = await mapLimit(stored, Math.min(2, client.concurrency), (version) => sophia.version(pageId, version.version));
  const names = keepSophiaMentionNames(
    await mentionNames(client, mapping, docs),
    current.map((version) => version.body ?? ''),
    mapping.people,
    docs,
  );
  const pageTitles = await linkTitles(client, docs, warnings);
  const sophiaSpace = sophiaPage.space.key;
  const includeTargets = await resolveIncludes(client, docs, {
    confluenceSpaceKey: spaceDetail.key,
    spaces: spacesFor(mapping, spaceDetail.key, sophiaSpace),
    warnings,
  });
  const linked = await resolveLinkedPages(client, sophia, docs, warnings);
  const ctx = contextFor(client, mapping, attachments, sophiaSpace, spaceDetail.key, names, pageTitles, {
    isSpaceHome: spaceDetail.homepageId === input.content_id,
    includeTargets,
    ...linked,
  });
  const payload = stored.map((version, index) => {
    const converted = adfToMarkdown(bodies[index].adf, ctx, 'page');
    for (const warning of converted.warnings) warnings.add(warning);
    const bytes = Buffer.byteLength(converted.markdown, 'utf8');
    if (bytes > PAGE_BODY_MAX_BYTES) {
      throw new ToolInputError(
        `Version ${versions[index].number} of "${info.title}" converts to ${Math.round(bytes / 1000)} kB, over Sophia's ${PAGE_BODY_MAX_BYTES / 1000} kB page limit. Nothing was written.`,
      );
    }
    return { title: version.title, body: converted.markdown };
  });
  const unique = [...warnings];
  const warningLines = unique.length > 0 ? `warnings: ${countKinds(unique).join(', ')}\nfirst ${Math.min(5, unique.length)}: ${unique.slice(0, 5).join(' | ')}` : 'warnings: none';
  const head = `"${info.title}" · Confluence ${input.content_id} → ${pageId} · ${pagePath(sophiaSpace, pageId)}`;

  // 4. Dry run: compare with what Sophia has now, write nothing.
  if (input.dry_run) {
    const changed = payload.flatMap((item, index) => (sameBody(current[index].body, item.body) ? [] : [index]));
    return [
      head,
      `DRY RUN, nothing was written: ${changed.length} of ${payload.length} version(s) would change${changed.length === 0 ? ' (the bodies are already what the current converter writes)' : ''}`,
      ...changed.slice(0, 10).map((index) => `- version ${stored[index].version}: ${firstDifference(current[index].body, payload[index].body)}`),
      ...(changed.length > 10 ? [`… ${changed.length - 10} more`] : []),
      warningLines,
    ].join('\n');
  }

  // 5. Write: the API checks that the page came from the import and was never edited in Sophia (409 otherwise).
  const answer = await sophia.importReconvertBodies(pageId, payload);
  const changedVersions = [...(answer.changedVersions ?? [])].sort((a, b) => a - b);
  const outcome =
    changedVersions.length === 0
      ? `reconverted: no version changed (all ${payload.length} bodies were already what the current converter writes)`
      : `reconverted: ${changedVersions.length} of ${payload.length} version(s) changed: ${changedVersions.join(', ')}; bodies replaced in place (authors, dates, comments, files, labels, cover and icon untouched)`;
  return [head, outcome, warningLines].join('\n');
}

// -------------------------------------------------------------- inventory ----

function rowOf(item: CfNode) {
  return {
    id: item.id,
    type: item.type,
    title: item.title,
    parentId: item.parentId,
    parentType: item.parentType,
    authorId: item.authorId ?? null,
    createdAt: item.createdAt ?? null,
  };
}

/** Folder ids that are a parent of something but are not in the map yet. */
function missingFolders(nodes: Map<string, CfNode>): string[] {
  const missing = new Set<string>();
  for (const item of nodes.values()) {
    if (item.parentType === 'folder' && item.parentId && !nodes.has(item.parentId)) missing.add(item.parentId);
  }
  return [...missing];
}

/** Parents before children, siblings in the order the API gave them. */
export function importOrder(items: CfNode[]): CfNode[] {
  const ids = new Set(items.map((item) => item.id));
  const children = new Map<string | null, CfNode[]>();
  for (const item of items) {
    const parent = item.parentId && ids.has(item.parentId) ? item.parentId : null;
    const list = children.get(parent) ?? [];
    list.push(item);
    children.set(parent, list);
  }
  const out: CfNode[] = [];
  const seen = new Set<string>();
  const walk = (parent: string | null) => {
    for (const item of children.get(parent) ?? []) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
      walk(item.id);
    }
  };
  walk(null);
  // Anything left sits in a parent cycle: keep it rather than lose it.
  for (const item of items) if (!seen.has(item.id)) out.push(item);
  return out;
}

// ----------------------------------------------------------------- import ----

/**
 * Why a parent that is not imported can never be: a short reason when Confluence does not serve it as published
 * (a draft or trashed status, or 404/403, which is what a draft of somebody else or a deleted page answers), or
 * undefined when it is a published page or folder that only has to be imported first. Other errors are thrown.
 */
async function parentNotPublished(client: ConfluenceClient, id: string, type: 'page' | 'folder'): Promise<string | undefined> {
  try {
    const parent = type === 'folder' ? await client.folder(id) : await client.page(id);
    const status = (parent as { status?: string }).status;
    return status === 'draft' || status === 'trashed' ? status : undefined;
  } catch (error) {
    if (error instanceof ConfluenceError && (error.status === 404 || error.status === 403)) {
      return `a draft or deleted page: Confluence answers ${error.status}`;
    }
    throw error;
  }
}

interface ImportInput {
  content_id: string;
  content_type: 'page' | 'folder';
  space_key: string;
  mapping_path: string;
  title?: string;
  root_parent_id?: string;
}

async function importContent(sophia: Sophia, config: ToolConfig, input: ImportInput, titleCache: Map<string, string | null>): Promise<string> {
  const client = confluenceClient(config, titleCache);
  const mapping = await loadMapping(input.mapping_path);
  const isFolder = input.content_type === 'folder';

  // 1. What Confluence has.
  const info = isFolder ? await client.folder(input.content_id) : await client.page(input.content_id);
  const title = input.title ?? (info.title || `Untitled ${input.content_id}`);
  const parentId = info.parentId && (info.parentType === 'page' || info.parentType === 'folder') ? info.parentId : null;

  // 2. The parent has to be there already (no writes yet). A parent that is not published (a draft, or gone)
  // can never be imported, so the page is placed as if it had no parent, and a warning says so.
  let parentSophiaId: string | undefined;
  let unpublishedParent: string | undefined;
  if (parentId) {
    const [row] = await sophia.importMap('confluence_page', [parentId]);
    if (row) {
      parentSophiaId = row.entityId;
    } else {
      unpublishedParent = await parentNotPublished(client, parentId, info.parentType === 'folder' ? 'folder' : 'page');
      if (!unpublishedParent) {
        throw new ToolInputError(
          `The parent of "${title}" (Confluence ${info.parentType} ${parentId}) is not imported yet. Import it first with import_confluence_page (content_type "${info.parentType}", content_id "${parentId}"), then this one. Nothing was written.`,
        );
      }
      if (input.root_parent_id) parentSophiaId = await resolveRootParent(sophia, input.root_parent_id, title);
    }
  } else if (input.root_parent_id) {
    parentSophiaId = await resolveRootParent(sophia, input.root_parent_id, title);
  }

  let confluenceSpace: string | undefined;
  let spaceDetail: CfSpaceDetail | undefined;
  let data: PageData;
  if (isFolder) {
    data = { versions: [], bodies: [], attachments: [], comments: [] };
  } else {
    const pageInfo = info as Awaited<ReturnType<ConfluenceClient['page']>>;
    spaceDetail = await client.spaceDetail(pageInfo.spaceId);
    confluenceSpace = spaceDetail.key;
    data = await loadPage(client, input.content_id, true, client.concurrency);
    if (data.versions.length === 0) throw new ToolInputError(`Confluence page ${input.content_id} has no versions to import.`);
  }

  // 3. Everybody the page needs must be mapped, before anything is written.
  const people = new People();
  if (isFolder) {
    people.add(info.authorId, 'folder author');
  } else {
    people.add(data.versions[0].authorId ?? info.authorId, 'page creator');
    for (const version of data.versions) people.add(version.authorId, `author of version ${version.number}`);
    for (const attachment of data.attachments) people.add(attachment.authorId, `uploader of "${attachment.title}"`);
    for (const comment of data.comments) {
      people.add(comment.authorId, `author of ${comment.kind} comment ${comment.id}`);
      for (const id of adfAccountIds(comment.adf)) people.add(id, `mentioned in comment ${comment.id}`);
    }
    data.bodies.forEach((body, index) => {
      for (const id of adfAccountIds(body.adf)) people.add(id, `mentioned in version ${data.versions[index].number}`);
    });
  }
  const unmapped = [...people.seen].filter(([id]) => !mapping.people[id]);
  const noAuthor = !isFolder && (data.comments.some((c) => !c.authorId) || data.attachments.some((a) => !a.authorId));
  if (unmapped.length > 0) {
    const lines = unmapped.slice(0, 30).map(([id, entry]) => `- ${id} (${entry.roles.join('; ')})`);
    throw new ToolInputError(
      `${unmapped.length} person(s) needed by "${title}" are not in mapping.people, so NOTHING was written:\n${lines.join('\n')}${unmapped.length > 30 ? `\n… ${unmapped.length - 30} more` : ''}\nAdd them to the mapping file (accountId → Sophia user id; import_ensure_user creates people) and run this again.`,
    );
  }
  if (noAuthor) {
    throw new ToolInputError(`A file or comment of "${title}" has no author in Confluence, so it cannot be attributed to anybody. Nothing was written.`);
  }

  // 4. Convert (no writes yet): a version too big stops everything here.
  const warnings = new Set<string>();
  if (info.parentId && !parentId) {
    warnings.add(`parent not page or folder: ${info.parentType ?? 'unknown'} ${info.parentId} cannot be imported, so the page went ${parentSophiaId ? 'under root_parent_id' : 'to the root of the space'}`);
  }
  if (unpublishedParent) {
    warnings.add(`parent not published: ${info.parentType} ${parentId} (${unpublishedParent}) cannot be imported, so the page went ${parentSophiaId ? 'under root_parent_id' : 'to the root of the space'}`);
  }
  let importVersions: ImportVersion[];
  const allDocs = [...data.bodies.map((b) => b.adf), ...data.comments.map((c) => c.adf)];
  const names = await mentionNames(client, mapping, allDocs);
  const pageTitles = await linkTitles(client, allDocs, warnings);
  const includeTargets = await resolveIncludes(client, allDocs, {
    confluenceSpaceKey: confluenceSpace,
    spaces: spacesFor(mapping, confluenceSpace, input.space_key),
    warnings,
  });
  const linked = await resolveLinkedPages(client, sophia, allDocs, warnings);
  const ctx = contextFor(client, mapping, data.attachments, input.space_key, confluenceSpace, names, pageTitles, {
    isSpaceHome: spaceDetail ? spaceDetail.homepageId === input.content_id : undefined,
    includeTargets,
    ...linked,
  });

  // Title emoji, cover and space logo (reads only; a property that cannot be read or understood is a warning).
  let emoji: string | undefined;
  let cover: CoverSpec | undefined;
  let logo: SpaceLogo = { reason: 'not the homepage of its space' };
  if (!isFolder) {
    const pageInfo = info as Awaited<ReturnType<ConfluenceClient['page']>>;
    const emojiValue = await readProperty(client, input.content_id, EMOJI_PROPERTY, warnings);
    emoji = parseEmojiProperty(emojiValue);
    if (emojiValue !== undefined && emojiValue !== null && emojiValue !== '' && !emoji) {
      warnings.add(`title emoji unrecognized: ${(typeof emojiValue === 'string' ? emojiValue : JSON.stringify(emojiValue)).slice(0, 40)}`);
    }
    const parsed = parseCover(await readProperty(client, input.content_id, COVER_PROPERTY, warnings), pageInfo.headerImage);
    cover = parsed.cover;
    for (const warning of parsed.warnings) warnings.add(warning);
    if (spaceDetail && spaceDetail.homepageId === input.content_id) {
      logo = spaceLogo(spaceDetail, input.content_id, data.attachments);
      if (logo.remote && !logo.remote.known) warnings.add(`space logo path has an unknown shape: ${shownPath(logo.remote.path)}`);
    }
  }
  const pageCreatedAt = data.versions[0]?.createdAt ?? info.createdAt;
  if (isFolder) {
    if (!info.authorId || !info.createdAt) throw new ToolInputError(`Confluence folder ${input.content_id} has no author or date; cannot import it.`);
    importVersions = [{ title, body: '', authorUserId: mapping.people[info.authorId], authoredAt: info.createdAt }];
  } else {
    importVersions = data.versions.map((version, index) => {
      const converted = adfToMarkdown(data.bodies[index].adf, ctx, 'page');
      for (const warning of converted.warnings) warnings.add(warning);
      const bytes = Buffer.byteLength(converted.markdown, 'utf8');
      if (bytes > PAGE_BODY_MAX_BYTES) {
        throw new ToolInputError(
          `Version ${version.number} of "${title}" converts to ${Math.round(bytes / 1000)} kB, over Sophia's ${PAGE_BODY_MAX_BYTES / 1000} kB page limit. Nothing was written. Shorten or split that page in Confluence (or skip it) and try again.`,
        );
      }
      const authorId = version.authorId ?? info.authorId;
      if (!authorId || !version.createdAt) throw new ToolInputError(`Version ${version.number} of "${title}" has no author or date in Confluence.`);
      return {
        title: withTitleEmoji(input.title ?? (data.bodies[index].title || title), emoji),
        body: converted.markdown,
        authorUserId: mapping.people[authorId],
        authoredAt: version.createdAt,
      };
    });
  }
  const creatorId = isFolder ? info.authorId : (data.versions[0].authorId ?? info.authorId);
  if (!creatorId || !pageCreatedAt) throw new ToolInputError(`"${title}" has no creator or creation date in Confluence.`);

  // 5. Page and versions (idempotent: only what is missing is sent).
  const pageId = importId('confluence_page', input.content_id);
  const [existing] = await sophia.importMap('confluence_page', [input.content_id]);
  let alreadyThere = 0;
  let sent = 0;
  if (existing) {
    alreadyThere = Math.min((await sophia.page(existing.entityId)).version, importVersions.length);
    sent = await appendVersions(sophia, existing.entityId, importVersions.slice(alreadyThere), title);
  } else {
    const [first, ...rest] = chunkVersions(importVersions);
    const { created } = await sophia.importPage(input.space_key, {
      id: pageId,
      sourceId: input.content_id,
      parentPageId: parentSophiaId,
      createdByUserId: mapping.people[creatorId],
      createdAt: pageCreatedAt,
      versions: first,
    });
    if (created) {
      sent = first.length;
      try {
        for (const chunk of rest) {
          await sophia.importVersions(pageId, chunk);
          sent += chunk.length;
        }
      } catch (error) {
        throw new ToolInputError(
          `${describeError(error)}\nProgress: page ${pageId} was created but only ${sent} of ${importVersions.length} versions got in. Run import_confluence_page again for the same page: it appends the missing ones.`,
        );
      }
    } else {
      alreadyThere = importVersions.length;
    }
  }

  // 6. Files, then comments.
  const failures: string[] = [];
  let filesNew = 0;
  let filesKnown = 0;
  const importedFiles = new Set<string>();
  for (const attachment of data.attachments) {
    try {
      const result = await importAttachment(sophia, config, {
        pageId,
        id: importId('confluence_attachment', attachment.id),
        sourceId: attachment.id,
        url: client.downloadUrl(input.content_id, attachment.id, attachment.status),
        fileName: attachment.title,
        contentType: attachment.mediaType,
        uploadedByUserId: mapping.people[attachment.authorId as string],
        createdAt: attachment.createdAt ?? pageCreatedAt,
      });
      importedFiles.add(attachment.id);
      if (result.created) filesNew++;
      else filesKnown++;
    } catch (error) {
      failures.push(`file "${attachment.title}": ${describeError(error)}`);
    }
  }

  // Cover and page icon (after the files: they are attachments of the page). Idempotent, so a re-run repeats them.
  let coverLine = 'cover: none';
  let iconLine = 'icon: none';
  if (!isFolder) {
    coverLine = await applyCover(sophia, config, {
      cover, pageId, contentId: input.content_id, attachments: data.attachments, imported: importedFiles,
      uploaderUserId: mapping.people[creatorId], createdAt: pageCreatedAt, warnings, failures,
    });
    iconLine = await applyIcon(sophia, config, client, {
      logo, pageId, imported: importedFiles, uploaderUserId: mapping.people[creatorId], createdAt: pageCreatedAt,
      spaceId: spaceDetail?.id ?? '', failures, warnings,
    });
  }

  const labelsLine = isFolder ? 'labels: none' : await applyLabels(sophia, client, { pageId, contentId: input.content_id, warnings, failures });

  let commentsNew = 0;
  let commentsKnown = 0;
  const sophiaComments = new Map<string, string>();
  for (const comment of data.comments) {
    const converted = adfToMarkdown(comment.adf, ctx, 'comment');
    for (const warning of converted.warnings) warnings.add(warning);
    const quoted = comment.selection?.replace(/\s+/g, ' ').trim();
    const body = [quoted ? `> ${escapeText(quoted)}` : '', converted.markdown].filter(Boolean).join('\n\n') || '(no text)';
    const parentCommentId = comment.parentId ? sophiaComments.get(comment.parentId) : undefined;
    if (comment.parentId && !parentCommentId) {
      // Its parent did not get in: a reply imported now would stay a top-level comment forever.
      failures.push(`${comment.kind} comment ${comment.id}: skipped because its parent comment ${comment.parentId} was not imported; run it again`);
      continue;
    }
    try {
      const result = await sophia.importComment(pageId, {
        sourceId: comment.id,
        parentCommentId,
        body,
        authorUserId: mapping.people[comment.authorId as string],
        createdAt: comment.createdAt ?? importVersions[importVersions.length - 1].authoredAt,
      });
      sophiaComments.set(comment.id, result.comment.id);
      if (result.created) commentsNew++;
      else commentsKnown++;
    } catch (error) {
      failures.push(`${comment.kind} comment ${comment.id}: ${describeError(error)}`);
    }
  }

  // Archived in Confluence: the last thing, once everything else of the page is in (the page becomes read-only).
  // The version Confluence creates when somebody archives is the last one: its author and date are the archiver and the day.
  const archivedLine = !isFolder && (info as { status?: string }).status === 'archived'
    ? await applyArchive(sophia, client, { pageId, last: importVersions[importVersions.length - 1], accountId: lastAuthorId(data, info), failures })
    : undefined;

  // 7. Report.
  const { missingAttachments } = isFolder ? { missingAttachments: [] } : await sophia.importCheck(pageId);
  const unique = [...warnings];
  const lines = [
    `${existing ? 'Existing' : 'Imported'} ${input.content_type} "${title}" (Confluence ${input.content_id}) → ${pageId} · ${pagePath(input.space_key, pageId)}`,
    `versions: ${sent} imported, ${alreadyThere} already there`,
    `files: ${filesNew} imported, ${filesKnown} already there${data.attachments.length === 0 ? '' : `, ${missingAttachments.length} referenced file(s) not ready`}`,
    `comments: ${commentsNew} imported, ${commentsKnown} already there`,
  ];
  if (!isFolder) lines.push(`title emoji: ${emoji ?? 'none'}`, coverLine, iconLine, labelsLine);
  if (archivedLine) lines.push(archivedLine);
  if (failures.length > 0) {
    lines.push(`FAILED (${failures.length}); run it again to retry only these:`, ...failures.slice(0, 5).map((f) => `- ${f}`));
  }
  lines.push(
    unique.length > 0
      ? `warnings: ${countKinds(unique).join(', ')}\nfirst ${Math.min(5, unique.length)}: ${unique.slice(0, 5).join(' | ')}`
      : 'warnings: none',
  );
  // Everything above was written; the error flag makes sure the caller does not miss the failures.
  if (failures.length > 0) throw new ToolInputError(`FAILED: ${failures.length} item(s) of "${title}" did not import. What WAS written:\n${lines.join('\n')}`);
  return lines.join('\n');
}

/** Sets the cover of the page; returns the summary line. Unknown formats and unreachable images are warnings; only Sophia refusing the PUT is a failure. */
async function applyCover(
  sophia: Sophia,
  config: ToolConfig,
  args: {
    cover: CoverSpec | undefined;
    pageId: string;
    contentId: string;
    attachments: CfAttachment[];
    imported: Set<string>;
    uploaderUserId: string;
    createdAt: string;
    warnings: Set<string>;
    failures: string[];
  },
): Promise<string> {
  const { cover, warnings } = args;
  if (!cover) return [...warnings].some((w) => w.startsWith('cover format unknown')) ? 'cover: failed (unknown format of the cover property)' : 'cover: none';
  let attachmentId: string;
  if (cover.kind === 'file') {
    const found = coverAttachment(args.attachments, cover.id);
    if (!found) {
      warnings.add(`cover file not found: ${cover.id.slice(0, 60)}`);
      return `cover: failed (file ${cover.id.slice(0, 60)} is not an attachment of the page)`;
    }
    if (!args.imported.has(found.id)) return `cover: failed (the file "${found.title}" did not import)`;
    attachmentId = importId('confluence_attachment', found.id);
  } else {
    const sourceId = `cover:${args.contentId}`;
    let file: PreparedFile;
    try {
      file = await downloadCover(cover.url, `cover-${args.contentId}`, coverPolicy(config.coverHosts, config.cover));
    } catch (error) {
      const why = describeError(error);
      warnings.add(why.slice(0, 160));
      return `cover: failed (${why.slice(0, 200)})`;
    }
    try {
      const result = await importAttachment(sophia, config, {
        pageId: args.pageId,
        id: importId('confluence_attachment', sourceId),
        sourceId,
        path: file.path,
        fileName: file.name,
        contentType: file.contentType,
        uploadedByUserId: args.uploaderUserId,
        createdAt: args.createdAt,
      });
      attachmentId = result.attachment.id;
    } catch (error) {
      const why = describeError(error);
      warnings.add(`cover upload failed: ${why.slice(0, 120)}`);
      return `cover: failed (could not import the image: ${why.slice(0, 200)})`;
    } finally {
      await file.cleanup();
    }
  }
  try {
    await sophia.importSetCover(args.pageId, attachmentId, cover.position);
    return `cover: set (position ${cover.position})`;
  } catch (error) {
    const why = describeError(error);
    if (isRetriable(error)) args.failures.push(`cover: ${why}`);
    else warnings.add(`cover refused by Sophia: ${why.slice(0, 120)}`);
    return `cover: failed (${why.slice(0, 200)})`;
  }
}

/**
 * Copies the Confluence labels of a page (v2 GET /pages/{id}/labels) to Sophia with the import route. The route replaces
 * the set, so a re-run leaves the same labels. Personal ("my") labels stay in Confluence. A Sophia that predates labels
 * (404) and labels that cannot be read are warnings; any other failure of the PUT is retried by running the import again.
 */
async function applyLabels(
  sophia: Sophia,
  client: ConfluenceClient,
  args: { pageId: string; contentId: string; warnings: Set<string>; failures: string[] },
): Promise<string> {
  let names: string[];
  try {
    const rows = await client.labels(args.contentId);
    const personal = rows.filter((row) => row.prefix === 'my').length;
    if (personal > 0) args.warnings.add(`labels personal skipped: ${personal}`);
    names = rows.filter((row) => row.prefix !== 'my').map((row) => row.name);
  } catch (error) {
    args.warnings.add(`labels unreadable: ${error instanceof ConfluenceError ? `HTTP ${error.status}` : describeError(error)}`.slice(0, 160));
    return 'labels: failed (could not read them from Confluence)';
  }
  const { labels, warnings } = normalizeLabels(names);
  for (const warning of warnings) args.warnings.add(warning);
  try {
    // Always sent, an empty set too: the route replaces the labels, so ones removed in Confluence are cleared on a re-run.
    await sophia.importSetLabels(args.pageId, labels);
    return labels.length === 0 ? 'labels: none (cleared)' : `labels: set (${labels.length})`;
  } catch (error) {
    if (error instanceof SophiaApiError && error.status === 404) {
      args.warnings.add('labels not supported by this Sophia');
      return 'labels: skipped (this Sophia has no label routes)';
    }
    const why = describeError(error);
    if (isRetriable(error)) args.failures.push(`labels: ${why}`);
    else args.warnings.add(`labels refused by Sophia: ${why.slice(0, 120)}`);
    return `labels: failed (${why.slice(0, 200)})`;
  }
}

/** The Confluence account that wrote the last version (the one that archived the page, when it is archived). */
function lastAuthorId(data: PageData, info: { authorId?: string }): string | undefined {
  return data.versions[data.versions.length - 1]?.authorId ?? info.authorId;
}

/**
 * Archives the imported page like Confluence has it (PUT /import/pages/:id/archive, only that page): who and when are the
 * author and date of the last Confluence version. The route is idempotent (changed: false when it was archived already).
 * Any failure is one to retry by running the import again.
 */
async function applyArchive(
  sophia: Sophia,
  client: ConfluenceClient,
  args: { pageId: string; last: ImportVersion; accountId: string | undefined; failures: string[] },
): Promise<string> {
  // The name is only for the summary line: a Confluence failure here must not fail an import that is already in.
  const displayName = args.accountId
    ? await client.user(args.accountId).then((user) => user.displayName, () => null)
    : null;
  const who = displayName ?? args.last.authorUserId;
  try {
    const { changed } = await sophia.importArchive(args.pageId, args.last.authorUserId, args.last.authoredAt);
    return changed ? `archived: set (Confluence, ${args.last.authoredAt.slice(0, 10)}, ${who})` : 'archived: already';
  } catch (error) {
    const why = describeError(error);
    args.failures.push(`archived: ${why}`);
    return `archived: failed (${why.slice(0, 200)})`;
  }
}

/** A 4xx from Sophia (not 429) will not change by retrying: it is a warning. 5xx, 429 and network errors are failures to retry. */
function isRetriable(error: unknown): boolean {
  return !(error instanceof SophiaApiError && error.status >= 400 && error.status < 500 && error.status !== 429);
}

/**
 * Sets the space logo as the page icon (homepages only); returns the summary line. A logo that is a file of the
 * homepage is already imported with the other files; any other is downloaded from the site and imported as one
 * more file (source id `space-logo:<spaceId>`, uploaded by the page creator on the page creation date). Problems
 * with the logo are warnings, like the cover.
 */
async function applyIcon(
  sophia: Sophia,
  config: ToolConfig,
  client: ConfluenceClient,
  args: {
    logo: SpaceLogo;
    pageId: string;
    imported: Set<string>;
    uploaderUserId: string;
    createdAt: string;
    spaceId: string;
    failures: string[];
    warnings: Set<string>;
  },
): Promise<string> {
  const { logo, warnings, failures } = args;
  let attachmentId: string;
  let line = 'icon: set';
  if (logo.attachment) {
    if (!args.imported.has(logo.attachment.id)) return `icon: failed (the file "${logo.attachment.title}" did not import)`;
    attachmentId = importId('confluence_attachment', logo.attachment.id);
  } else if (logo.remote) {
    if (!config.atlassian) return 'icon: none';
    const sourceId = `space-logo:${args.spaceId}`;
    let file: PreparedFile;
    try {
      file = await downloadSpaceLogo(client, config.atlassian, logo.remote);
    } catch (error) {
      const why = describeError(error);
      warnings.add(why.startsWith('space logo') ? why.slice(0, 160) : `space logo download failed: ${why.slice(0, 120)}`);
      return `icon: failed (${why.slice(0, 200)})`;
    }
    try {
      const result = await importAttachment(sophia, config, {
        pageId: args.pageId,
        id: importId('confluence_attachment', sourceId),
        sourceId,
        path: file.path,
        fileName: file.name,
        contentType: file.contentType,
        uploadedByUserId: args.uploaderUserId,
        createdAt: args.createdAt,
      });
      attachmentId = result.attachment.id;
      line = 'icon: set (space logo)';
    } catch (error) {
      const why = describeError(error);
      if (isRetriable(error)) failures.push(`icon: ${why}`);
      else warnings.add(`space logo upload failed: ${why.slice(0, 120)}`);
      return `icon: failed (could not import the logo: ${why.slice(0, 200)})`;
    } finally {
      await file.cleanup();
    }
  } else {
    return 'icon: none';
  }
  try {
    await sophia.importSetIcon(args.pageId, attachmentId);
    return line;
  } catch (error) {
    const why = describeError(error);
    if (isRetriable(error)) failures.push(`icon: ${why}`);
    else warnings.add(`icon refused by Sophia: ${why.slice(0, 120)}`);
    return `icon: failed (${why.slice(0, 200)})`;
  }
}

/** The parent for an item with no Confluence parent: a Sophia uuid as it is, or the Sophia id of an imported Confluence page. */
async function resolveRootParent(sophia: Sophia, rootParentId: string, title: string): Promise<string> {
  if (!/^\d+$/.test(rootParentId)) return rootParentId;
  const [row] = await sophia.importMap('confluence_page', [rootParentId]);
  if (!row) {
    throw new ToolInputError(
      `root_parent_id ${rootParentId} (the parent for "${title}") is a Confluence id that is not imported yet. Import that page first with import_confluence_page, then this one. Nothing was written.`,
    );
  }
  return row.entityId;
}

async function appendVersions(sophia: Sophia, pageId: string, versions: ImportVersion[], title: string): Promise<number> {
  let sent = 0;
  try {
    for (const chunk of chunkVersions(versions)) {
      await sophia.importVersions(pageId, chunk);
      sent += chunk.length;
    }
  } catch (error) {
    throw new ToolInputError(
      `${describeError(error)}\nProgress: ${sent} of ${versions.length} missing versions of "${title}" were added. Run it again to add the rest.`,
    );
  }
  return sent;
}
