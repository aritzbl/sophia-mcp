import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { uploadLocalFile } from './attachments.js';
import type { CoverPolicy } from './cover.js';
import { SophiaApiError } from './client.js';
import type { SophiaConfig } from './client.js';
import {
  limitSchema,
  MARKDOWN_GUIDE,
  pageIdSchema,
  READ,
  run,
  runRaw,
  spaceKeySchema,
  WRITE,
} from './common.js';
import {
  archiveLine,
  attachmentLine,
  commentLines,
  recentLine,
  searchLine,
  spaceLine,
  treeLines,
  truncate,
  versionLine,
  when,
} from './format.js';
import { registerImportTools } from './import-tools.js';
import { normalizeLabels } from './labels.js';
import { pagePath, Sophia, ToolInputError } from './sophia.js';
import type { Page } from './sophia.js';

const DEFAULT_BODY_CHARS = 30_000;
const MAX_BODY_CHARS = 100_000;
/** An index past the last sibling: the API clamps it, so the page goes last. */
const LAST_POSITION = 1_000_000;

/** The settings the tools need besides the API. */
export type ToolConfig = Pick<SophiaConfig, 'maxFileBytes' | 'atlassian'> & {
  coverHosts?: string[];
  /** Tests only: replaces parts of the cover download policy (resolver, http, dial). */
  cover?: Partial<CoverPolicy>;
};

/** "Title (id) · KEY · version N · link", as every write answers. */
function pageSummary(sophia: Sophia, page: Page): string {
  return `${page.title} (${page.id}) · space ${page.space.key} · version ${page.version}\nURL: ${sophia.pageUrl(page.space.key, page.id)}\nLink inside bodies: ${pagePath(page.space.key, page.id)}`;
}

