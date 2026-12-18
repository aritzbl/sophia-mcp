import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer, IncomingMessage, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SophiaApiError } from './client.js';
import type { SophiaApi } from './client.js';
import { registerConfluenceTools } from './confluence-tools.js';
import { importId } from './ids.js';
import { Sophia } from './sophia.js';

const EMAIL = 'reader@example.test';
const API_TOKEN = 'atl-secret-token';
const BASIC = `Basic ${Buffer.from(`${EMAIL}:${API_TOKEN}`).toString('base64')}`;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';

const doc = (...content: unknown[]) => JSON.stringify({ type: 'doc', version: 1, content });
const p = (...content: unknown[]) => ({ type: 'paragraph', content });
const t = (text: string, marks?: unknown[]) => ({ type: 'text', text, ...(marks ? { marks } : {}) });
const wrap = (adf: string) => ({ body: { atlas_doc_format: { representation: 'atlas_doc_format', value: adf } } });

interface Call {
  method: string;
  path: string;
  body?: Record<string, any>;
  query?: Record<string, unknown>;
}

/** A stateful stand-in for the Sophia import API. */
class FakeSophia implements SophiaApi {
  calls: Call[] = [];
  puts: { url: string; size: number }[] = [];
  /** `${type}:${sourceId}` → entity id */
  map = new Map<string, string>();
  pages = new Map<string, { versions: Record<string, any>[]; body: Record<string, any> }>();
  files = new Map<string, Record<string, any>>();
  comments = new Map<string, string>();
  /** sourceIds of comments whose import fails. */
  failComments = new Set<string>();

  writes() {
    return this.calls.filter((c) => c.method !== 'GET');
  }

  async get(path: string, query?: Record<string, unknown>): Promise<never> {
    this.calls.push({ method: 'GET', path, query });
    const answer = (value: unknown) => value as never;
    if (path === '/import/map') {
      const type = String(query?.type);
      return answer(
        (query?.sourceIds as string[])
          .filter((id) => this.map.has(`${type}:${id}`))
          .map((id) => ({ sourceId: id, entityId: this.map.get(`${type}:${id}`) })),
      );
    }
    const page = /^\/pages\/([^/]+)$/.exec(path);
    if (page) return answer({ id: page[1], version: this.pages.get(page[1])?.versions.length ?? 0 });
    if (/^\/import\/pages\/[^/]+\/check$/.test(path)) return answer({ missingAttachments: [] });
    throw new Error(`Unexpected GET ${path}`);
  }

  async post(path: string, body: Record<string, any>): Promise<never> {
    this.calls.push({ method: 'POST', path, body });
    const answer = (value: unknown) => value as never;
    if (path === '/import/spaces/ENGX/pages') {
      const existing = this.map.get(`confluence_page:${body.sourceId}`);
      if (existing) return answer({ page: { id: existing, version: this.pages.get(existing)?.versions.length }, created: false });
      this.pages.set(body.id, { versions: [...body.versions], body });
      this.map.set(`confluence_page:${body.sourceId}`, body.id);
      return answer({ page: { id: body.id, version: body.versions.length }, created: true });
    }
    let match = /^\/import\/pages\/([^/]+)\/versions$/.exec(path);
    if (match) {
      const page = this.pages.get(match[1]);
      page?.versions.push(...body.versions);
      return answer({ page: { id: match[1], version: page?.versions.length } });
    }
    match = /^\/import\/pages\/([^/]+)\/attachments$/.exec(path);
    if (match) {
      const attachment = { id: body.id, pageId: match[1], fileName: body.fileName, contentType: body.contentType, sizeBytes: body.sizeBytes, status: 'ready' };
      if (this.files.has(body.sourceId)) return answer({ attachment, upload: null, created: false });
      return answer({ attachment, upload: { url: 'https://storage.test/put', method: 'PUT', headers: {} }, created: true });
    }
    match = /^\/import\/attachments\/([^/]+)\/complete$/.exec(path);
    if (match) {
      this.files.set(body.sourceId, body);
      return answer({ attachment: { id: body.id, pageId: body.pageId, fileName: body.fileName, contentType: body.contentType, sizeBytes: body.sizeBytes, status: 'ready' }, created: true });
    }
    match = /^\/import\/pages\/([^/]+)\/comments$/.exec(path);
    if (match) {
      if (this.failComments.has(body.sourceId)) throw new Error('boom');
      const known = this.comments.get(body.sourceId);
      const id = known ?? `sophia-comment-${body.sourceId}`;
      this.comments.set(body.sourceId, id);
      return answer({ comment: { id }, created: known === undefined });
    }
    throw new Error(`Unexpected POST ${path}`);
  }

  /** page id → what the archive route stored. */
  archived = new Map<string, { at: string; byUserId: string }>();
  /** When set, the archive route fails with this error. */
  archiveFails: Error | null = null;

