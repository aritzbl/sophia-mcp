import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { NETWORK_ERROR, SophiaApi, SophiaApiError, SophiaClient, readConfig } from './client.js';
import { describeError } from './errors.js';
import { spaceLine } from './format.js';
import { IMPORT_NAMESPACE, importId, uuidv5 } from './ids.js';
import { chunkVersions } from './chunks.js';
import { Sophia, ToolInputError } from './sophia.js';
import { registerTools } from './tools.js';

const TOKEN = `sph_${'a'.repeat(43)}`;
const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';
const P1 = '33333333-3333-4333-8333-333333333333';
const P2 = '44444444-4444-4444-8444-444444444444';
const F1 = '55555555-5555-4555-8555-555555555555';

describe('Configuration', () => {
  it('accepts the URL with or without /api and derives the web URL', () => {
    const a = readConfig({ SOPHIA_API_URL: 'https://x.example.com/sophia/api/', SOPHIA_TOKEN: TOKEN });
    assert.equal(a.config?.apiUrl, 'https://x.example.com/sophia/api');
    assert.equal(a.config?.webUrl, 'https://x.example.com/sophia');
    const b = readConfig({ SOPHIA_API_URL: 'http://localhost:4100', SOPHIA_TOKEN: TOKEN });
    assert.equal(b.config?.apiUrl, 'http://localhost:4100/api');
    assert.equal(b.config?.webUrl, 'http://localhost:4100/sophia');
    const c = readConfig({ SOPHIA_API_URL: 'http://localhost:4100', SOPHIA_TOKEN: TOKEN, SOPHIA_WEB_URL: 'https://w.test/wiki/' });
    assert.equal(c.config?.webUrl, 'https://w.test/wiki');
  });

  it('explains what is missing and never echoes the token', () => {
    const result = readConfig({ SOPHIA_TOKEN: 'secret' });
    assert.equal(result.config, null);
    assert.equal(result.problems.length, 2);
    assert.match(result.problems.join(' '), /SOPHIA_API_URL is not set/);
    assert.match(result.problems.join(' '), /start with "sph_"/);
    assert.ok(!result.problems.join(' ').includes('secret'));
  });

  it('takes the Atlassian settings all together or not at all', () => {
    const base = { SOPHIA_API_URL: 'http://localhost/api', SOPHIA_TOKEN: TOKEN };
    const partial = readConfig({ ...base, ATLASSIAN_EMAIL: 'a@example.test' });
    assert.equal(partial.config, null);
    assert.match(partial.problems.join(' '), /go together/);
    const full = readConfig({
      ...base,
      ATLASSIAN_SITE_URL: 'https://example.atlassian.net/wiki',
      ATLASSIAN_EMAIL: 'a@example.test',
      ATLASSIAN_API_TOKEN: 'atl-secret',
    });
    assert.equal(full.config?.atlassian?.origin, 'https://example.atlassian.net');
    assert.equal(readConfig(base).config?.atlassian, null);
    const bad = readConfig({ ...base, SOPHIA_MAX_ATTACHMENT_MB: 'lots' });
    assert.match(bad.problems.join(' '), /SOPHIA_MAX_ATTACHMENT_MB/);
  });
});