export function registerTools(server: McpServer, sophia: Sophia, config: ToolConfig): void {
  // ---- Read ----

  server.registerTool(
    'whoami',
    {
      title: 'Who am I',
      description:
        'Show the person this token acts as (name, email, global role). Use it to check the connection; every write is made as this person and limited by their role.',
      annotations: READ,
    },
    () =>
      run(async () => {
        const me = await sophia.me();
        return `${me.displayName || `${me.firstName} ${me.lastName}`} <${me.email}> · global role: ${me.role} · id: ${me.id}`;
      }),
  );

  server.registerTool(
    'list_spaces',
    {
      title: 'List spaces',
      description:
        'List the spaces you can see, with their key (used by the other tools), your role in each (viewer < editor < admin) and member count. Protected spaces are marked PROTECTED; a LOCKED one shows only its name until the user unlocks it in the browser with a code sent to their email (see SPACE_LOCKED). Archived spaces are read-only and only listed when asked.',
      inputSchema: {
        search: z.string().trim().max(200).optional().describe('Text in the name or key.'),
        archived: z
          .enum(['false', 'true', 'all'])
          .default('false')
          .describe('"false" (default): active spaces; "true": only archived; "all": both.'),
      },
      annotations: READ,
    },
    (input) =>
      run(async () => {
        const spaces = await sophia.spaces(input.search, input.archived);
        if (spaces.length === 0) return 'No spaces match.';
        return spaces.map(spaceLine).join('\n');
      }),
  );

  server.registerTool(
    'get_page_tree',
    {
      title: 'Get the page tree of a space',
      description:
        'The live page tree of a space as an indented list of "title (page id)", in sidebar order. Pass root_page_id to see only one subtree. Use the ids with get_page.',
      inputSchema: {
        space_key: spaceKeySchema,
        root_page_id: z.uuid().optional().describe('Show only this page and its descendants.'),
      },
      annotations: READ,
    },
    (input) =>
      run(async () => {
        const nodes = await sophia.tree(input.space_key);
        const lines = treeLines(nodes, input.root_page_id);
        if (lines.length === 0) {
          return input.root_page_id
            ? 'That page is not in this space tree (it may be in the trash).'
            : `${input.space_key} has no pages yet.`;
        }
        return `${nodes.length} pages in ${input.space_key}:\n${lines.join('\n')}`;
      }),
  );

  server.registerTool(
    'get_page',
    {
      title: 'Get a page',
      description:
        'Read a page: title, version, URL, breadcrumbs, labels and the body as Sophia Markdown (exact text, to edit and send back with update_page). In a protected space that is locked it answers SPACE_LOCKED with a link for the user to unlock it in the browser (never ask for the code). Long bodies are cut at max_chars: continue with offset, and never save a cut body. With version, reads that older version; with history, lists all versions. ' +
        MARKDOWN_GUIDE,
      inputSchema: {
        page_id: pageIdSchema,
        version: z.number().int().min(1).optional().describe('An older version to read instead of the current one.'),
        history: z.boolean().default(false).describe('Also list every version (number, date, author, title).'),
        offset: z.number().int().min(0).default(0).describe('Start of the body slice, in characters.'),
        max_chars: z
          .number()
          .int()
          .min(1000)
          .max(MAX_BODY_CHARS)
          .default(DEFAULT_BODY_CHARS)
          .describe('Longest body slice returned.'),
      },
      annotations: READ,
    },
    (input) =>
      runRaw(async () => {
        const [page, old, versions, labels] = await Promise.all([
          sophia.page(input.page_id),
          input.version ? sophia.version(input.page_id, input.version) : Promise.resolve(null),
          input.history ? sophia.versions(input.page_id) : Promise.resolve(null),
          // Reading the labels never breaks reading the page: an API that predates them (404) shows nothing, any other error is shown.
          sophia.pageLabels(input.page_id).catch((error: unknown) =>
            error instanceof SophiaApiError && error.status === 404 ? null : ({ unavailable: error instanceof SophiaApiError ? String(error.status) : 'error' } as const),
          ),
        ]);
        const body = old ? old.body : page.body;
        const end = Math.min(body.length, input.offset + input.max_chars);
        const slice = body.slice(input.offset, end);
        const lines = [
          `${old ? old.title : page.title} (${page.id})`,
          old
            ? `OLD VERSION ${old.version} of ${page.version} · by ${old.author.displayName} · ${when(old.authoredAt)} UTC`
            : `Version: ${page.version} · updated ${when(page.updatedAt)} UTC by ${page.updatedBy.displayName} · created ${when(page.createdAt)} by ${page.createdBy.displayName}`,
          `Space: ${page.space.key} (${page.space.name}) · your role: ${page.myRole ?? 'admin of all'}${page.trashedAt ? ' · IN THE TRASH' : ''}`,
          ...(page.archived ? [`Archived ${when(page.archived.at)} UTC by ${page.archived.by.displayName} (read-only)`] : []),
          `URL: ${sophia.pageUrl(page.space.key, page.id)}`,
          `Link inside bodies: ${pagePath(page.space.key, page.id)}`,
          `Path: ${[...page.breadcrumbs.map((b) => b.title), page.title].join(' > ')}`,
        ];
        if (Array.isArray(labels)) lines.push(`Labels: ${labels.length > 0 ? labels.join(', ') : 'none'}`);
        else if (labels) lines.push(`Labels: unavailable (${labels.unavailable})`);
        if (versions) lines.push('', `History (${versions.length}):`, ...versions.map(versionLine));
        lines.push('');
        if (body.length === 0) {
          lines.push('(empty body)');
        } else if (end < body.length || input.offset > 0) {
          lines.push(
            `--- body, characters ${input.offset}–${end} of ${body.length}${end < body.length ? `; CUT: call get_page again with offset=${end} for the rest, and do not save this partial text` : ''} ---`,
            slice,
          );
        } else {
          lines.push('--- body ---', slice);
        }
        return lines.join('\n');
      }),
  );

  server.registerTool(
    'search_pages',
    {
      title: 'Search pages',
      description:
        'Search page titles and text (prefix match) in the spaces you can see, newest first; protected spaces the user has not unlocked for this token are silently left out (list_spaces shows which are LOCKED). One line per hit: title · space · page id · updated · plain-text snippet. Use get_page for the whole page. Archived pages (read-only) are left out unless include_archived is true; those hits are marked ARCHIVED.',
      inputSchema: {
        query: z.string().trim().min(1).max(200),
        space_key: spaceKeySchema.optional(),
        limit: limitSchema,
        include_archived: z.boolean().default(false).describe('Also search archived pages (they are marked ARCHIVED).'),
      },
      annotations: READ,
    },
    (input) =>
      run(async () => {
        const hits = await sophia.search(input.query, input.space_key, input.limit, input.include_archived);
        if (hits.length === 0) return 'No pages match.';
        return hits.map(searchLine).join('\n');
      }),
  );

  server.registerTool(
    'recent_pages',
    {
      title: 'Recently updated pages',
      description: 'The pages updated last, across the spaces you can see: title · space · page id · updated.',
      inputSchema: { limit: limitSchema },
      annotations: READ,
    },
    (input) =>
      run(async () => {
        const pages = await sophia.recent(input.limit);
        if (pages.length === 0) return 'No pages yet.';
        return pages.map(recentLine).join('\n');
      }),
  );

  // ---- Write ----

  server.registerTool(
    'create_page',
    {
      title: 'Create a page',
      description:
        'Create a page in a space (needs editor role there), at the root or under a parent page. Returns its id, version 1 and URL. In a locked protected space it answers SPACE_LOCKED with a link the user opens to unlock it (never ask for the code). To add files, create the page first, then upload_attachment and update_page. ' +
        MARKDOWN_GUIDE,
      inputSchema: {
        space_key: spaceKeySchema,
        title: z.string().trim().min(1).max(500),
        body: z.string().max(1_000_000).optional().describe('Markdown body (empty page when omitted).'),
        parent_page_id: z.uuid().optional().describe('Parent page; omit for the root of the space.'),
      },
      annotations: WRITE,
    },
    (input) =>
      run(async () => {
        const page = await sophia.createPage(input.space_key, {
          title: input.title,
          body: input.body,
          parentPageId: input.parent_page_id,
        });
        return `Created ${pageSummary(sophia, page)}`;
      }),
  );

  server.registerTool(
    'update_page',
    {
      title: 'Update a page',
      description:
        'Save a new version of a page (needs editor role; a locked protected space answers SPACE_LOCKED with an unlock link for the user, never ask for the code). Always read the page first (get_page) and send the version you read: if someone saved in between, Sophia answers 409 and you must re-read, merge their changes with yours and save again with the new version. Send the COMPLETE new body (it replaces the old one); title and body are each optional, the one you omit stays as it is. ' +
        MARKDOWN_GUIDE,
      inputSchema: {
        page_id: pageIdSchema,
        version: z.number().int().min(1).describe('The version you read with get_page (the current one at that moment).'),
        title: z.string().trim().min(1).max(500).optional(),
        body: z.string().max(10_000_000).optional().describe('The complete new Markdown body.'),
      },
      annotations: WRITE,
    },
    (input) =>
      run(async () => {
        if (input.title === undefined && input.body === undefined) {
          throw new ToolInputError('Give a new title, a new body, or both.');
        }
        let { title, body } = input;
        if (title === undefined || body === undefined) {
          const current = await sophia.page(input.page_id);
          title ??= current.title;
          body ??= current.body;
        }
        const page = await sophia.savePage(input.page_id, { title, body, version: input.version });
        return `Saved ${pageSummary(sophia, page)}`;
      }),
  );

  server.registerTool(
    'set_page_labels',
    {
      title: 'Set the labels of a page',
      description:
        'Replace ALL the labels of a page (needs editor role): send the complete list you want, so read the current ones with get_page first and keep those that should stay. Labels are not versioned. Names are lowercased and anything but a-z, 0-9, dot, underscore and hyphen becomes "-"; at most 50 per page, up to 100 characters each. An empty list removes them all.',
      inputSchema: {
        page_id: pageIdSchema,
        labels: z.array(z.string().trim().min(1).max(200)).max(200).describe('The complete list of labels the page should have.'),
      },
      annotations: { ...WRITE, idempotentHint: true },
    },
    (input) =>
      run(async () => {
        const { labels, warnings } = normalizeLabels(input.labels);
        if (input.labels.length > 0 && labels.length === 0) {
          throw new ToolInputError('None of those names can be a label (use letters, digits, dots, underscores or hyphens).');
        }
        const saved = await sophia.setPageLabels(input.page_id, labels);
        return [`Labels of ${input.page_id}: ${saved.length > 0 ? saved.join(', ') : 'none'}`, ...warnings].join('\n');
      }),
  );

  // ---- Archive ----

  server.registerTool(
    'archive_page',
    {
      title: 'Archive a page',
      description:
        'Archive a page (needs editor role; the token needs pages:write). An archived page is READ-ONLY: it cannot be edited, restored to an older version, moved, commented, or given files, labels, cover or icon, and nothing can be created under it (every such write answers PAGE_ARCHIVED until it is unarchived). It can still be read, unarchived and sent to the trash, and it leaves the page tree, recent pages and (unless include_archived) search; list_archived_pages shows them. with_children=true (default) archives the page and all its live descendants. with_children=false archives only this page: its live children move up one level and take its place, in the same order, as in Confluence.',
      inputSchema: {
        page_id: pageIdSchema,
        with_children: z.boolean().default(true).describe('true: the page and all its descendants; false: only this page, and its children move up one level.'),
      },
      annotations: { ...WRITE, idempotentHint: false },
    },
    (input) =>
      run(async () => {
        const page = await sophia.archivePage(input.page_id, input.with_children);
        const by = page.archived ? `\nArchived ${when(page.archived.at)} UTC by ${page.archived.by.displayName} (read-only)` : '';
        return `Archived ${pageSummary(sophia, page)}${by}\n${input.with_children ? 'Its live descendants were archived with it.' : 'Its live children moved up one level.'}`;
      }),
  );

  server.registerTool(
    'move_page',
    {
      title: 'Move a page',
      description:
        'Move a page to another place in its space, or to another space (needs editor role; the token needs pages:write). Its subpages move along with it, and links to the page keep working (they use its id). parent_page_id is the new parent page, or null for the root of the target space. position is the place among the new siblings, counting from 0; omit it to put the page last. Without space_key the page stays in its space. With space_key of ANOTHER space, the page and its whole subtree move there under parent_page_id (a page of the target space, or null for its root); you need editor role in BOTH spaces, and moving a page out of a protected space also requires being an owner of that space. An archived page, or one in the trash, cannot be moved. A page cannot go under itself or under one of its own subpages.',
      inputSchema: {
        page_id: pageIdSchema,
        parent_page_id: z.uuid().nullable().describe('The new parent page, or null for the root of the target space.'),
        position: z.number().int().min(0).optional().describe('Place among the new siblings, from 0. Omit to put the page last.'),
        space_key: spaceKeySchema.optional().describe('Key of ANOTHER space to move the page and all its subpages to. Omit to stay in the same space.'),
      },
      annotations: { ...WRITE, idempotentHint: false },
    },
    (input) =>
      run(async () => {
        const page = await sophia.movePage(input.page_id, {
          parentPageId: input.parent_page_id,
          position: input.position ?? LAST_POSITION,
          ...(input.space_key !== undefined ? { spaceKey: input.space_key } : {}),
        });
        return `Moved ${pageSummary(sophia, page)}\n${input.parent_page_id === null ? `Now at the root of ${page.space.key}.` : `Now under ${input.parent_page_id} in ${page.space.key}.`} Its subpages moved with it.`;
      }),
  );

  server.registerTool(
    'unarchive_page',
    {
      title: 'Unarchive a page',
      description:
        'Bring an archived page back (needs editor role; the token needs pages:write). with_children=true (default) also unarchives all its archived descendants, whenever each was archived; with_children=false unarchives only this page and its archived children stay archived. If the page above it is still archived or in the trash, the page comes back as a root page of its space, at the end.',
      inputSchema: {
        page_id: pageIdSchema,
        with_children: z.boolean().default(true).describe('true: the page and all its archived descendants; false: only this page.'),
      },
      annotations: { ...WRITE, idempotentHint: false },
    },
    (input) =>
      run(async () => {
        const page = await sophia.unarchivePage(input.page_id, input.with_children);
        return `Unarchived ${pageSummary(sophia, page)}`;
      }),
  );

  server.registerTool(
    'list_archived_pages',
    {
      title: 'List the archived pages of a space',
      description:
        'The archived pages of a space (not the ones in the trash), newest first, one per line: title · page id · parent page id · who archived it and when. Needs pages:read. Read one with get_page; bring it back with unarchive_page.',
      inputSchema: { space_key: spaceKeySchema },
      annotations: READ,
    },
    (input) =>
      run(async () => {
        const items = await sophia.archivedPages(input.space_key);
        if (items.length === 0) return `${input.space_key} has no archived pages.`;
        return `${items.length} archived page(s) in ${input.space_key}:\n${items.map(archiveLine).join('\n')}`;
      }),
  );

  // ---- Comments ----

  server.registerTool(
    'list_comments',
    {
      title: 'List comments of a page',
      description:
        'The comments of a page as threads (oldest first, replies indented). Each line: date, comment id, author and text; deleted ones that still hold replies show as "(deleted comment)".',
      inputSchema: { page_id: pageIdSchema },
      annotations: READ,
    },
    (input) =>
      run(async () => {
        const comments = await sophia.comments(input.page_id);
        if (comments.length === 0) return 'No comments.';
        return commentLines(comments).join('\n');
      }),
  );

  server.registerTool(
    'add_comment',
    {
      title: 'Comment on a page',
      description:
        'Add a comment to a page, or reply to one with parent_comment_id (reply to the first comment of a thread). Markdown, mentions `@[Name](user:<uuid>)` and ticket keys work; comments cannot carry files.',
      inputSchema: {
        page_id: pageIdSchema,
        body: z.string().trim().min(1).max(100_000),
        parent_comment_id: z.uuid().optional().describe('Comment to reply to.'),
      },
      annotations: WRITE,
    },
    (input) =>
      run(async () => {
        const comment = await sophia.addComment(input.page_id, {
          body: input.body,
          parentCommentId: input.parent_comment_id,
        });
        return `Comment added (${comment.id}) at ${when(comment.createdAt)} UTC${input.parent_comment_id ? ' as a reply' : ''}.`;
      }),
  );

  // ---- Attachments ----

  server.registerTool(
    'list_attachments',
    {
      title: 'List files of a page',
      description:
        'The ready files of a page: name · type · size · the token `![name](attachment:<uuid>)` that shows the file in a body.',
      inputSchema: { page_id: pageIdSchema },
      annotations: READ,
    },
    (input) =>
      run(async () => {
        const files = await sophia.attachments(input.page_id);
        if (files.length === 0) return 'This page has no files.';
        return files.map(attachmentLine).join('\n');
      }),
  );

  server.registerTool(
    'upload_attachment',
    {
      title: 'Upload a file to a page',
      description:
        'Upload a local file (absolute path on the machine running this server) to a page you can edit. Returns the token `![name](attachment:<uuid>)`: paste it where the file should show in the body, then save with update_page. The server decides which file types and sizes it takes and says so when it refuses one.',
      inputSchema: {
        page_id: pageIdSchema,
        path: z.string().min(1).max(1024).describe('Absolute path of a local file (also ~/… or file://).'),
      },
      annotations: WRITE,
    },
    (input) =>
      run(async () => {
        const { attachment, token } = await uploadLocalFile(
          sophia,
          input.page_id,
          input.path,
          config.maxFileBytes,
        );
        return `Uploaded ${truncate(attachment.fileName, 120)} (${attachment.contentType}, ${attachment.sizeBytes} bytes).\nPaste in the body: ${token}\nThe file only shows on the page once a saved version contains that token (update_page).`;
      }),
  );

  registerImportTools(server, sophia, config);
}