  async put(path: string, body: Record<string, any>): Promise<never> {
    this.calls.push({ method: 'PUT', path, body });
    const match = /^\/import\/pages\/([^/]+)\/archive$/.exec(path);
    if (match) {
      if (this.archiveFails) throw this.archiveFails;
      const known = this.archived.get(match[1]);
      if (known) return { archived: known, changed: false } as never;
      const saved = { at: body.archivedAt, byUserId: body.archivedByUserId };
      this.archived.set(match[1], saved);
      return { archived: saved, changed: true } as never;
    }
    throw new Error(`Unexpected PUT ${path}`);
  }

  async putFile(url: string, body: Uint8Array): Promise<void> {
    this.puts.push({ url, size: body.length });
  }
}

describe('Confluence tools end to end (fake Confluence + fake Sophia)', () => {
  let confluence: Server;
  let confluenceSeen: { method: string; url: string; authorization?: string }[] = [];
  let port = 0;
  let sophiaApi: FakeSophia;
  let client: Client;
  let folder = '';
  let mappingPath = '';
  let partialMappingPath = '';
  let bothMappingPath = '';
  /** Versions of page 100 as Confluence has them (one more is added in a test). */
  const versions = [
    { number: 1, authorId: 'acc1', createdAt: '2020-01-01T10:00:00.000Z', adf: doc(p(t('Hello'))), title: 'Runbook' },
    {
      number: 2, authorId: 'acc2', createdAt: '2020-02-01T10:00:00.000Z', title: 'Runbook 2',
      adf: doc(p(t('See '), { type: 'mention', attrs: { id: 'acc2', text: '@Bo' } }), { type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'file-1', type: 'file', collection: 'contentId-100' } }] }),
    },
    {
      number: 3, authorId: 'acc1', createdAt: '2020-03-01T10:00:00.000Z', title: 'Runbook 3',
      adf: doc(p(t('self', [{ type: 'link', attrs: { href: 'https://x.atlassian.net/wiki/spaces/ENG/pages/100/Runbook' } }])), { type: 'extension', attrs: { extensionKey: 'recently-updated' } }),
    },
  ];

  /** Small extra pages: 3xx are top-level, 4xx hang under folder 900. */
  const extraVersions: Record<string, { number: number; title: string; createdAt: string }[]> = {
    '300': [{ number: 1, title: 'Overview', createdAt: '2021-01-01T10:00:00.000Z' }, { number: 2, title: 'Home', createdAt: '2021-02-01T10:00:00.000Z' }],
    '301': [{ number: 1, title: 'Top level', createdAt: '2021-01-01T10:00:00.000Z' }],
    '302': [{ number: 1, title: 'Another top level', createdAt: '2021-01-01T10:00:00.000Z' }],
    '500': [{ number: 1, title: 'Board child', createdAt: '2021-01-01T10:00:00.000Z' }],
    // 501 hangs under page 888, a draft nobody published: Confluence answers 404 for it.
    '501': [{ number: 1, title: 'Draft child', createdAt: '2021-01-01T10:00:00.000Z' }],
    '400': [{ number: 1, title: 'Child', createdAt: '2021-01-01T10:00:00.000Z' }],
    // 600 is archived in Confluence: its last version (by acc2) is the one that archived it.
    '600': [{ number: 1, title: 'Old design', createdAt: '2021-01-01T10:00:00.000Z' }, { number: 2, title: 'Old design', createdAt: '2021-06-01T09:30:00.000Z' }],
    '601': [{ number: 1, title: 'Current sibling', createdAt: '2021-01-01T10:00:00.000Z' }],
  };

  const answer = (status: number, body?: unknown, headers: Record<string, string> = {}) => ({ status, body, headers });
  const list = (results: unknown[]) => answer(200, { results, _links: { base: 'https://x.atlassian.net/wiki' } });

  function route(req: IncomingMessage) {
    const url = new URL(req.url ?? '/', 'http://x');
    const path = url.pathname;
    const version = url.searchParams.get('version');
    if (path === '/wiki/rest/api/content/100/child/attachment/att1/download') {
      return req.headers.authorization === BASIC ? { status: 200, body: PNG, headers: { 'Content-Type': 'image/png' }, raw: true } : answer(401);
    }
    if (path === '/wiki/api/v2/spaces') return list([{ id: '10', key: 'ENG', name: 'Engineering', homepageId: '100' }]);
    if (path === '/wiki/api/v2/spaces/10') return answer(200, { id: '10', key: 'ENG', name: 'Engineering', homepageId: '100' });
    if (path === '/wiki/api/v2/spaces/10/pages') {
      const status = url.searchParams.get('status');
      if (status !== 'current') return list(status === 'archived' ? [{ id: '5' }, { id: '6' }] : []);
      return list([
        { id: '100', title: 'Runbook', parentId: '900', parentType: 'folder', authorId: 'acc1', createdAt: '2020-01-01T10:00:00.000Z', version: { number: versions.length } },
        { id: '200', title: 'Huge', parentId: null, parentType: null, authorId: 'acc1', createdAt: '2020-01-01T10:00:00.000Z' },
      ]);
    }
    if (path === '/wiki/api/v2/folders/900') {
      // The real v2 folder route answers createdAt as epoch milliseconds, not as an ISO string.
      return answer(200, { id: '900', title: 'Docs', parentId: null, parentType: null, authorId: 'acc1', createdAt: Date.parse('2019-12-01T10:00:00.000Z'), version: { number: 1, authorId: 'acc1', createdAt: '2019-12-01T10:00:44.000Z' } });
    }
    if (path === '/wiki/api/v2/pages/100') {
      const found = version ? versions.find((v) => v.number === Number(version)) : versions[versions.length - 1];
      if (!found) return answer(404);
      return answer(200, { id: '100', title: found.title, spaceId: '10', parentId: '900', parentType: 'folder', authorId: 'acc1', createdAt: '2020-01-01T10:00:00.000Z', version: { number: found.number }, _links: { base: 'https://x.atlassian.net/wiki' }, ...wrap(found.adf) });
    }
    if (path === '/wiki/api/v2/pages/100/versions') {
      return list(versions.map((v) => ({ number: v.number, authorId: v.authorId, createdAt: v.createdAt })));
    }
    if (path === '/wiki/api/v2/pages/100/attachments') {
      return list([{ id: 'att1', title: 'diagram.png', mediaType: 'image/png', fileSize: PNG.length, fileId: 'file-1', downloadLink: '/download/attachments/100/diagram.png?version=1&api=v2', createdAt: '2020-01-15T10:00:00.000Z', version: { authorId: 'acc2', createdAt: '2020-01-15T10:00:00.000Z' } }]);
    }
    if (path === '/wiki/api/v2/pages/100/footer-comments') {
      return list([{ id: 'c1', version: { authorId: 'acc2', createdAt: '2020-02-02T10:00:00.000Z' }, ...wrap(doc(p(t('Looks good')))) }]);
    }
    if (path === '/wiki/api/v2/footer-comments/c1/children') {
      return list([{ id: 'c2', version: { authorId: 'acc1', createdAt: '2020-02-03T10:00:00.000Z' }, ...wrap(doc(p(t('Thanks')))) }]);
    }
    if (path === '/wiki/api/v2/pages/100/inline-comments') {
      return list([{ id: 'i1', resolutionStatus: 'resolved', properties: { inlineOriginalSelection: 'restart the *server*' }, version: { authorId: 'acc1', createdAt: '2020-02-04T10:00:00.000Z' }, ...wrap(doc(p(t('Done')))) }]);
    }
    if (path === '/wiki/api/v2/pages/500/footer-comments') return list([{ id: 'cbad', version: { authorId: 'acc1', createdAt: '2021-02-02T10:00:00.000Z' }, ...wrap(doc(p(t('Parent')))) }]);
    if (path === '/wiki/api/v2/footer-comments/cbad/children') return list([{ id: 'creply', version: { authorId: 'acc1', createdAt: '2021-02-03T10:00:00.000Z' }, ...wrap(doc(p(t('Reply')))) }]);
    if (/^\/wiki\/api\/v2\/(footer|inline)-comments\/[^/]+\/children$/.test(path)) return list([]);
    if (path === '/wiki/api/v2/pages/200') {
      return answer(200, { id: '200', title: 'Huge', spaceId: '10', parentId: null, parentType: null, authorId: 'acc1', createdAt: '2020-01-01T10:00:00.000Z', version: { number: 1 }, ...wrap(doc(p(t('x'.repeat(250_000))))) });
    }
    if (path === '/wiki/api/v2/pages/600/footer-comments') return list([{ id: 'c600', version: { authorId: 'acc1', createdAt: '2021-02-02T10:00:00.000Z' }, ...wrap(doc(p(t('Why archived?')))) }]);
    const extra = /^\/wiki\/api\/v2\/pages\/(3\d\d|4\d\d|5\d\d|6\d\d)(\/versions|\/attachments|\/footer-comments|\/inline-comments)?$/.exec(path);
    if (extra) {
      const id = extra[1];
      const parent = id === '500' ? { parentId: '777', parentType: 'whiteboard' } : id === '501' ? { parentId: '888', parentType: 'page' } : id.startsWith('4') ? { parentId: '900', parentType: 'folder' } : { parentId: null, parentType: null };
      const own = extraVersions[id].filter((v) => !version || v.number === Number(version));
      const last = own[own.length - 1];
      if (extra[2] === '/versions') return list(extraVersions[id].map((v) => ({ number: v.number, authorId: id === '600' && v.number === 2 ? 'acc2' : 'acc1', createdAt: v.createdAt })));
      if (extra[2]) return list([]);
      return answer(200, { id, title: last.title, spaceId: '10', status: id === '600' ? 'archived' : 'current', ...parent, authorId: id === '600' && !version ? 'acc2' : 'acc1', createdAt: '2021-01-01T10:00:00.000Z', version: { number: last.number }, ...wrap(id === '500' ? doc(p({ type: 'mention', attrs: { id: 'acc2' } }, t(' hi'))) : doc(p(t(last.title)))) });
    }
    if (path === '/wiki/api/v2/pages/200/versions') return list([{ number: 1, authorId: 'acc1', createdAt: '2020-01-01T10:00:00.000Z' }]);
    if (/^\/wiki\/api\/v2\/pages\/200\/(attachments|footer-comments|inline-comments)$/.test(path)) return list([]);
    if (path === '/wiki/rest/api/user') {
      const id = url.searchParams.get('accountId');
      return answer(200, { displayName: id === 'acc1' ? 'Ana Perez' : 'Bo Li', ...(id === 'acc1' ? { email: 'ana@example.test' } : {}) });
    }
    return answer(404);
  }

  async function call(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as { text: string }[];
    return { text: content.map((c) => c.text).join('\n'), isError: result.isError === true };
  }

  const importArgs = (extra: Record<string, unknown> = {}) => ({ content_id: '100', content_type: 'page', space_key: 'ENGX', mapping_path: mappingPath, ...extra });

  before(async () => {
    confluence = createServer((req, res) => {
      confluenceSeen.push({ method: req.method ?? '', url: req.url ?? '', authorization: req.headers.authorization });
      const result = route(req) as { status: number; body?: unknown; headers?: Record<string, string>; raw?: boolean };
      res.writeHead(result.status, { 'Content-Type': 'application/json', ...result.headers });
      res.end(result.raw ? (result.body as Buffer) : result.body === undefined ? undefined : JSON.stringify(result.body));
    });
    await new Promise<void>((done) => confluence.listen(0, '127.0.0.1', done));
    port = (confluence.address() as AddressInfo).port;

    folder = await mkdtemp(join(tmpdir(), 'sophia-mcp-confluence-'));
    mappingPath = join(folder, 'mapping.json');
    partialMappingPath = join(folder, 'partial.json');
    await writeFile(mappingPath, JSON.stringify({ people: { acc1: U1, acc2: U2 }, spaces: { ENG: 'ENGX' }, jiraKeys: { MC: 'KOIN' } }));
    bothMappingPath = join(folder, 'both.json');
    await writeFile(bothMappingPath, JSON.stringify({ people: { acc1: U1, acc2: U2 }, spaces: { ENG: 'ENGX' } }));
    await writeFile(partialMappingPath, JSON.stringify({ people: { acc1: U1 }, spaces: { ENG: 'ENGX' } }));

    sophiaApi = new FakeSophia();
    const server = new McpServer({ name: 'sophia', version: 'test' });
    registerConfluenceTools(server, new Sophia(sophiaApi, 'https://w.test/sophia'), {
      maxFileBytes: 1024 * 1024,
      atlassian: { origin: `http://127.0.0.1:${port}`, email: EMAIL, apiToken: API_TOKEN, basePath: '', timeoutMs: 5000, maxRetries: 1, concurrency: 2 },
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  });

  after(async () => {
    await client.close();
    confluence.close();
  });

  beforeEach(() => {
    sophiaApi.calls = [];
    sophiaApi.puts = [];
    sophiaApi.archiveFails = null;
    confluenceSeen = [];
  });

  it('registers the five tools', async () => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), ['confluence_feature_scan', 'confluence_inventory', 'confluence_preview', 'import_confluence_page', 'import_reconvert_page']);
    for (const tool of tools) assert.ok((tool.description ?? '').length > 80);
  });

  it('refuses a page whose parent folder is not imported yet, writing nothing', async () => {
    const result = await call('import_confluence_page', importArgs());
    assert.equal(result.isError, true);
    assert.match(result.text, /parent of "Runbook 3".*folder 900.*not imported yet.*content_type "folder"/);
    assert.equal(sophiaApi.writes().length, 0);
  });

  it('inventory writes the JSON file and answers a short summary', async () => {
    const out = join(folder, 'deep', 'dir', 'inventory.json');
    const result = await call('confluence_inventory', { space_key: 'ENG', out_path: out });
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /Space ENG \(Engineering\), homepage 100: 2 pages, 1 folders · archived 2, trashed 0/);
    assert.match(result.text, /5 versions/);
    assert.match(result.text, /1 files/);
    assert.match(result.text, /3 comments \(2 footer, 1 inline\)/);
    assert.match(result.text, /2 people \(1 with a visible email\)/);
    assert.ok(result.text.length < 600);
    const file = JSON.parse(await readFile(out, 'utf8'));
    const ids = file.items.map((i: { id: string }) => i.id);
    assert.deepEqual([...ids].sort(), ['100', '200', '900']);
    assert.ok(ids.indexOf('900') < ids.indexOf('100'), 'parents before children');
    const runbook = file.items[ids.indexOf('100')];
    assert.equal(runbook.parentType, 'folder');
    assert.equal(runbook.versionCount, versions.length);
    assert.equal(runbook.attachmentBytes, PNG.length);
    assert.deepEqual(file.people.map((x: { accountId: string }) => x.accountId).sort(), ['acc1', 'acc2']);
    const ana = file.people.find((x: { accountId: string }) => x.accountId === 'acc1');
    assert.deepEqual([ana.displayName, ana.email], ['Ana Perez', 'ana@example.test']);
    assert.ok(confluenceSeen.every((s) => s.method === 'GET'));
    assert.equal(sophiaApi.calls.length, 0, 'the inventory does not touch Sophia');
  });

  it('preview shows the converted markdown and warnings', async () => {
    const result = await call('confluence_preview', { page_id: '100', version: 3, mapping_path: mappingPath });
    assert.match(result.text, /"Runbook 3" · page 100 · version 3/);
    assert.match(result.text, new RegExp(`\\[self\\]\\(/sophia/spaces/ENGX/pages/${importId('confluence_page', '100')}\\)`));
    assert.match(result.text, /Warnings: none/);
    assert.match(result.text, /<recent-pages data-limit="15">\n<\/recent-pages>/);
    const two = await call('confluence_preview', { page_id: '100', version: 2, mapping_path: mappingPath });
    assert.match(two.text, new RegExp(`@\\[Bo\\]\\(user:${U2}\\)`));
    assert.match(two.text, new RegExp(`!\\[diagram\\.png\\]\\(attachment:${importId('confluence_attachment', 'att1')}\\)`));
  });

  it('imports a folder as an empty page', async () => {
    const result = await call('import_confluence_page', importArgs({ content_id: '900', content_type: 'folder' }));
    assert.equal(result.isError, false, result.text);
    const [write] = sophiaApi.writes();
    assert.equal(write.path, '/import/spaces/ENGX/pages');
    assert.deepEqual(write.body?.versions, [{ title: 'Docs', body: '', authorUserId: U1, authoredAt: '2019-12-01T10:00:00.000Z' }]);
    assert.equal(write.body?.id, importId('confluence_page', '900'));
    assert.equal(write.body?.createdAt, '2019-12-01T10:00:00.000Z');
  });

  it('refuses when a person is not mapped and writes nothing', async () => {
    const result = await call('import_confluence_page', importArgs({ mapping_path: partialMappingPath }));
    assert.equal(result.isError, true);
    assert.match(result.text, /NOTHING was written/);
    assert.match(result.text, /- acc2 \(/);
    assert.ok(!/- acc1/.test(result.text));
    assert.equal(sophiaApi.writes().length, 0);
  });

  it('imports a page with versions, files and comments', async () => {
    const result = await call('import_confluence_page', importArgs());
    assert.equal(result.isError, false, result.text);
    const pageId = importId('confluence_page', '100');
    const created = sophiaApi.writes()[0];
    assert.equal(created.path, '/import/spaces/ENGX/pages');
    assert.equal(created.body?.parentPageId, importId('confluence_page', '900'));
    assert.equal(created.body?.createdByUserId, U1);
    assert.equal(created.body?.createdAt, '2020-01-01T10:00:00.000Z');
    const sent = created.body?.versions as { title: string; body: string; authorUserId: string; authoredAt: string }[];
    assert.deepEqual(sent.map((v) => [v.title, v.authorUserId, v.authoredAt]), [
      ['Runbook', U1, '2020-01-01T10:00:00.000Z'],
      ['Runbook 2', U2, '2020-02-01T10:00:00.000Z'],
      ['Runbook 3', U1, '2020-03-01T10:00:00.000Z'],
    ]);
    assert.equal(sent[0].body, 'Hello');
    assert.equal(sent[1].body, `See @[Bo](user:${U2})\n\n![diagram.png](attachment:${importId('confluence_attachment', 'att1')})`);
    // the homepage of ENG (100) carries the recent-pages block, with no warning
    assert.equal(sent[2].body, `[self](/sophia/spaces/ENGX/pages/${pageId})\n\n<recent-pages data-limit="15">\n</recent-pages>`);

    // the file: downloaded with the Confluence credentials, uploaded by its uploader on its date
    const download = confluenceSeen.find((s) => s.url === '/wiki/rest/api/content/100/child/attachment/att1/download');
    assert.equal(download?.authorization, BASIC);
    const reserve = sophiaApi.writes().find((c) => c.path === `/import/pages/${pageId}/attachments`);
    assert.deepEqual(reserve?.body, {
      id: importId('confluence_attachment', 'att1'), sourceId: 'att1', fileName: 'diagram.png', contentType: 'image/png',
      sizeBytes: PNG.length, uploadedByUserId: U2, createdAt: '2020-01-15T10:00:00.000Z',
    });
    assert.deepEqual(sophiaApi.puts, [{ url: 'https://storage.test/put', size: PNG.length }]);

    // comments: footer + reply (as a reply to the Sophia id of the first) + resolved inline with its quote
    const comments = sophiaApi.writes().filter((c) => c.path === `/import/pages/${pageId}/comments`).map((c) => c.body);
    assert.deepEqual(comments.map((c) => [c?.sourceId, c?.authorUserId, c?.parentCommentId, c?.body]), [
      ['c1', U2, undefined, 'Looks good'],
      ['c2', U1, 'sophia-comment-c1', 'Thanks'],
      ['i1', U1, undefined, '> restart the \\*server\\*\n\nDone'],
    ]);

    assert.match(result.text, /^Imported page "Runbook 3" \(Confluence 100\) → /);
    assert.match(result.text, /versions: 3 imported, 0 already there/);
    assert.match(result.text, /files: 1 imported, 0 already there/);
    assert.match(result.text, /comments: 3 imported, 0 already there/);
    assert.ok(!/macro recently-updated/.test(result.text), 'no warning for the list on the homepage');
    assert.ok(confluenceSeen.every((s) => s.method === 'GET'), 'Confluence only ever got GET');
  });

  it('running it again changes nothing; a new Confluence version is the only thing appended', async () => {
    const pageId = importId('confluence_page', '100');
    const again = await call('import_confluence_page', importArgs());
    assert.equal(again.isError, false, again.text);
    assert.match(again.text, /versions: 0 imported, 3 already there/);
    assert.match(again.text, /files: 0 imported, 1 already there/);
    assert.match(again.text, /comments: 0 imported, 3 already there/);
    assert.equal(sophiaApi.writes().filter((c) => c.path.endsWith('/versions') || c.path === '/import/spaces/ENGX/pages').length, 0);
    assert.equal(sophiaApi.puts.length, 0, 'no second upload');

    versions.push({ number: 4, authorId: 'acc2', createdAt: '2020-04-01T10:00:00.000Z', title: 'Runbook 4', adf: doc(p(t('Fourth'))) });
    sophiaApi.calls = [];
    const next = await call('import_confluence_page', importArgs());
    assert.equal(next.isError, false, next.text);
    assert.match(next.text, /versions: 1 imported, 3 already there/);
    const appended = sophiaApi.writes().filter((c) => c.path === `/import/pages/${pageId}/versions`);
    assert.equal(appended.length, 1);
    assert.deepEqual(appended[0].body?.versions, [{ title: 'Runbook 4', body: 'Fourth', authorUserId: U2, authoredAt: '2020-04-01T10:00:00.000Z' }]);
    assert.equal(sophiaApi.writes().filter((c) => c.path === '/import/spaces/ENGX/pages').length, 0);
  });

  describe('archived pages', () => {
    const pageId = importId('confluence_page', '600');

    it('a current page never calls the archive route', async () => {
      const result = await call('import_confluence_page', importArgs({ content_id: '601' }));
      assert.equal(result.isError, false, result.text);
      assert.equal(sophiaApi.calls.filter((c) => c.path.endsWith('/archive')).length, 0);
      assert.ok(!/archived:/.test(result.text));
    });

    it('an archived page is archived LAST, by the author and on the date of its last version', async () => {
      const result = await call('import_confluence_page', importArgs({ content_id: '600' }));
      assert.equal(result.isError, false, result.text);
      const writes = sophiaApi.writes();
      const archive = writes.filter((c) => c.path === `/import/pages/${pageId}/archive`);
      assert.equal(archive.length, 1);
      assert.equal(archive[0].method, 'PUT');
      assert.deepEqual(archive[0].body, { archivedByUserId: U2, archivedAt: '2021-06-01T09:30:00.000Z' });
      assert.equal(writes[writes.length - 1], archive[0], 'the archive call is the last write');
      assert.ok(writes.some((c) => c.path === `/import/pages/${pageId}/comments`), 'the comment went in before');
      assert.ok(writes.findIndex((c) => c.path === `/import/pages/${pageId}/comments`) < writes.indexOf(archive[0]));
      assert.match(result.text, /archived: set \(Confluence, 2021-06-01, Bo Li\)/);
      assert.equal(sophiaApi.archived.get(pageId)?.byUserId, U2);
    });

    it('importing it again answers changed: false as "archived: already"', async () => {
      const again = await call('import_confluence_page', importArgs({ content_id: '600' }));
      assert.equal(again.isError, false, again.text);
      assert.equal(sophiaApi.calls.filter((c) => c.path === `/import/pages/${pageId}/archive`).length, 1, 'it is called again, idempotently');
      assert.match(again.text, /archived: already/);
      assert.match(again.text, /versions: 0 imported, 2 already there/);
    });

    it('a person who is not mapped stops it before writing, the archiver included', async () => {
      sophiaApi.archived.clear();
      const result = await call('import_confluence_page', importArgs({ content_id: '600', mapping_path: partialMappingPath }));
      assert.equal(result.isError, true);
      assert.match(result.text, /NOTHING was written/);
      assert.match(result.text, /- acc2 \(.*author of version 2/);
      assert.equal(sophiaApi.writes().length, 0);
    });

    it('a refusal of the archive route is a failure to retry, and what was written is reported', async () => {
      sophiaApi.archived.clear();
      sophiaApi.archiveFails = new SophiaApiError(400, 'bad date', 'IMPORT_VERSIONS_INVALID', {}, { reason: 'archived_before_created' });
      const result = await call('import_confluence_page', importArgs({ content_id: '600' }));
      assert.equal(result.isError, true);
      assert.match(result.text, /archived: failed/);
      assert.match(result.text, /FAILED \(1\)/);
      sophiaApi.archiveFails = null;
      const retry = await call('import_confluence_page', importArgs({ content_id: '600' }));
      assert.equal(retry.isError, false, retry.text);
      assert.match(retry.text, /archived: set/);
    });
  });

  it('stops before writing when a version is over the page size limit', async () => {
    const result = await call('import_confluence_page', importArgs({ content_id: '200' }));
    assert.equal(result.isError, true);
    assert.match(result.text, /Version 1 of "Huge" converts to 250 kB, over Sophia's 200 kB page limit/);
    assert.equal(sophiaApi.writes().length, 0);
  });


  it('title replaces the title of every version, and of the ones appended on a re-run', async () => {
    const result = await call('import_confluence_page', importArgs({ content_id: '300', title: '  Engineering  ' }));
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /^Imported page "Engineering" \(Confluence 300\)/);
    const [created] = sophiaApi.writes();
    assert.equal(created.body?.parentPageId, undefined, 'no root_parent_id: stays at the root');
    assert.deepEqual((created.body?.versions as { title: string }[]).map((v) => v.title), ['Engineering', 'Engineering']);

    extraVersions['300'].push({ number: 3, title: 'Home 3', createdAt: '2021-03-01T10:00:00.000Z' });
    sophiaApi.calls = [];
    const again = await call('import_confluence_page', importArgs({ content_id: '300', title: 'Engineering' }));
    assert.equal(again.isError, false, again.text);
    const appended = sophiaApi.writes().filter((c) => c.path.endsWith('/versions'));
    assert.deepEqual((appended[0].body?.versions as { title: string }[]).map((v) => v.title), ['Engineering']);
  });

  it('title also names a folder', async () => {
    sophiaApi.map.delete('confluence_page:900');
    const result = await call('import_confluence_page', importArgs({ content_id: '900', content_type: 'folder', title: 'Docs space' }));
    assert.equal(result.isError, false, result.text);
    assert.equal((sophiaApi.writes()[0].body?.versions as { title: string }[])[0].title, 'Docs space');
  });

  it('root_parent_id as a Sophia uuid is the parent of a top-level page', async () => {
    const uuid = importId('confluence_page', '300');
    const result = await call('import_confluence_page', importArgs({ content_id: '301', root_parent_id: uuid }));
    assert.equal(result.isError, false, result.text);
    assert.equal(sophiaApi.writes()[0].body?.parentPageId, uuid);
    assert.equal((sophiaApi.writes()[0].body?.versions as { title: string }[])[0].title, 'Top level', 'title kept without the title input');
  });

  it('root_parent_id as the Confluence id of an imported page is resolved', async () => {
    const result = await call('import_confluence_page', importArgs({ content_id: '302', root_parent_id: '300' }));
    assert.equal(result.isError, false, result.text);
    assert.equal(sophiaApi.writes()[0].body?.parentPageId, importId('confluence_page', '300'));
  });

  it('a parent that is not published goes like a top-level page: under root_parent_id, with a warning', async () => {
    const uuid = importId('confluence_page', '300');
    const result = await call('import_confluence_page', importArgs({ content_id: '501', root_parent_id: uuid }));
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /parent not published: page 888 \(a draft or deleted page: Confluence answers 404\).*under root_parent_id/);
    assert.equal(sophiaApi.writes()[0].body?.parentPageId, uuid);
  });

  it('a parent that is not published, without root_parent_id, leaves the page at the root of the space', async () => {
    sophiaApi.map.delete('confluence_page:501');
    sophiaApi.calls = [];
    const result = await call('import_confluence_page', importArgs({ content_id: '501' }));
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /parent not published: page 888 .*to the root of the space/);
    assert.equal(sophiaApi.writes()[0].body?.parentPageId, undefined);
  });

  it('root_parent_id is ignored when the page has a Confluence parent', async () => {
    const result = await call('import_confluence_page', importArgs({ content_id: '400', root_parent_id: importId('confluence_page', '300') }));
    assert.equal(result.isError, false, result.text);
    assert.equal(sophiaApi.writes()[0].body?.parentPageId, importId('confluence_page', '900'));
  });

  it('root_parent_id that is a Confluence id not imported yet is refused and nothing is written', async () => {
    sophiaApi.map.delete('confluence_page:302');
    sophiaApi.calls = [];
    const result = await call('import_confluence_page', importArgs({ content_id: '302', root_parent_id: '999' }));
    assert.equal(result.isError, true);
    assert.match(result.text, /root_parent_id 999.*not imported yet.*Nothing was written/);
    assert.equal(sophiaApi.writes().length, 0);
  });

  it('rejects a root_parent_id that is neither a uuid nor digits, and an empty title', async () => {
    for (const bad of [{ root_parent_id: 'abc' }, { title: '   ' }]) {
      const result = await call('import_confluence_page', importArgs(bad));
      assert.equal(result.isError, true);
    }
  });

  it('inventory writes the homepageId and the space name', async () => {
    const out = join(folder, 'home', 'inventory.json');
    const result = await call('confluence_inventory', { space_key: 'ENG', out_path: out, scan_mentions: false });
    assert.equal(result.isError, false, result.text);
    const file = JSON.parse(await readFile(out, 'utf8'));
    assert.equal(file.space.homepageId, '100');
    assert.equal(file.space.name, 'Engineering');
  });

  it('mentions without text get the Confluence name; a failed parent comment skips its reply and the result is an error', async () => {
    sophiaApi.failComments.add('cbad');
    const result = await call('import_confluence_page', importArgs({ content_id: '500', mapping_path: bothMappingPath }));
    sophiaApi.failComments.clear();
    assert.equal(result.isError, true, 'failures must not look like success');
    assert.match(result.text.split('\n')[0], /^FAILED/);
    assert.match(result.text, /versions: 1 imported/, 'what was written is still reported');
    assert.match(result.text, /comment cbad: .*boom/);
    assert.match(result.text, /comment creply: skipped because its parent comment cbad was not imported/);
    assert.match(result.text, /parent not page or folder: whiteboard 777.*root of the space/);
    const created = sophiaApi.writes().find((c) => c.path === '/import/spaces/ENGX/pages');
    assert.equal(created?.body?.parentPageId, undefined);
    assert.equal((created?.body?.versions as { body: string }[])[0].body, `@[Bo Li](user:${U2}) hi`);
    assert.equal(sophiaApi.writes().filter((c) => c.path.endsWith('/comments') && c.body?.sourceId === 'creply').length, 0, 'the reply was not posted as a top-level comment');

    sophiaApi.calls = [];
    const again = await call('import_confluence_page', importArgs({ content_id: '500', mapping_path: bothMappingPath }));
    assert.equal(again.isError, false, again.text);
    assert.match(again.text, /comments: 2 imported/);
  });

  it('inventory needs a .json path and does not overwrite unless asked', async () => {
    const bad = await call('confluence_inventory', { space_key: 'ENG', out_path: join(folder, 'inv.txt') });
    assert.equal(bad.isError, true);
    const out = join(folder, 'once.json');
    assert.equal((await call('confluence_inventory', { space_key: 'ENG', out_path: out, scan_mentions: false })).isError, false);
    const second = await call('confluence_inventory', { space_key: 'ENG', out_path: out, scan_mentions: false });
    assert.equal(second.isError, true);
    assert.match(second.text, /already exists.*overwrite: true/);
    assert.equal((await call('confluence_inventory', { space_key: 'ENG', out_path: out, scan_mentions: false, overwrite: true })).isError, false);
  });

  it('fails fast and clearly without Atlassian settings, and on a bad mapping file', async () => {
    const server = new McpServer({ name: 'sophia', version: 'test' });
    registerConfluenceTools(server, new Sophia(sophiaApi, 'https://w.test/sophia'), { maxFileBytes: 1, atlassian: null });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const bare = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([server.connect(b), bare.connect(a)]);
    const result = await bare.callTool({ name: 'confluence_inventory', arguments: { space_key: 'ENG', out_path: join(folder, 'x.json') } });
    assert.equal(result.isError, true);
    assert.match((result.content as { text: string }[])[0].text, /Confluence is not configured: set ATLASSIAN_SITE_URL, ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN/);
    await bare.close();

    const broken = join(folder, 'broken.json');
    await writeFile(broken, JSON.stringify({ people: { acc1: 'not-a-uuid' } }));
    const invalid = await call('confluence_preview', { page_id: '100', mapping_path: broken });
    assert.equal(invalid.isError, true);
    assert.match(invalid.text, /mapping file is not valid: people\.acc1/);
    const missing = await call('confluence_preview', { page_id: '100', mapping_path: join(folder, 'none.json') });
    assert.match(missing.text, /Mapping file not found/);
  });
});