describe('Deterministic ids', () => {
  it('computes RFC 4122 UUIDv5', () => {
    assert.equal(
      uuidv5('www.example.com', '6ba7b810-9dad-11d1-80b4-00c04fd430c8'),
      '2ed6657d-e927-568b-95e1-2665a8aea6a2',
    );
  });

  it('gives stable ids per kind and source id', () => {
    assert.equal(importId('confluence_page', '123'), uuidv5('confluence_page:123', IMPORT_NAMESPACE));
    assert.equal(importId('confluence_page', '123'), importId('confluence_page', '123'));
    assert.notEqual(importId('confluence_page', '123'), importId('confluence_attachment', '123'));
    assert.match(importId('confluence_page', '1'), /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe('Version chunks', () => {
  const v = (n: number, size = 10) => ({ title: `v${n}`, body: 'x'.repeat(size), authorUserId: U1, authoredAt: '2020-01-01T00:00:00Z' });
  it('splits by count and by bytes, keeping order', () => {
    const many = Array.from({ length: 1201 }, (_, i) => v(i));
    assert.deepEqual(chunkVersions(many).map((c) => c.length), [500, 500, 201]);
    assert.deepEqual(chunkVersions(many).flat().map((x) => x.title), many.map((x) => x.title));
    const big = [v(1, 600), v(2, 600), v(3, 600)];
    assert.deepEqual(chunkVersions(big, 500, 1000).map((c) => c.length), [1, 1, 1]);
    assert.throws(() => chunkVersions([v(1, 5000)], 500, 1000), /Shorten its body/);
    assert.deepEqual(chunkVersions([]), []);
  });
});

describe('Protected spaces', () => {
  const url = 'https://w.test/spaces/ENG/unlock?token=abc';
  it('SPACE_LOCKED with a link: gives the exact link, never asks for the code, says it lasts an hour', () => {
    const message = describeError(new SophiaApiError(403, 'locked', 'SPACE_LOCKED', { spaceKey: 'ENG', unlockUrl: url }));
    assert.ok(message.includes(url));
    assert.match(message, /ENG/);
    assert.match(message, /arrives in their email THERE \(never in this chat/);
    assert.match(message, /about an hour/);
    assert.match(message, /confirms/);
    assert.match(message, /never ask them for the code/);
    assert.ok(!/password/i.test(message));
  });

  it('SPACE_LOCKED without a link and mcp_disabled: owners do not allow MCP, no retry', () => {
    const message = describeError(new SophiaApiError(403, 'locked', 'SPACE_LOCKED', { spaceKey: 'ENG' }, { reason: 'mcp_disabled' }));
    assert.match(message, /do not allow MCP access/);
    assert.match(message, /Permitir acceso por MCP/);
    assert.match(message, /Do not retry/);
    assert.ok(!/https?:/.test(message));
  });

  it('explains the other protected-space codes', () => {
    assert.match(describeError(new SophiaApiError(409, 'x', 'SPACE_MCP_ACCESS_DISABLED')), /Permitir acceso por MCP/);
    const wrong = describeError(new SophiaApiError(400, 'x', 'SPACE_UNLOCK_CODE_INCORRECT', { attemptsLeft: 2 }));
    assert.match(wrong, /2 attempt\(s\) left/);
    assert.match(wrong, /do not ask for it/);
    assert.match(describeError(new SophiaApiError(400, 'x', 'SPACE_UNLOCK_CODE_EXPIRED')), /new code/);
    assert.match(describeError(new SophiaApiError(429, 'x', 'SPACE_UNLOCK_CODE_TOO_SOON', { seconds: 40 })), /40 second/);
    const notAllowed = describeError(new SophiaApiError(403, 'x', 'API_TOKEN_SPACE_NOT_ALLOWED', { spaceKey: 'FIN' }));
    assert.match(notAllowed, /limited to some spaces and FIN/);
    assert.match(notAllowed, /Conectar con IA/);
    const membersOnly = describeError(new SophiaApiError(403, 'x', 'SPACE_MEMBERS_ONLY', { spaceKey: 'HR' }));
    assert.match(membersOnly, /HR/);
    assert.match(membersOnly, /only its members/);
    assert.match(describeError(new SophiaApiError(409, 'x', 'SPACE_HAS_ACTIVE_OWNER')), /active owner/);
    assert.match(describeError(new SophiaApiError(429, 'x', 'SPACE_UNLOCK_TOO_MANY_ATTEMPTS', { minutes: 15 })), /15 minute/);
    assert.match(describeError(new SophiaApiError(403, 'x', 'SPACE_NOT_OWNER')), /only the owners/);
  });

  it('spaceLine marks protected spaces and shows locked ones by name only', () => {
    const base = { id: 's', key: 'SEC', name: 'Secret', archivedAt: null };
    const locked = spaceLine({ ...base, description: '', myRole: 'viewer', memberCount: null, protected: true, locked: true });
    assert.match(locked, /^SEC · Secret · PROTECTED · LOCKED/);
    assert.ok(!/members|your role|null/.test(locked));
    const open = spaceLine({ ...base, description: 'Plans', myRole: 'admin', memberCount: 3, protected: true, locked: false });
    assert.equal(open, 'SEC · Secret · your role: admin · 3 members · PROTECTED · unlocked — Plans');
    assert.equal(spaceLine({ ...base, description: '', myRole: 'editor', memberCount: 2 }), 'SEC · Secret · your role: editor · 2 members');
  });
});

describe('API errors as messages for the AI', () => {
  it('names the missing scope and says not to retry', () => {
    const message = describeError(
      new SophiaApiError(403, 'Missing scope', 'API_TOKEN_SCOPE_MISSING', {}, { required: ['import:write'] }),
    );
    assert.match(message, /import:write \(import/);
    assert.match(message, /Do not retry/);
    assert.match(message, /global admin/);
  });

  it('explains a version conflict with the way out', () => {
    const message = describeError(new SophiaApiError(409, 'stale', 'PAGE_VERSION_CONFLICT'));
    assert.match(message, /get_page/);
    assert.match(message, /merge/);
    assert.match(message, /NEW version/);
  });

  it('explains why a body was rejected', () => {
    const scheme = describeError(new SophiaApiError(400, 'bad', 'PAGE_BODY_INVALID', {}, { reason: 'link_scheme' }));
    assert.match(scheme, /http\(s\), mailto/);
    const missing = describeError(new SophiaApiError(400, 'bad', 'PAGE_BODY_INVALID', {}, { reason: 'attachment_not_available' }));
    assert.match(missing, /import_attachment/);
    const mention = describeError(new SophiaApiError(400, 'bad', 'COMMENT_BODY_INVALID', {}, { reason: 'mention_unknown' }));
    assert.match(mention, /import_ensure_user/);
  });

  it('maps the import and token codes', () => {
    const reason = (r: string) => describeError(new SophiaApiError(400, 'x', 'IMPORT_VERSIONS_INVALID', {}, { reason: r }));
    assert.match(reason('not_chronological'), /oldest first/);
    assert.match(reason('before_current'), /only appends later versions/);
    assert.match(reason('too_many'), /at most 500/);
    assert.match(reason('empty'), /empty/);
    assert.match(describeError(new SophiaApiError(400, 'x', 'IMPORT_LOOKUP_TOO_MANY', {}, { max: 200 })), /at most 200/);
    assert.match(describeError(new SophiaApiError(409, 'x', 'API_TOKEN_LIMIT', {}, { max: 20 })), /409: 20.*Conectar con IA/);
    assert.match(describeError(new SophiaApiError(403, 'x', 'API_TOKEN_SCOPE_NOT_ALLOWED')), /global admins/);
    assert.match(describeError(new SophiaApiError(401, 'x', 'API_TOKEN_INVALID')), /"Conectar con IA" in the sidebar/);
  });

  it('explains the space, date and rate-limit rules of the import', () => {
    assert.match(describeError(new SophiaApiError(403, 'x', 'IMPORT_SPACE_NOT_IMPORTED')), /import_create_space/);
    const reason = (r: string) => describeError(new SophiaApiError(400, 'x', 'IMPORT_VERSIONS_INVALID', {}, { reason: r }));
    assert.match(reason('in_future'), /10 minutes in the future/);
    assert.match(reason('created_after_first_version'), /created_at is later/);
    assert.match(reason('trashed_before_created'), /earlier than the page created_at/);
    assert.match(describeError(new SophiaApiError(429, 'x', 'RATE_LIMITED')), /IP.*Wait a few minutes, check/);
    const future = new SophiaApiError(400, 'bad', 'VALIDATION_FAILED', {}, {}, ['createdAt: must not be in the future']);
    assert.match(describeError(future), /10 minutes in the future/);
  });

  it('handles tokens, types, ids, network and plain statuses', () => {
    assert.match(describeError(new SophiaApiError(401, 'x', 'API_TOKEN_INVALID')), /expired, revoked/);
    assert.match(describeError(new SophiaApiError(403, 'x', 'API_TOKEN_ROUTE_NOT_ALLOWED')), /web app/);
    assert.match(
      describeError(new SophiaApiError(400, 'x', 'ATTACHMENT_TYPE_NOT_ALLOWED', {}, { allowed: ['image/png', 'text/csv'] })),
      /image\/png, text\/csv/,
    );
    assert.match(describeError(new SophiaApiError(409, 'x', 'IMPORT_ID_TAKEN')), /not imported from this source/);
    assert.match(describeError(new SophiaApiError(NETWORK_ERROR, 'Could not reach Sophia')), /SOPHIA_API_URL/);
    assert.match(describeError(new SophiaApiError(404, 'Page not found', 'PAGE_NOT_FOUND')), /Not found \(404\)/);
    assert.match(describeError(new SophiaApiError(429, 'slow')), /429/);
    assert.equal(describeError(new ToolInputError('nope')), 'nope');
    assert.ok(!describeError(new Error(`boom ${'x'}`)).includes('sph_'));
  });
});

interface Call {
  method: string;
  path: string;
  query?: Record<string, unknown>;
  body?: Record<string, unknown>;
}

const person = (id: string, displayName: string) => ({ id, displayName });
const page = (extra: Record<string, unknown> = {}) => ({
  id: P1,
  space: { id: 's1', key: 'ENG', name: 'Engineering' },
  parentPageId: null,
  title: 'Runbook',
  body: 'Hello',
  version: 3,
  createdBy: person(U1, 'Ana Perez'),
  updatedBy: person(U1, 'Ana Perez'),
  createdAt: '2026-11-01T10:00:00.000Z',
  updatedAt: '2026-11-02T10:00:00.000Z',
  trashedAt: null,
  breadcrumbs: [{ id: P2, title: 'Home' }],
  myRole: 'editor',
  ...extra,
});

/** Answers like the Sophia API and records every call. */
class FakeApi implements SophiaApi {
  calls: Call[] = [];
  puts: { url: string; headers: Record<string, string>; size: number }[] = [];
  failWith: SophiaApiError | null = null;
  /** The labels of page P1 (null: an API that predates labels answers 404). */
  labels: string[] | null | undefined = ['howto', 'runbook'];
  pageOverride: Record<string, unknown> = {};
  spaceCount = 3;
  /** Adds a protected space that is locked and one that is unlocked to the list. */
  withProtected = false;
  archiveRows: unknown[] = [];

  private record(method: string, path: string, extra: Partial<Call>) {
    this.calls.push({ method, path, ...extra });
    if (this.failWith) throw this.failWith;
  }

  async get(path: string, query?: Record<string, unknown>): Promise<never> {
    this.record('GET', path, { query });
    const answer = (value: unknown) => value as never;
    if (path === '/users/me')
      return answer({ id: U1, email: 'ana@example.test', firstName: 'Ana', lastName: 'Perez', displayName: 'Ana Perez', role: 'admin' });
    if (path === '/spaces') {
      const rows: Record<string, unknown>[] = Array.from({ length: this.spaceCount }, (_, i) => ({
        id: `s${i}`, key: `SP${i}`, name: `Space ${i}`, description: 'd'.repeat(300), archivedAt: null, myRole: 'editor', memberCount: 4,
      }));
      if (this.withProtected) {
        rows.push(
          { id: 'sl', key: 'LOCK', name: 'Locked one', description: '', archivedAt: null, myRole: 'viewer', memberCount: null, protected: true, locked: true, unlockExpiresAt: null },
          { id: 'su', key: 'OPEN', name: 'Open one', description: 'Plans', archivedAt: null, myRole: 'editor', memberCount: 2, protected: true, locked: false, mcpAccessAllowed: true, unlockExpiresAt: '2026-12-19T12:00:00Z' },
        );
      }
      return answer(rows);
    }
    if (path === '/spaces/ENG/tree')
      return answer([
        { id: P2, parentPageId: null, title: 'Home', position: 0, updatedAt: '2026-11-01T00:00:00Z' },
        { id: P1, parentPageId: P2, title: 'Runbook', position: 1, updatedAt: '2026-11-01T00:00:00Z' },
        { id: F1, parentPageId: P2, title: 'Intro', position: 0, updatedAt: '2026-11-01T00:00:00Z' },
      ]);
    if (path === `/pages/${P1}/labels`) {
      if (this.labels === null) throw new SophiaApiError(404, 'not found');
      if (this.labels === undefined) throw new SophiaApiError(500, 'boom');
      return answer(this.labels.map((name) => ({ name })));
    }
    if (path === `/pages/${P1}`) return answer(page(this.pageOverride));
    if (path === `/pages/${P1}/versions`)
      return answer([
        { version: 3, title: 'Runbook', author: person(U1, 'Ana Perez'), authoredAt: '2026-11-02T10:00:00Z', current: true },
        { version: 2, title: 'Old', author: person(U2, 'Bo'), authoredAt: '2026-11-01T10:00:00Z', current: false },
      ]);
    if (path === `/pages/${P1}/versions/2`)
      return answer({ version: 2, title: 'Old', body: 'older text', author: person(U2, 'Bo'), authoredAt: '2026-11-01T10:00:00Z' });
    if (path === '/search') {
      const hits = [{ pageId: P1, title: 'Runbook', space: { key: 'ENG', name: 'Engineering' }, snippet: 'restart the\nserver', updatedAt: '2026-11-02T10:00:00Z', archived: false }];
      if (query?.includeArchived === true) hits.push({ pageId: F1, title: 'Old runbook', space: { key: 'ENG', name: 'Engineering' }, snippet: '', updatedAt: '2024-12-19T10:00:00Z', archived: true });
      return answer(hits);
    }
    if (path === '/spaces/ENG/archive')
      return answer(this.archiveRows);
    if (path === '/pages/recent')
      return answer([{ pageId: P1, title: 'Runbook', space: { key: 'ENG', name: 'Engineering' }, updatedAt: '2026-11-02T10:00:00Z' }]);
    if (path === `/pages/${P1}/comments`)
      return answer([
        { id: 'c2', pageId: P1, parentCommentId: 'c1', author: person(U2, 'Bo'), body: 'reply', createdAt: '2026-11-02T11:00:00Z', editedAt: null, deleted: false },
        { id: 'c1', pageId: P1, parentCommentId: null, author: person(U1, 'Ana Perez'), body: 'first', createdAt: '2026-11-02T10:00:00Z', editedAt: null, deleted: false },
        { id: 'c3', pageId: P1, parentCommentId: null, author: person(U1, 'Ana Perez'), body: null, createdAt: '2026-11-02T12:00:00Z', editedAt: null, deleted: true },
      ]);
    if (path === `/pages/${P1}/attachments`)
      return answer([{ id: F1, pageId: P1, fileName: 'diagram [v2].png', contentType: 'image/png', sizeBytes: 2048, status: 'ready', uploadedBy: person(U1, 'Ana'), createdAt: '2026-11-02T10:00:00Z' }]);
    if (path === '/import/users')
      return answer([
        { id: U1, email: 'ana@example.test', displayName: 'Ana Perez', deactivated: false },
        { id: U2, email: 'bo@example.test', displayName: 'Bo', deactivated: true },
      ]);
    if (path === '/import/map')
      return answer((query?.sourceIds as string[]).filter((id) => id === '100' || id === 'cm-1').map((id) => ({ sourceId: id, entityId: id === '100' ? P1 : F1 })));
    if (path.startsWith('/import/pages/') && path.endsWith('/check')) return answer({ missingAttachments: [F1] });
    throw new Error(`Unexpected GET ${path}`);
  }

  async post(path: string, body: Record<string, unknown>): Promise<never> {
    this.record('POST', path, { body });
    const answer = (value: unknown) => value as never;
    if (path === '/spaces/ENG/pages') return answer(page({ version: 1, title: body.title }));
    if (path === `/pages/${P1}/archive`) return answer(page({ archived: { at: '2026-12-16T12:00:00.000Z', by: person(U1, 'Ana Perez') } }));
    if (path === `/pages/${P1}/move`) return answer(page({ space: { key: (body.spaceKey as string | undefined) ?? 'ENG', name: 'Target' } }));
    if (path === `/pages/${P1}/unarchive`) return answer(page({ archived: null }));
    if (path === `/pages/${P1}/comments`) return answer({ id: 'c9', createdAt: '2026-11-03T10:00:00Z' });
    if (path === `/pages/${P1}/attachments`)
      return answer({
        attachment: { id: F1, pageId: P1, fileName: body.fileName, contentType: body.contentType, sizeBytes: body.sizeBytes, status: 'pending' },
        upload: { url: 'https://storage.test/put/abc', method: 'PUT', headers: { 'Content-Type': String(body.contentType), 'x-amz-meta': 'k' } },
      });
    if (path === `/attachments/${F1}/complete`)
      return answer({ id: F1, pageId: P1, fileName: 'x.png', contentType: 'image/png', sizeBytes: 3, status: 'ready' });
    if (path === '/import/users') return answer({ user: { id: U2, email: body.email, displayName: 'Bo', deactivated: body.deactivated }, created: true });
    if (path === '/import/spaces') return answer({ space: { id: 's9', key: body.key, name: body.name }, created: false });
    if (path === '/import/spaces/ENG/pages') return answer({ page: { id: body.id, version: (body.versions as unknown[]).length }, created: true });
    if (path.endsWith('/versions') && path.startsWith('/import/pages/')) return answer({ page: { id: path.split('/')[3], version: 7 } });
    if (path === `/import/pages/${P1}/comments`) return answer({ comment: { id: 'ic1' }, created: true });
    if (path === `/import/pages/${P1}/purge`) return answer({ pages: 3, versions: 11, comments: 2, attachments: 4 });
    throw new Error(`Unexpected POST ${path}`);
  }

  async put(path: string, body: Record<string, unknown>): Promise<never> {
    this.record('PUT', path, { body });
    if (path === `/pages/${P1}/labels`) {
      this.labels = body.labels as string[];
      return { labels: this.labels } as never;
    }
    if (path === `/pages/${P1}`) return page({ version: Number(body.version) + 1, title: body.title, body: body.body }) as never;
    if (path.startsWith('/import/spaces/ENG/members/')) return { created: true } as never;
    throw new Error(`Unexpected PUT ${path}`);
  }

  async putFile(url: string, body: Uint8Array, headers: Record<string, string>): Promise<void> {
    this.puts.push({ url, headers, size: body.length });
  }

  writes() {
    return this.calls.filter((call) => call.method !== 'GET');
  }
}

describe('Tools, through an MCP client, with a fake API', () => {
  let api: FakeApi;
  let client: Client;
  let folder = '';

  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as { type: string; text: string }[];
    return { text: content.map((c) => c.text).join('\n'), isError: result.isError === true };
  }

  before(async () => {
    const { mkdtemp, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    folder = await mkdtemp(join(tmpdir(), 'sophia-mcp-test-'));
    await writeFile(join(folder, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    api = new FakeApi();
    const server = new McpServer({ name: 'sophia', version: 'test' });
    registerTools(server, new Sophia(api, 'https://w.test/sophia'), { maxFileBytes: 1024 * 1024, atlassian: null });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  });

  beforeEach(() => {
    api.calls = [];
    api.puts = [];
    api.failWith = null;
    api.labels = ['howto', 'runbook'];
    api.pageOverride = {};
    api.spaceCount = 3;
    api.withProtected = false;
    api.archiveRows = [];
  });

  after(() => client.close());

  it('registers every tool of the contract with a description', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, [
      'add_comment', 'archive_page', 'create_page', 'get_page', 'get_page_tree', 'import_add_member', 'import_attachment',
      'import_check_page', 'import_comment', 'import_create_space', 'import_ensure_user', 'import_find_users',
      'import_ids', 'import_lookup', 'import_page', 'import_page_versions', 'import_purge_page', 'list_archived_pages', 'list_attachments', 'list_comments',
      'list_spaces', 'move_page', 'recent_pages', 'search_pages', 'set_page_labels', 'unarchive_page', 'update_page', 'upload_attachment', 'whoami',
    ]);
    for (const tool of tools) assert.ok((tool.description ?? '').length > 40, tool.name);
    const text = (name: string) => tools.find((t) => t.name === name)?.description ?? '';
    for (const name of ['create_page', 'update_page', 'get_page', 'import_page']) {
      assert.match(text(name), /\[!INFO\]/);
      assert.match(text(name), /attachment:<uuid>/);
      assert.match(text(name), /user:<uuid>/);
      assert.match(text(name), /Raw HTML is NOT rendered/);
    }
    for (const name of ['import_add_member', 'import_page', 'import_page_versions', 'import_attachment', 'import_comment']) {
      assert.match(text(name), /IMPORT_SPACE_NOT_IMPORTED/, name);
    }
    assert.match(text('import_comment'), /flattens threads to ONE level/);
  });

  it('whoami, list_spaces, search and recent answer in short lines', async () => {
    assert.match((await call('whoami')).text, /Ana Perez <ana@example.test> · global role: admin/);
    const spaces = await call('list_spaces', { archived: 'all', search: 'sp' });
    assert.match(spaces.text, /^SP0 · Space 0 · your role: editor · 4 members — d+…/);
    assert.deepEqual(api.calls[1].query, { search: 'sp', archived: 'all' });
    const search = await call('search_pages', { query: 'restart', space_key: 'ENG', limit: 5 });
    assert.equal(search.text, `Runbook · ENG · ${P1} · 2026-11-02 10:00 — restart the server`);
    assert.deepEqual(api.calls[2].query, { q: 'restart', spaceKey: 'ENG', limit: 5 });
    assert.match((await call('recent_pages')).text, /Runbook · ENG/);
    assert.equal(api.calls[3].query?.limit, 10);
  });

  it('shows the page tree in sidebar order and a subtree', async () => {
    const tree = await call('get_page_tree', { space_key: 'ENG' });
    assert.equal(tree.text, `3 pages in ENG:\n- Home (${P2})\n  - Intro (${F1})\n  - Runbook (${P1})`);
    const sub = await call('get_page_tree', { space_key: 'ENG', root_page_id: P1 });
    assert.match(sub.text, /^3 pages in ENG:\n- Runbook/);
  });

  it('get_page returns the body, version and links; an older version and history on request', async () => {
    const result = await call('get_page', { page_id: P1 });
    assert.match(result.text, /Version: 3/);
    assert.match(result.text, new RegExp(`URL: https://w\\.test/sophia/spaces/ENG/pages/${P1}`));
    assert.match(result.text, new RegExp(`Link inside bodies: /sophia/spaces/ENG/pages/${P1}`));
    assert.match(result.text, /Path: Home > Runbook/);
    assert.match(result.text, /--- body ---\nHello$/);
    const old = await call('get_page', { page_id: P1, version: 2, history: true });
    assert.match(old.text, /OLD VERSION 2 of 3/);
    assert.match(old.text, /v2 · 2026-11-01 10:00 · Bo · Old/);
    assert.match(old.text, /older text$/);
  });

  it('get_page lists the labels, and still works against an API that has none', async () => {
    assert.match((await call('get_page', { page_id: P1 })).text, /^Labels: howto, runbook$/m);
    api.labels = [];
    assert.match((await call('get_page', { page_id: P1 })).text, /^Labels: none$/m);
    api.labels = null;
    const old = await call('get_page', { page_id: P1 });
    assert.equal(old.isError, false);
    assert.doesNotMatch(old.text, /Labels:/);
    assert.match(old.text, /--- body ---/);
    api.labels = undefined;
    const broken = await call('get_page', { page_id: P1 });
    assert.equal(broken.isError, false);
    assert.match(broken.text, /^Labels: unavailable \(500\)$/m);
    assert.match(broken.text, /--- body ---/);
  });

  it('set_page_labels replaces the set with normalized names', async () => {
    const result = await call('set_page_labels', { page_id: P1, labels: ['How To', 'ADR 12', 'how-to', '€€'] });
    assert.equal(result.isError, false, result.text);
    assert.deepEqual(api.labels, ['how-to', 'adr-12']);
    assert.match(result.text, /Labels of .*: how-to, adr-12/);
    assert.match(result.text, /label dropped/);
    const cleared = await call('set_page_labels', { page_id: P1, labels: [] });
    assert.match(cleared.text, /: none/);
    assert.deepEqual(api.labels, []);
    const bad = await call('set_page_labels', { page_id: P1, labels: ['€€', '***'] });
    assert.equal(bad.isError, true);
    assert.match(bad.text, /None of those names/);
  });

  it('the body syntax guide documents rich tables, columns and chips', async () => {
    const { tools } = await client.listTools();
    for (const name of ['create_page', 'update_page', 'get_page']) {
      const text = tools.find((t) => t.name === name)?.description ?? '';
      assert.match(text, /<table data-widths/);
      assert.match(text, /<columns data-widths/);
      assert.match(text, /\(date:2025-05-29\)/);
      assert.match(text, /\(status:green\)/);
    }
  });

  it('cuts a long body and says how to continue and not to save it', async () => {
    api.pageOverride = { body: 'x'.repeat(2500) };
    const cut = await call('get_page', { page_id: P1, max_chars: 1000 });
    assert.match(cut.text, /characters 0–1000 of 2500; CUT: call get_page again with offset=1000/);
    assert.match(cut.text, /do not save this partial text/);
    const rest = await call('get_page', { page_id: P1, offset: 1000, max_chars: 5000 });
    assert.match(rest.text, /characters 1000–2500 of 2500 ---/);
    assert.ok(!/CUT/.test(rest.text));
  });

  it('list_spaces marks protected spaces and shows the locked one by name only', async () => {
    api.spaceCount = 1;
    api.withProtected = true;
    const lines = (await call('list_spaces')).text.split('\n');
    assert.equal(lines.length, 3);
    assert.match(lines[1], /^LOCK · Locked one · PROTECTED · LOCKED/);
    assert.ok(!/members|your role/.test(lines[1]));
    assert.equal(lines[2], 'OPEN · Open one · your role: editor · 2 members · PROTECTED · unlocked — Plans');
  });

  it('caps long lists with a notice', async () => {
    api.spaceCount = 400;
    const spaces = await call('list_spaces');
    assert.ok(spaces.text.length < 20_200);
    assert.match(spaces.text, /output cut at 20000 characters/);
  });

  it('create_page sends the contract body and returns id, version and url', async () => {
    const result = await call('create_page', { space_key: 'ENG', title: ' New ', body: '# Hi', parent_page_id: P2 });
    assert.deepEqual(api.writes()[0], {
      method: 'POST',
      path: '/spaces/ENG/pages',
      body: { title: 'New', body: '# Hi', parentPageId: P2 },
    });
    assert.match(result.text, /^Created New \(/);
    assert.match(result.text, /version 1/);
  });

  it('update_page sends the version, keeps what is omitted and explains a 409', async () => {
    await call('update_page', { page_id: P1, version: 3, body: 'new body' });
    assert.deepEqual(api.writes()[0].body, { title: 'Runbook', body: 'new body', version: 3 });
    api.calls = [];
    await call('update_page', { page_id: P1, version: 3, title: 'T2', body: 'b' });
    assert.deepEqual(api.calls.map((c) => c.method), ['PUT']);
    const none = await call('update_page', { page_id: P1, version: 3 });
    assert.equal(none.isError, true);
    api.failWith = new SophiaApiError(409, 'stale', 'PAGE_VERSION_CONFLICT');
    const conflict = await call('update_page', { page_id: P1, version: 2, title: 'a', body: 'b' });
    assert.equal(conflict.isError, true);
    assert.match(conflict.text, /read the page again with get_page, merge/);
  });

  it('archive_page and unarchive_page send withChildren (true by default) and answer like a write', async () => {
    const archived = await call('archive_page', { page_id: P1 });
    assert.deepEqual(api.writes()[0], { method: 'POST', path: `/pages/${P1}/archive`, body: { withChildren: true } });
    assert.match(archived.text, /^Archived Runbook \(/);
    assert.match(archived.text, /Archived 2026-12-16 12:00 UTC by Ana Perez \(read-only\)/);
    assert.match(archived.text, /descendants were archived with it/);
    await call('archive_page', { page_id: P1, with_children: false });
    assert.deepEqual(api.writes()[1].body, { withChildren: false });
    const alone = await call('archive_page', { page_id: P1, with_children: false });
    assert.match(alone.text, /children moved up one level/);
    api.calls = [];
    const back = await call('unarchive_page', { page_id: P1 });
    assert.deepEqual(api.writes()[0], { method: 'POST', path: `/pages/${P1}/unarchive`, body: { withChildren: true } });
    assert.match(back.text, /^Unarchived Runbook/);
    await call('unarchive_page', { page_id: P1, with_children: false });
    assert.deepEqual(api.writes()[1].body, { withChildren: false });
    const bad = await call('archive_page', { page_id: 'nope' });
    assert.equal(bad.isError, true);
  });

  it('move_page sends parentPageId, a last-by-default position and spaceKey only when given', async () => {
    const same = await call('move_page', { page_id: P1, parent_page_id: P2 });
    assert.deepEqual(api.writes()[0], { method: 'POST', path: `/pages/${P1}/move`, body: { parentPageId: P2, position: 1_000_000 } });
    assert.ok(!('spaceKey' in (api.writes()[0].body as object)));
    assert.match(same.text, /^Moved Runbook \(/);
    assert.match(same.text, new RegExp(`Now under ${P2} in ENG`));
    const across = await call('move_page', { page_id: P1, parent_page_id: null, position: 2, space_key: 'OPS' });
    assert.deepEqual(api.writes()[1].body, { parentPageId: null, position: 2, spaceKey: 'OPS' });
    assert.match(across.text, /space OPS/);
    assert.match(across.text, /Now at the root of OPS\. Its subpages moved with it\./);
    const zero = await call('move_page', { page_id: P1, parent_page_id: null, position: 0 });
    assert.equal((api.writes()[2].body as { position: number }).position, 0);
    assert.ok(!zero.isError);
    for (const bad of [{ page_id: 'nope', parent_page_id: null }, { page_id: P1 }, { page_id: P1, parent_page_id: null, position: -1 }]) {
      assert.equal((await call('move_page', bad)).isError, true);
    }
  });

  it('move_page explains subpages, both spaces and protected spaces, and maps its errors', async () => {
    const { tools } = await client.listTools();
    const description = tools.find((t) => t.name === 'move_page')?.description ?? '';
    assert.match(description, /subpages move along/);
    assert.match(description, /editor role in BOTH spaces/);
    assert.match(description, /links to the page keep working/);
    assert.match(description, /owner of that space/);
    api.failWith = new SophiaApiError(400, 'bad space', 'PAGE_MOVE_TARGET_SPACE_INVALID');
    const invalid = await call('move_page', { page_id: P1, parent_page_id: null, space_key: 'OPS' });
    assert.equal(invalid.isError, true);
    assert.match(invalid.text, /cannot go to that space \(400\)/);
    api.failWith = new SophiaApiError(403, 'owner', 'PAGE_MOVE_PROTECTED_SOURCE');
    const protectedSource = await call('move_page', { page_id: P1, parent_page_id: null, space_key: 'OPS' });
    assert.match(protectedSource.text, /requires being an owner of that space/);
    api.failWith = new SophiaApiError(409, 'archived', 'PAGE_ARCHIVED');
    assert.match((await call('move_page', { page_id: P1, parent_page_id: null })).text, /Unarchive it first/);
    api.failWith = new SophiaApiError(409, 'trash', 'PAGE_IN_TRASH');
    assert.match((await call('move_page', { page_id: P1, parent_page_id: null })).text, /in the trash/);
  });

  it('the archive tools describe read-only pages and the one-level-up behavior', async () => {
    const { tools } = await client.listTools();
    const text = (name: string) => tools.find((t) => t.name === name)?.description ?? '';
    assert.match(text('archive_page'), /READ-ONLY/);
    assert.match(text('archive_page'), /move up one level/);
    assert.match(text('archive_page'), /pages:write/);
    assert.match(text('unarchive_page'), /root page/);
    assert.match(text('list_archived_pages'), /pages:read/);
    assert.match(text('search_pages'), /include_archived/);
  });

  it('list_archived_pages lists title, id, parent, who and when', async () => {
    const none = await call('list_archived_pages', { space_key: 'ENG' });
    assert.equal(none.text, 'ENG has no archived pages.');
    api.archiveRows = [
      { id: P1, parentPageId: null, title: 'Transactional Engine', archivedAt: '2024-12-19T10:15:00.000Z', archivedBy: person(U1, 'Ana Perez') },
      { id: F1, parentPageId: P1, title: 'Wallet', archivedAt: '2024-12-19T10:15:00.000Z', archivedBy: person(U2, 'Bo') },
    ];
    const list = await call('list_archived_pages', { space_key: 'ENG' });
    assert.equal(api.calls.at(-1)?.path, '/spaces/ENG/archive');
    assert.equal(
      list.text,
      `2 archived page(s) in ENG:\nTransactional Engine · ${P1} · parent none (root) · archived 2024-12-19 10:15 UTC by Ana Perez\nWallet · ${F1} · parent ${P1} · archived 2024-12-19 10:15 UTC by Bo`,
    );
  });

  it('get_page says when a page is archived and read-only', async () => {
    const plain = await call('get_page', { page_id: P1 });
    assert.ok(!/Archived/.test(plain.text));
    api.pageOverride = { archived: { at: '2024-12-19T10:15:00.000Z', by: person(U2, 'Bo') } };
    const archived = await call('get_page', { page_id: P1 });
    assert.match(archived.text, /\nArchived 2024-12-19 10:15 UTC by Bo \(read-only\)\n/);
  });

  it('search_pages leaves archived pages out unless include_archived, and marks them', async () => {
    await call('search_pages', { query: 'run' });
    assert.ok(!('includeArchived' in (api.calls.at(-1)?.query ?? {})), 'false is not sent');
    const all = await call('search_pages', { query: 'run', include_archived: true });
    assert.equal(api.calls.at(-1)?.query?.includeArchived, true);
    const lines = all.text.split('\n');
    assert.equal(lines.length, 2);
    assert.ok(!/ARCHIVED/.test(lines[0]));
    assert.match(lines[1], /^Old runbook · ENG · .* · 2024-12-19 10:00 · ARCHIVED/);
  });

  it('every write to an archived page explains PAGE_ARCHIVED and how to get out', async () => {
    api.failWith = new SophiaApiError(409, 'archived', 'PAGE_ARCHIVED');
    const expected = 'The page, or its parent, is archived (409): it is read-only. Unarchive it first with unarchive_page.';
    for (const [name, args] of [
      ['update_page', { page_id: P1, version: 3, title: 'T', body: 'b' }],
      ['add_comment', { page_id: P1, body: 'hi' }],
      ['set_page_labels', { page_id: P1, labels: ['a'] }],
      ['create_page', { space_key: 'ENG', title: 'x', parent_page_id: P2 }],
    ] as const) {
      const result = await call(name, args);
      assert.equal(result.isError, true, name);
      assert.equal(result.text, expected, name);
    }
    assert.equal(describeError(new SophiaApiError(409, 'x', 'PAGE_ARCHIVED')), expected);
    assert.match(describeError(new SophiaApiError(409, 'x', 'PAGE_NOT_ARCHIVED')), /not archived \(409\)/);
  });

  it('comments: lists threads and adds a reply', async () => {
    const list = await call('list_comments', { page_id: P1 });
    assert.equal(
      list.text,
      '- [2026-11-02 10:00] c1 Ana Perez: first\n  ↳ - [2026-11-02 11:00] c2 Bo: reply\n- [2026-11-02 12:00] c3 (deleted comment)',
    );
    await call('add_comment', { page_id: P1, body: 'thanks', parent_comment_id: 'c1'.padEnd(36, '0').replace(/^c1/, '66666666-6666-4666-8666-66666666') });
    assert.equal(api.writes().length, 0, 'an invalid parent id is rejected before any call');
    const parent = '66666666-6666-4666-8666-666666666666';
    const added = await call('add_comment', { page_id: P1, body: 'thanks', parent_comment_id: parent });
    assert.deepEqual(api.writes()[0].body, { body: 'thanks', parentCommentId: parent });
    assert.match(added.text, /Comment added \(c9\).*as a reply/);
  });

  it('list_attachments gives the token to paste', async () => {
    const result = await call('list_attachments', { page_id: P1 });
    assert.equal(result.text, `diagram [v2].png · image/png · 2 KB · ![diagram v2.png](attachment:${F1})`);
  });

  it('upload_attachment reserves, PUTs with the signed headers, completes and returns the token', async () => {
    const { join } = await import('node:path');
    const result = await call('upload_attachment', { page_id: P1, path: join(folder, 'shot.png') });
    assert.deepEqual(
      api.writes().map((c) => [c.path, c.body]),
      [
        [`/pages/${P1}/attachments`, { fileName: 'shot.png', contentType: 'image/png', sizeBytes: 7 }],
        [`/attachments/${F1}/complete`, {}],
      ],
    );
    assert.deepEqual(api.puts, [
      { url: 'https://storage.test/put/abc', headers: { 'Content-Type': 'image/png', 'x-amz-meta': 'k' }, size: 7 },
    ]);
    assert.match(result.text, new RegExp(`!\\[shot\\.png\\]\\(attachment:${F1}\\)`));
    const missing = await call('upload_attachment', { page_id: P1, path: join(folder, 'nope.png') });
    assert.match(missing.text, /File not found/);
  });

  it('import_ids computes ids with no API call', async () => {
    const result = await call('import_ids', { type: 'confluence_page', source_ids: ['100', '200'], space_key: 'ENG' });
    assert.equal(api.calls.length, 0);
    assert.match(result.text.split('\n')[0], new RegExp(`^100 → ${importId('confluence_page', '100')} · /sophia/spaces/ENG/pages/`));
    const file = await call('import_ids', { type: 'confluence_attachment', source_ids: ['9'], file_name: 'a (1).png' });
    assert.match(file.text, new RegExp(`!\\[a 1\\.png\\]\\(attachment:${importId('confluence_attachment', '9')}\\)`));
  });

  it('import users and spaces send the contract shapes', async () => {
    const found = await call('import_find_users', { search: 'a' });
    assert.deepEqual(api.calls[0].query, { search: 'a' });
    assert.match(found.text, /Bo · bo@example\.test · deactivated/);
    const user = await call('import_ensure_user', { email: 'bo@example.test', first_name: 'Bo', last_name: 'Li', deactivated: true });
    assert.deepEqual(api.writes()[0].body, { email: 'bo@example.test', firstName: 'Bo', lastName: 'Li', displayName: undefined, deactivated: true });
    assert.match(user.text, /^Created: /);
    const space = await call('import_create_space', { source_id: 'ENGX', key: 'ENG', name: 'Eng', created_by_user_id: U1 });
    assert.deepEqual(api.writes()[1].body, { sourceId: 'ENGX', key: 'ENG', name: 'Eng', description: undefined, createdByUserId: U1, createdAt: undefined });
    assert.match(space.text, /^Already imported \(unchanged\) space ENG/);
    const member = await call('import_add_member', { space_key: 'ENG', user_id: U2, role: 'editor' });
    assert.deepEqual(api.writes()[2], { method: 'PUT', path: `/import/spaces/ENG/members/${U2}`, body: { role: 'editor' } });
    assert.match(member.text, /Added as editor/);
  });

  it('import_page defaults the id from the Confluence id and sends the full history', async () => {
    const result = await call('import_page', {
      space_key: 'ENG',
      source_id: '100',
      parent_page_id: P2,
      position: 2,
      created_by_user_id: U1,
      created_at: '2020-01-01T00:00:00.000Z',
      versions: [
        { title: 'v1', body: 'one', author_user_id: U1, authored_at: '2020-01-01T00:00:00.000Z' },
        { title: 'v2', body: 'two', author_user_id: U2, authored_at: '2020-02-01T00:00:00.000Z' },
      ],
      trashed: { at: '2021-01-01T00:00:00.000Z', by_user_id: U2 },
    });
    const body = api.writes()[0].body as Record<string, unknown>;
    assert.equal(body.id, importId('confluence_page', '100'));
    assert.equal(body.sourceId, '100');
    assert.equal(body.parentPageId, P2);
    assert.deepEqual(body.trashed, { at: '2021-01-01T00:00:00.000Z', byUserId: U2 });
    assert.deepEqual((body.versions as unknown[])[1], { title: 'v2', body: 'two', authorUserId: U2, authoredAt: '2020-02-01T00:00:00.000Z' });
    assert.match(result.text, new RegExp(`^Created page ${importId('confluence_page', '100')} · version 2 · link inside bodies: /sophia/spaces/ENG/pages/`));
    const bad = await call('import_page', {
      space_key: 'ENG', source_id: '1', created_by_user_id: U1, created_at: 'yesterday', versions: [],
    });
    assert.equal(bad.isError, true);
  });

  it('import_page resolves a Confluence parent, accepts a uuid parent and splits long histories', async () => {
    const version = (i: number) => ({ title: `v${i}`, body: 'b', author_user_id: U1, authored_at: '2020-01-01T00:00:00.000Z' });
    const args = { space_key: 'ENG', source_id: '200', created_by_user_id: U1, created_at: '2020-01-01T00:00:00.000Z' };
    const result = await call('import_page', { ...args, parent_page_id: '100', versions: Array.from({ length: 1100 }, (_, i) => version(i)) });
    const writes = api.writes();
    assert.equal(writes.length, 3);
    assert.equal((writes[0].body as Record<string, unknown>).parentPageId, P1);
    assert.equal((writes[0].body as { versions: unknown[] }).versions.length, 500);
    assert.match(writes[1].path, new RegExp(`^/import/pages/${importId('confluence_page', '200')}/versions$`));
    assert.equal((writes[2].body as { versions: unknown[] }).versions.length, 100);
    assert.match(result.text, /history sent in 3 requests/);
    api.calls = [];
    await call('import_page', { ...args, parent_page_id: P2, versions: [version(1)] });
    assert.equal((api.writes()[0].body as Record<string, unknown>).parentPageId, P2);
    assert.equal(api.calls.length, 1, 'a uuid parent needs no lookup');
    api.calls = [];
    const orphan = await call('import_page', { ...args, parent_page_id: '999', versions: [version(1)] });
    assert.match(orphan.text, /parent page "999" is not imported yet/);
    assert.equal(api.writes().length, 0);
  });

  it('import_page_versions, import_comment, import_lookup and import_check_page', async () => {
    const more = await call('import_page_versions', {
      page_id: P1,
      versions: [{ title: 't', body: 'b', author_user_id: U1, authored_at: '2021-01-01T00:00:00Z' }],
    });
    assert.deepEqual(api.writes()[0].body, { versions: [{ title: 't', body: 'b', authorUserId: U1, authoredAt: '2021-01-01T00:00:00Z' }] });
    assert.match(more.text, /Page now at .* version 7/);
    const comment = await call('import_comment', {
      page_id: P1, source_id: 'c-1', body: 'hi', author_user_id: U2, created_at: '2021-01-01T00:00:00Z', edited_at: '2021-01-02T00:00:00Z',
    });
    assert.deepEqual(api.writes()[1].body, {
      sourceId: 'c-1', parentCommentId: undefined, body: 'hi', authorUserId: U2, createdAt: '2021-01-01T00:00:00Z', editedAt: '2021-01-02T00:00:00Z',
    });
    assert.match(comment.text, /Created comment ic1/);
    // a Confluence parent id goes through the import map
    await call('import_comment', { page_id: P1, source_id: 'c-2', parent_comment_id: 'cm-1', body: 'r', author_user_id: U2, created_at: '2021-01-01T00:00:00Z' });
    assert.equal((api.writes().at(-1)?.body as Record<string, unknown>).parentCommentId, F1);
    const notYet = await call('import_comment', { page_id: P1, source_id: 'c-3', parent_comment_id: 'nope', body: 'r', author_user_id: U2, created_at: '2021-01-01T00:00:00Z' });
    assert.match(notYet.text, /not imported yet/);
    const lookup = await call('import_lookup', { source_ids: ['100', '101'] });
    assert.deepEqual(api.calls.at(-1)?.query, { type: 'confluence_page', sourceIds: ['100', '101'] });
    assert.equal(lookup.text, `100 → ${P1}\nNot imported: 101`);
    const check = await call('import_check_page', { page_id: P1 });
    assert.match(check.text, new RegExp(`1 referenced file\\(s\\) not ready.*\\n${F1}`));
  });

  it('import_purge_page purges by Sophia id or by Confluence id and explains a refusal', async () => {
    const byId = await call('import_purge_page', { confirm: true, page_id: P1 });
    assert.equal(byId.isError, false, byId.text);
    assert.deepEqual(api.writes().at(-1), { method: 'POST', path: `/import/pages/${P1}/purge`, body: {} });
    assert.match(byId.text, /^Purged "Runbook"/);
    assert.match(byId.text, /3 page\(s\), 11 version\(s\), 2 comment\(s\), 4 file\(s\)/);
    assert.equal(api.calls[0].path, `/pages/${P1}`, 'the page is read before it is purged');
    api.calls = [];
    for (const confirm of [undefined, false, 'true']) {
      const refused = await call('import_purge_page', { page_id: P1, ...(confirm === undefined ? {} : { confirm }) });
      assert.equal(refused.isError, true);
    }
    assert.equal(api.calls.length, 0, 'without confirm: true nothing is called');
    const byContent = await call('import_purge_page', { confirm: true, content_id: '100' });
    assert.equal(api.calls[0].path, '/import/map');
    assert.equal(api.writes()[0].path, `/import/pages/${P1}/purge`);
    assert.match(byContent.text, /3 page/);
    api.calls = [];
    const unknown = await call('import_purge_page', { confirm: true, content_id: '999' });
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, /not imported.*Nothing was deleted/);
    assert.equal(api.writes().length, 0);
    const neither = await call('import_purge_page', { confirm: true });
    assert.equal(neither.isError, true);
    assert.match(neither.text, /exactly one of page_id/);
    api.failWith = new SophiaApiError(409, 'A comment was made in Sophia', 'IMPORT_PAGE_NOT_PURGEABLE', {}, { pageId: P2, reason: 'comment_not_imported' });
    const blocked = await call('import_purge_page', { confirm: true, page_id: P1 });
    assert.equal(blocked.isError, true);
    assert.match(blocked.text, /cannot be purged and nothing was deleted/);
    assert.match(blocked.text, new RegExp(`pageId: ${P2}; reason: comment_not_imported`));
    const description = (await client.listTools()).tools.find((t) => t.name === 'import_purge_page')?.description ?? '';
    assert.match(description, /WHOLE SUBTREE/);
    assert.match(description, /ONLY on pages that will be imported again/);
    assert.match(description, /parent must be imported again BEFORE its children/);
  });

  it('turns API failures into sentences, never leaking the token', async () => {
    api.failWith = new SophiaApiError(403, 'x', 'API_TOKEN_SCOPE_MISSING', {}, { required: ['pages:write'] });
    const denied = await call('create_page', { space_key: 'ENG', title: 'T' });
    assert.equal(denied.isError, true);
    assert.match(denied.text, /pages:write \(create and edit pages\)/);
    api.failWith = new SophiaApiError(403, 'forbidden', 'API_TOKEN_SCOPE_MISSING', {}, { required: 'import:write' });
    assert.match((await call('import_find_users')).text, /import:write/);
    assert.ok(!denied.text.includes(TOKEN));
  });
});

describe('Client', () => {
  it('keeps the code, details and issues the API sends, and sends the bearer token', async () => {
    const realFetch = globalThis.fetch;
    let seen: Headers | undefined;
    globalThis.fetch = async (_url, init) => {
      seen = new Headers(init?.headers);
      return new Response(
        JSON.stringify({
          statusCode: 403,
          code: 'API_TOKEN_SCOPE_MISSING',
          message: 'Missing scope',
          details: { required: ['import:write'] },
          issues: [{ path: ['title'], message: 'Required' }],
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      );
    };
    try {
      const api = new SophiaClient(
        { apiUrl: 'http://sophia.test/api', token: TOKEN, webUrl: 'http://sophia.test/sophia', maxFileBytes: 1, atlassian: null, coverHosts: [] },
        'test',
      );
      const error = await api.get('/import/users', { search: 'a b' }).catch((e: unknown) => e);
      assert.ok(error instanceof SophiaApiError);
      assert.equal(error.code, 'API_TOKEN_SCOPE_MISSING');
      assert.deepEqual(error.details.required, ['import:write']);
      assert.deepEqual(error.issues, ['title: Required']);
      assert.equal(seen?.get('authorization'), `Bearer ${TOKEN}`);
      assert.ok(!describeError(error).includes(TOKEN));
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
