import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { attachmentToken, importAttachment } from './attachments.js';
import { chunkVersions } from './chunks.js';
import { describeError } from './errors.js';
import { importId } from './ids.js';
import {
  IMPORT,
  isoSchema,
  MARKDOWN_GUIDE,
  pageIdSchema,
  READ,
  run,
  spaceKeySchema,
  userIdSchema,
} from './common.js';
import { pagePath, IMPORT_TYPES, SPACE_ROLES, Sophia, ToolInputError } from './sophia.js';
import type { ImportUser, ImportVersion } from './sophia.js';
import type { ToolConfig } from './tools.js';

const NEEDS =
  'Needs a token with the import:write scope whose owner is a global admin. Nothing is emailed or notified, and no per-row audit events are written. ';

const versionsSchema = z
  .array(
    z.object({
      title: z.string().trim().min(1).max(500),
      body: z.string().max(10_000_000).describe('Sophia Markdown body of this version.'),
      author_user_id: userIdSchema.describe('Sophia user id of who wrote this version.'),
      authored_at: isoSchema.describe('When this version was saved in the source.'),
    }),
  )
  .min(1)
  .max(5000);

const toVersions = (
  versions: { title: string; body: string; author_user_id: string; authored_at: string }[],
): ImportVersion[] =>
  versions.map((v) => ({
    title: v.title,
    body: v.body,
    authorUserId: v.author_user_id,
    authoredAt: v.authored_at,
  }));

const sourceIdSchema = (what: string) =>
  z.string().trim().min(1).max(200).describe(`The id of this ${what} in Confluence. Importing the same source id again changes nothing.`);

function userLine(user: ImportUser): string {
  return `${user.id} · ${user.displayName} · ${user.email}${user.deactivated ? ' · deactivated' : ''}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A parent given as a Sophia id (a uuid, used as is) or as a Confluence id,
 * which is resolved through the import map (it must be imported already).
 */
async function resolveParent(
  sophia: Sophia,
  value: string | undefined,
  type: 'confluence_page' | 'confluence_comment',
): Promise<string | undefined> {
  if (value === undefined) return undefined;
  if (UUID.test(value)) return value.toLowerCase();
  const [row] = await sophia.importMap(type, [value]);
  if (!row) {
    throw new ToolInputError(
      `The parent ${type.replace('confluence_', '')} "${value}" is not imported yet. Import parents before their children, or pass its Sophia id.`,
    );
  }
  return row.entityId;
}

const parentSchema = (what: string) =>
  z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe(`Parent ${what}: its Sophia id (uuid) or its Confluence id (resolved through the import map; it must be imported already).`);

const pageResult = (page: { id: string; version: number }, spaceKey?: string) =>
  `${page.id} · version ${page.version}${spaceKey ? ` · link inside bodies: ${pagePath(spaceKey, page.id)}` : ''}`;

/** How many pages hang below a page, from the space tree; undefined when the tree cannot be read. */
async function subtreeSize(sophia: Sophia, spaceKey: string, rootId: string): Promise<number | undefined> {
  try {
    const nodes = await sophia.tree(spaceKey);
    const children = new Map<string, string[]>();
    for (const node of nodes) if (node.parentPageId) children.set(node.parentPageId, [...(children.get(node.parentPageId) ?? []), node.id]);
    let count = 0;
    const seen = new Set([rootId]);
    for (const queue = [rootId]; queue.length > 0; ) {
      for (const child of children.get(queue.pop() as string) ?? []) {
        if (seen.has(child)) continue;
        seen.add(child);
        count++;
        queue.push(child);
      }
    }
    return count;
  } catch {
    return undefined;
  }
}

export function registerImportTools(server: McpServer, sophia: Sophia, config: ToolConfig): void {
  server.registerTool(
    'import_ids',
    {
      title: 'Compute deterministic import ids',
      description:
        'Pure computation, no API call. Derives the Sophia ids an import will use (UUIDv5 of "confluence_page:<id>" etc. in a fixed namespace), so you can write internal links `[Title](/sophia/spaces/<KEY>/pages/<uuid>)` and file tokens `![name](attachment:<uuid>)` in a body BEFORE the page or file is imported, and retries get the same ids. import_page and import_attachment use these ids by default. Spaces keep their own key; ids for confluence_space/confluence_comment are given too.',
      inputSchema: {
        type: z.enum(IMPORT_TYPES).default('confluence_page'),
        source_ids: z.array(z.string().trim().min(1).max(200)).min(1).max(200),
        space_key: spaceKeySchema.optional().describe('For pages: also print the ready-to-paste internal link path.'),
        file_name: z.string().max(80).optional().describe('For attachments: the name to put in the token.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (input) =>
      run(async () =>
        input.source_ids
          .map((sourceId) => {
            const id = importId(input.type, sourceId);
            if (input.type === 'confluence_page' && input.space_key) return `${sourceId} → ${id} · ${pagePath(input.space_key, id)}`;
            if (input.type === 'confluence_attachment') return `${sourceId} → ${id} · ${attachmentToken(id, input.file_name ?? '')}`;
            return `${sourceId} → ${id}`;
          })
          .join('\n'),
      ),
  );

  server.registerTool(
    'import_find_users',
    {
      title: 'Find Sophia users (import)',
      description:
        NEEDS +
        'Search people by name or email, including deactivated ones. Returns "Sophia user id · name · email". Sophia user ids are what the other import tools take as authors and what mentions use: `@[Name](user:<uuid>)`. If nobody matches, create the person with import_ensure_user.',
      inputSchema: {
        search: z.string().trim().max(200).optional().describe('Part of a name or an email; omit to list everybody.'),
        limit: z.number().int().min(1).max(200).default(50),
      },
      annotations: READ,
    },
    (input) =>
      run(async () => {
        const users = await sophia.importUsers(input.search);
        if (users.length === 0) return 'Nobody matches. Create them with import_ensure_user.';
        const shown = users.slice(0, input.limit).map(userLine);
        const more = users.length > input.limit ? `\n… ${users.length - input.limit} more (narrow the search).` : '';
        return `${users.length} found:\n${shown.join('\n')}${more}`;
      }),
  );

  server.registerTool(
    'import_ensure_user',
    {
      title: 'Create or get a Sophia user (import)',
      description:
        NEEDS +
        'Make sure a person exists, by email. No password and no mail is created: an imported person later signs in with SSO (linked by verified email) or, in local mode, with "forgot password". If the email already exists it returns that person WITHOUT changing them. Use deactivated=true for people who left the company but authored content.',
      inputSchema: {
        email: z.email().max(320),
        first_name: z.string().trim().min(1).max(100),
        last_name: z.string().trim().min(1).max(100),
        display_name: z.string().trim().min(1).max(200).optional().describe('Defaults to first and last name.'),
        deactivated: z.boolean().default(false),
      },
      annotations: IMPORT,
    },
    (input) =>
      run(async () => {
        const { user, created } = await sophia.importEnsureUser({
          email: input.email,
          firstName: input.first_name,
          lastName: input.last_name,
          displayName: input.display_name,
          deactivated: input.deactivated,
        });
        return `${created ? 'Created' : 'Already existed (unchanged)'}: ${userLine(user)}`;
      }),
  );

  server.registerTool(
    'import_create_space',
    {
      title: 'Create a space (import)',
      description:
        NEEDS +
        'Create a space from a Confluence space. Idempotent by source_id: if it was imported before it returns that space (created=false) and changes nothing. The key must be 2–50 characters, uppercase letter first, then uppercase letters or digits (Confluence keys may need adjusting). Add its people afterwards with import_add_member.',
      inputSchema: {
        source_id: sourceIdSchema('space (its Confluence space key)'),
        key: spaceKeySchema,
        name: z.string().trim().min(1).max(200),
        description: z.string().trim().max(2000).optional(),
        created_by_user_id: userIdSchema,
        created_at: isoSchema.optional(),
      },
      annotations: IMPORT,
    },
    (input) =>
      run(async () => {
        const { space, created } = await sophia.importSpace({
          sourceId: input.source_id,
          key: input.key,
          name: input.name,
          description: input.description,
          createdByUserId: input.created_by_user_id,
          createdAt: input.created_at,
        });
        return `${created ? 'Created' : 'Already imported (unchanged)'} space ${space.key} · ${space.name} · id ${space.id}`;
      }),
  );

  server.registerTool(
    'import_add_member',
    {
      title: 'Add a space member (import)',
      description:
        NEEDS +
        'Only works in a space created with import_create_space (otherwise 403 IMPORT_SPACE_NOT_IMPORTED). ' +
        'Add a person to a space with a role (viewer < editor < admin). If they are already a member their role is NOT changed (created=false).',
      inputSchema: {
        space_key: spaceKeySchema,
        user_id: userIdSchema,
        role: z.enum(SPACE_ROLES),
      },
      annotations: IMPORT,
    },
    (input) =>
      run(async () => {
        const { created } = await sophia.importMember(input.space_key, input.user_id, input.role);
        return created
          ? `Added as ${input.role} to ${input.space_key}.`
          : `Already a member of ${input.space_key} (role unchanged).`;
      }),
  );

  server.registerTool(
    'import_page',
    {
      title: 'Import a page with its history (import)',
      description:
        NEEDS +
        'Only works in a space created with import_create_space (otherwise 403 IMPORT_SPACE_NOT_IMPORTED). ' +
        'Create a page with its WHOLE history. versions go in chronological order (oldest first): the last one is the current text, the earlier ones become history. Idempotent by source_id (created=false, nothing changes). The page id is deterministic (see import_ids), so you can write internal links to ANY page, imported or not, in one pass: `/sophia/spaces/<KEY>/pages/<id from import_ids>`. Same for files: write `![name](attachment:<id from import_ids>)` and upload later with import_attachment. A 409 IMPORT_ID_TAKEN means the id belongs to something not imported from this source. Parents must exist first (import parents before children). position orders siblings. More than 500 versions (or over ~20 MB of text) are split automatically: the first request creates the page and the rest are appended in order. If a later request fails, the error says how many versions got in: continue with import_page_versions. parent_page_id takes a Sophia id or an already imported Confluence id. ' +
        MARKDOWN_GUIDE,
      inputSchema: {
        space_key: spaceKeySchema,
        source_id: sourceIdSchema('page'),
        id: z.uuid().optional().describe('Sophia page id. Defaults to the deterministic id import_ids gives for this source_id: leave it out unless you need another.'),
        parent_page_id: parentSchema('page'),
        position: z.number().int().min(0).max(1_000_000).optional().describe('Order among siblings (0 first).'),
        created_by_user_id: userIdSchema,
        created_at: isoSchema,
        versions: versionsSchema,
        trashed: z
          .object({ at: isoSchema, by_user_id: userIdSchema })
          .optional()
          .describe('Set when the page is in the Confluence trash.'),
      },
      annotations: IMPORT,
    },
    (input) =>
      run(async () => {
        const [first, ...rest] = chunkVersions(toVersions(input.versions));
        const { page, created } = await sophia.importPage(input.space_key, {
          id: input.id ?? importId('confluence_page', input.source_id),
          sourceId: input.source_id,
          parentPageId: await resolveParent(sophia, input.parent_page_id, 'confluence_page'),
          position: input.position,
          createdByUserId: input.created_by_user_id,
          createdAt: input.created_at,
          versions: first,
          trashed: input.trashed && { at: input.trashed.at, byUserId: input.trashed.by_user_id },
        });
        let current = page;
        // An already imported page is left alone: its history is not extended.
        if (created) {
          let sent = first.length;
          try {
            for (const chunk of rest) {
              current = (await sophia.importVersions(page.id, chunk)).page;
              sent += chunk.length;
            }
          } catch (error) {
            throw new ToolInputError(
              `${describeError(error)}\nProgress: page ${page.id} was created, but only the first ${sent} of ${input.versions.length} versions were imported. Send the rest (from index ${sent}, oldest first) with import_page_versions; do not call import_page again.`,
            );
          }
        }
        const extra = created && rest.length > 0 ? ` (history sent in ${rest.length + 1} requests)` : '';
        return `${created ? 'Created' : 'Already imported (unchanged)'} page ${pageResult(current, input.space_key)}${extra}`;
      }),
  );

  server.registerTool(
    'import_page_versions',
    {
      title: 'Add later versions to an imported page (import)',
      description:
        NEEDS +
        'Only works in a space created with import_create_space (otherwise 403 IMPORT_SPACE_NOT_IMPORTED). ' +
        'Append versions (oldest first) after the page\'s current one, for a second pass, a long history sent in batches, or a final version with corrected links. They must be newer than what the page already has. The last one becomes the current text. Batches above 500 versions or ~20 MB are split automatically. Not idempotent: do not resend a batch that succeeded. ' +
        MARKDOWN_GUIDE,
      inputSchema: {
        page_id: pageIdSchema,
        versions: versionsSchema,
      },
      annotations: { ...IMPORT, idempotentHint: false },
    },
    (input) =>
      run(async () => {
        const chunks = chunkVersions(toVersions(input.versions));
        let page = { id: input.page_id, version: 0 };
        let sent = 0;
        try {
          for (const chunk of chunks) {
            page = (await sophia.importVersions(input.page_id, chunk)).page;
            sent += chunk.length;
          }
        } catch (error) {
          if (sent === 0) throw error;
          throw new ToolInputError(
            `${describeError(error)}\nProgress: ${sent} of ${input.versions.length} versions were added; resend from index ${sent}.`,
          );
        }
        return `Added ${sent} version(s)${chunks.length > 1 ? ` in ${chunks.length} requests` : ''}. Page now at ${pageResult(page)}`;
      }),
  );

  server.registerTool(
    'import_attachment',
    {
      title: 'Import a file onto a page (import)',
      description:
        NEEDS +
        'Only works in a space created with import_create_space (otherwise 403 IMPORT_SPACE_NOT_IMPORTED). ' +
        'Upload a file to an imported page under the uuid you chose (the one written in the body as `![name](attachment:<uuid>)`; by default derived from source_id, see import_ids). Give exactly one source: path (a local file) or url (downloaded to a temporary file with a size cap; for URLs on ATLASSIAN_SITE_URL it signs in with ATLASSIAN_EMAIL + ATLASSIAN_API_TOKEN, and those credentials are never sent to any other host, redirects included). Idempotent by source_id. Run import_check_page afterwards to find files that are still missing. The server decides the accepted types and says so when it refuses one.',
      inputSchema: {
        page_id: pageIdSchema,
        id: z.uuid().optional().describe('The attachment uuid written in the body. Defaults to the deterministic id import_ids gives for source_id.'),
        source_id: sourceIdSchema('attachment'),
        path: z.string().min(1).max(1024).optional().describe('Absolute path of a local file.'),
        url: z.url().max(4096).optional().describe('A URL to download (a Confluence attachment URL, for instance).'),
        file_name: z.string().trim().min(1).max(255).optional().describe('Defaults to the name in the path or URL.'),
        content_type: z.string().trim().min(3).max(127).optional().describe('Defaults to what the server or the extension says.'),
        uploaded_by_user_id: userIdSchema,
        created_at: isoSchema,
      },
      annotations: { ...IMPORT, openWorldHint: true },
    },
    (input) =>
      run(async () => {
        const result = await importAttachment(sophia, config, {
          pageId: input.page_id,
          id: input.id ?? importId('confluence_attachment', input.source_id),
          sourceId: input.source_id,
          path: input.path,
          url: input.url,
          fileName: input.file_name,
          contentType: input.content_type,
          uploadedByUserId: input.uploaded_by_user_id,
          createdAt: input.created_at,
        });
        const state = result.created ? 'Imported' : 'Already imported (unchanged)';
        return `${state}: ${result.attachment.fileName} (${result.attachment.contentType}, ${result.attachment.sizeBytes} bytes) · id ${result.attachment.id}\nToken: ${result.token}`;
      }),
  );

  server.registerTool(
    'import_comment',
    {
      title: 'Import a comment (import)',
      description:
        NEEDS +
        'Only works in a space created with import_create_space (otherwise 403 IMPORT_SPACE_NOT_IMPORTED). ' +
        'Create a comment on an imported page with its original author and dates. Idempotent by source_id. Replies use parent_comment_id = the Sophia id, or the Confluence id, of a comment you imported before; the API flattens threads to ONE level: a reply to a reply attaches to the first comment of the thread. Comments cannot carry files. Markdown rules are the same as pages (mentions, ticket keys, links); raw HTML is not rendered.',
      inputSchema: {
        page_id: pageIdSchema,
        source_id: sourceIdSchema('comment'),
        parent_comment_id: parentSchema('comment'),
        body: z.string().trim().min(1).max(100_000),
        author_user_id: userIdSchema,
        created_at: isoSchema,
        edited_at: isoSchema.optional(),
      },
      annotations: IMPORT,
    },
    (input) =>
      run(async () => {
        const { comment, created } = await sophia.importComment(input.page_id, {
          sourceId: input.source_id,
          parentCommentId: await resolveParent(sophia, input.parent_comment_id, 'confluence_comment'),
          body: input.body,
          authorUserId: input.author_user_id,
          createdAt: input.created_at,
          editedAt: input.edited_at,
        });
        return `${created ? 'Created' : 'Already imported (unchanged)'} comment ${comment.id}`;
      }),
  );

  server.registerTool(
    'import_lookup',
    {
      title: 'Look up imported objects (import)',
      description:
        NEEDS +
        'Map Confluence ids to Sophia ids (up to 200 per call). For pages it gives the Sophia page id to build internal links: `[Title](/sophia/spaces/<KEY>/pages/<pageId>)` (KEY = the key of the space where that page was imported). Source ids that were not imported are listed apart. Also tells whether something was already imported, to resume an interrupted migration.',
      inputSchema: {
        type: z.enum(IMPORT_TYPES).default('confluence_page').describe('Kind of Confluence object.'),
        source_ids: z.array(z.string().trim().min(1).max(200)).min(1).max(200),
      },
      annotations: READ,
    },
    (input) =>
      run(async () => {
        const rows = await sophia.importMap(input.type, input.source_ids);
        const found = new Set(rows.map((row) => row.sourceId));
        const missing = input.source_ids.filter((id) => !found.has(id));
        const lines = rows.map((row) => `${row.sourceId} → ${row.entityId}`);
        if (missing.length > 0) lines.push(`Not imported: ${missing.join(', ')}`);
        return lines.length > 0 ? lines.join('\n') : 'Nothing found.';
      }),
  );

  server.registerTool(
    'import_purge_page',
    {
      title: 'Delete an imported page and its subtree (import)',
      description:
        NEEDS +
        'DELETES an imported page AND ITS WHOLE SUBTREE in Sophia (its versions, comments and files, and their import map rows; the files are removed from storage). It only works when everything in the subtree came from the import: every page, comment and file is in the import map and no version was made in Sophia after the import. Otherwise it answers 409 IMPORT_PAGE_NOT_PURGEABLE, names the first page that blocks it and why, and deletes nothing. Use it to import a page again after a fix in the converter. After a purge the parent must be imported again BEFORE its children (import_confluence_page in inventory order), because the children are gone too. Give page_id (Sophia uuid) or content_id (Confluence id, resolved through the import map). Answers the counts of what was deleted. Cannot be undone, so call it ONLY on pages that will be imported again, and only with confirm: true.',
      inputSchema: {
        confirm: z.literal(true).describe('Must be the literal true: you understand the page and its whole subtree will be deleted.'),
        page_id: pageIdSchema.optional().describe('Sophia page id of the imported page to delete (with its subtree).'),
        content_id: z.string().trim().regex(/^\d+$/, 'A Confluence content id is a number.').optional().describe('Confluence page or folder id, resolved through the import map. Give this or page_id.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    (input) =>
      run(async () => {
        if (!input.page_id === !input.content_id) throw new ToolInputError('Give exactly one of page_id (Sophia uuid) or content_id (Confluence id).');
        let pageId = input.page_id;
        if (!pageId) {
          const [row] = await sophia.importMap('confluence_page', [input.content_id as string]);
          if (!row) throw new ToolInputError(`Confluence ${input.content_id} is not imported (not in the import map), so there is nothing to purge. Nothing was deleted.`);
          pageId = row.entityId;
        }
        // Read the page first (a missing one stops here) so the answer names what was deleted.
        const page = await sophia.page(pageId);
        const subtree = await subtreeSize(sophia, page.space.key, pageId);
        const counts = await sophia.importPurge(pageId);
        return `Purged "${page.title}" (${pageId})${subtree ? ` with ${subtree} page(s) below it in the tree` : ''} and its subtree: ${counts.pages} page(s), ${counts.versions} version(s), ${counts.comments} comment(s), ${counts.attachments} file(s). Import its parent again before its children.`;
      }),
  );

  server.registerTool(
    'import_check_page',
    {
      title: 'Check the files of an imported page (import)',
      description:
        NEEDS +
        'Lists the files a page body references that are not ready (never uploaded, or still pending). Run it after importing the attachments of a page: an empty list means every `![](attachment:<uuid>)` has its file.',
      inputSchema: { page_id: pageIdSchema },
      annotations: READ,
    },
    (input) =>
      run(async () => {
        const { missingAttachments } = await sophia.importCheck(input.page_id);
        return missingAttachments.length === 0
          ? 'OK: every file the page references is ready.'
          : `${missingAttachments.length} referenced file(s) not ready (upload them with import_attachment using these ids):\n${missingAttachments.join('\n')}`;
      }),
  );
}
