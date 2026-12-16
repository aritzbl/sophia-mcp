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
import { coverPolicy, downloadCover, isPrivateAddress, parseCoverHosts } from './cover.js';
import type { SophiaApi } from './client.js';
import type { CfAttachment, CfSpaceDetail } from './confluence.js';
import { parseCover, registerConfluenceTools, spaceLogo } from './confluence-tools.js';
import { decodeEscapes, emojiFromHex, parseEmojiProperty, withTitleEmoji } from './emoji.js';
import type { ToolConfig } from './tools.js';
import { importId } from './ids.js';
import { Sophia } from './sophia.js';

const EMAIL = 'reader@example.test';
const U1 = '11111111-1111-4111-8111-111111111111';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5]);
const CARD_300 = { type: 'inlineCard', attrs: { url: 'https://x.atlassian.net/wiki/pages/viewpage.action?pageId=300' } };

const doc = (...content: unknown[]) => JSON.stringify({ type: 'doc', version: 1, content });
const p = (...content: unknown[]) => ({ type: 'paragraph', content });
const t = (text: string) => ({ type: 'text', text });
const wrap = (adf: string) => ({ body: { atlas_doc_format: { representation: 'atlas_doc_format', value: adf } } });

describe('emoji, cover and logo parsing', () => {
  it('hex code points, escapes and the property value', () => {
    assert.equal(emojiFromHex('1f4d8'), '📘');
    assert.equal(emojiFromHex('1f468-200d-1f4bb'), '👨‍💻');
    assert.equal(emojiFromHex('U+1F4D8'), '📘');
    assert.equal(emojiFromHex('abc'), undefined, 'ASCII-range values are not emoji');
    assert.equal(emojiFromHex('hello'), undefined);
    assert.equal(emojiFromHex('110000'), undefined);
    assert.equal(decodeEscapes('\\uD83D\\uDCD8'), '📘');
    assert.equal(decodeEscapes('plain'), undefined);
    assert.equal(parseEmojiProperty('1f4d8'), '📘');
    assert.equal(parseEmojiProperty('"1f4d8"'), '📘');
    assert.equal(parseEmojiProperty(JSON.stringify('1f468-200d-1f4bb')), '👨‍💻');
    assert.equal(parseEmojiProperty({ emoji: '1f4d8' }), '📘');
    assert.equal(parseEmojiProperty('📘'), '📘');
    assert.equal(parseEmojiProperty('\\uD83D\\uDCD8'), '📘');
    assert.equal(parseEmojiProperty(''), undefined);
    assert.equal(parseEmojiProperty('not an emoji at all'), undefined);
    assert.equal(parseEmojiProperty(42), undefined);
    assert.equal(withTitleEmoji('Runbook', '📘'), '📘 Runbook');
    assert.equal(withTitleEmoji('📘 Runbook', '📘'), '📘 Runbook');
    assert.equal(withTitleEmoji('Runbook', undefined), 'Runbook');
  });

  it('the cover property: JSON string, object, plain id, URL, header image, garbage', () => {
    assert.deepEqual(parseCover('{"id":"f2","position":30}').cover, { kind: 'file', id: 'f2', position: 30 });
    assert.deepEqual(parseCover({ id: 'f2', position: 70.4 }).cover, { kind: 'file', id: 'f2', position: 70 });
    assert.deepEqual(parseCover('"f2"').cover, { kind: 'file', id: 'f2', position: 50 });
    assert.deepEqual(parseCover('f2').cover, { kind: 'file', id: 'f2', position: 50 });
    assert.deepEqual(parseCover('{"id":"https://images.example.test/a.jpg?x=1","position":10}').cover, { kind: 'url', url: 'https://images.example.test/a.jpg?x=1', position: 10 });
    assert.deepEqual(parseCover('https://images.example.test/a.jpg').cover, { kind: 'url', url: 'https://images.example.test/a.jpg', position: 50 });
    assert.deepEqual(parseCover(undefined, { fileId: 'f9', position: 20 }).cover, { kind: 'file', id: 'f9', position: 20 });
    assert.deepEqual(parseCover(undefined), { warnings: [] });
    assert.deepEqual(parseCover(''), { warnings: [] });
    const outOfRange = parseCover('{"id":"f2","position":-250}');
    assert.deepEqual(outOfRange.cover, { kind: 'file', id: 'f2', position: 50 });
    assert.match(outOfRange.warnings[0], /^cover position out of range/);
    const garbage = parseCover('two words here');
    assert.equal(garbage.cover, undefined);
    assert.match(garbage.warnings[0], /^cover format unknown/);
    assert.match(parseCover(['x']).warnings[0], /^cover format unknown/);
  });

  it('the space logo: homepage attachment by title or id; defaults and personal spaces are skipped', () => {
    const attachments = [
      { id: 'att1', title: 'logo one.png' },
      { id: 'att2', title: 'other.png' },
    ] as CfAttachment[];
    const space = (extra: Partial<CfSpaceDetail>): CfSpaceDetail => ({ id: '10', key: 'ENG', type: 'global', homepageId: '100', ...extra });
    assert.equal(spaceLogo(space({ iconPath: '/wiki/download/attachments/100/logo%20one.png?version=1&api=v2' }), '100', attachments).attachment?.id, 'att1');
    assert.equal(spaceLogo(space({ iconPath: '/download/attachments/100/att2?version=1' }), '100', attachments).attachment?.id, 'att2');
    assert.equal(spaceLogo(space({ iconPath: '/images/logo/default-space-logo-256.png' }), '100', attachments).reason, 'default logo');
    assert.equal(spaceLogo(space({ iconPath: '/wiki/download/attachments/100/default-space-logo.png' }), '100', attachments).reason, 'default logo');
    assert.equal(spaceLogo(space({ key: '~abc', iconPath: '/download/attachments/100/logo%20one.png' }), '100', attachments).reason, 'personal space');
    assert.equal(spaceLogo(space({ iconPath: undefined }), '100', attachments).reason, 'no logo');
    // Anything else is a logo to download from the site.
    const elsewhere = spaceLogo(space({ iconPath: '/download/attachments/555/logo%20one.png?version=2' }), '100', attachments);
    assert.deepEqual(elsewhere.remote, { path: '/download/attachments/555/logo%20one.png?version=2', known: true, contentId: '555', fileName: 'logo one.png' });
    assert.equal(elsewhere.attachment, undefined);
    assert.equal(spaceLogo(space({ iconPath: '/download/attachments/100/missing.png' }), '100', attachments).remote?.contentId, '100');
    assert.deepEqual(spaceLogo(space({ iconPath: '/some/odd/path' }), '100', attachments).remote, { path: '/some/odd/path', known: false });
  });
});

interface Call {
  method: string;
  path: string;
  body?: Record<string, any>;
}

/** A small stand-in for the Sophia import API. */
class FakeSophia implements SophiaApi {
  calls: Call[] = [];
  puts = 0;
  map = new Map<string, string>();
  files = new Set<string>();
  /** Paths of PUT routes that answer an error. */
  failPut = new Map<string, number>();

  /** Back to a Sophia with nothing imported (the tools keep talking to this same object). */
  reset() {
    this.calls = [];
    this.puts = 0;
    this.map.clear();
    this.files.clear();
    this.failPut.clear();
  }

  writes() {
    return this.calls.filter((c) => c.method !== 'GET');
  }

  async get(path: string, query?: Record<string, unknown>): Promise<never> {
    this.calls.push({ method: 'GET', path });
    const answer = (value: unknown) => value as never;
    if (path === '/import/map') {
      const type = String(query?.type);
      return answer((query?.sourceIds as string[]).filter((id) => this.map.has(`${type}:${id}`)).map((id) => ({ sourceId: id, entityId: this.map.get(`${type}:${id}`) })));
    }
    if (/^\/pages\/[^/]+$/.test(path)) return answer({ id: path.split('/')[2], version: 2 });
    if (/^\/import\/pages\/[^/]+\/check$/.test(path)) return answer({ missingAttachments: [] });
    throw new Error(`Unexpected GET ${path}`);
  }

  async post(path: string, body: Record<string, any>): Promise<never> {
    this.calls.push({ method: 'POST', path, body });
    const answer = (value: unknown) => value as never;
    if (path === '/import/spaces/ENGX/pages') {
      this.map.set(`confluence_page:${body.sourceId}`, body.id);
      return answer({ page: { id: body.id, version: body.versions.length }, created: true });
    }
    let match = /^\/import\/pages\/([^/]+)\/attachments$/.exec(path);
    if (match) {
      const attachment = { id: body.id, pageId: match[1], fileName: body.fileName, contentType: body.contentType, sizeBytes: body.sizeBytes, status: 'ready' };
      if (this.files.has(body.sourceId)) return answer({ attachment, upload: null, created: false });
      return answer({ attachment, upload: { url: 'https://storage.test/put', method: 'PUT', headers: {} }, created: true });
    }
    match = /^\/import\/attachments\/([^/]+)\/complete$/.exec(path);
    if (match) {
      this.files.add(body.sourceId);
      return answer({ attachment: { id: body.id, pageId: body.pageId, fileName: body.fileName, contentType: body.contentType, sizeBytes: body.sizeBytes, status: 'ready' }, created: true });
    }
    throw new Error(`Unexpected POST ${path}`);
  }

  async put(path: string, body: Record<string, any>): Promise<never> {
    this.calls.push({ method: 'PUT', path, body });
    const status = this.failPut.get(path);
    if (status) throw new SophiaApiError(status, status === 400 ? 'not an image' : 'boom', status === 400 ? 'ATTACHMENT_NOT_IMAGE' : undefined);
    if (/^\/import\/pages\/[^/]+\/(cover|icon|labels)$/.test(path)) return {} as never;
    throw new Error(`Unexpected PUT ${path}`);
  }

  async putFile(): Promise<void> {
    this.puts++;
  }
}

describe('Confluence title emoji, cover, space logo and link titles (fake Confluence + fake Sophia)', () => {
  let confluence: Server;
  let seen: string[] = [];
  let port = 0;
  let sophia: FakeSophia;
  let client: Client;
  let mappingPath = '';

  /** Page properties by page id and key; everything else is a page without that property. */
  let properties: Record<string, Record<string, unknown>> = {};
  let labelRows: { id: string; name: string; prefix: string }[] = [];
  let space: Record<string, unknown> = {};
  let page100: { number: number; title: string; adf: string }[] = [];
  let resolved: Record<string, string[]> = {};

  const answer = (status: number, body?: unknown, extra: { raw?: boolean; type?: string; headers?: Record<string, string> } = {}) => ({ status, body, ...extra });
  const list = (results: unknown[]) => answer(200, { results, _links: { base: 'https://x.atlassian.net/wiki' } });

  function route(req: IncomingMessage) {
    const url = new URL(req.url ?? '/', 'http://x');
    const path = url.pathname;
    const version = url.searchParams.get('version');
    if (path === '/img/cover.jpg') return answer(200, JPG, { raw: true, type: 'image/jpeg' });
    if (path === '/img/not-an-image') return answer(200, Buffer.from('<html>hi</html>'), { raw: true, type: 'text/html' });
    if (path === '/img/fake.jpg') return answer(200, Buffer.from('<html>this is not a jpeg at all</html>'), { raw: true, type: 'image/jpeg' });
    if (path === '/img/big-header.jpg') return answer(200, Buffer.concat([JPG, Buffer.alloc(500)]), { raw: true, type: 'image/jpeg' });
    if (path === '/img/big-stream.jpg') return { status: 200, type: 'image/jpeg', chunks: [JPG, Buffer.alloc(300), Buffer.alloc(300)] };
    if (path === '/img/icon.svg') return answer(200, Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>'), { raw: true, type: 'image/svg+xml' });
    if (path === '/redirect/ok') return answer(302, undefined, { headers: { Location: `http://cover.test:${port}/img/cover.jpg` } });
    if (path === '/redirect/private') return answer(302, undefined, { headers: { Location: `http://internal.test:${port}/img/cover.jpg` } });
    if (path === '/redirect/other-host') return answer(302, undefined, { headers: { Location: `http://evil.test:${port}/img/cover.jpg` } });
    if (path === '/redirect/loop') return answer(302, undefined, { headers: { Location: `http://cover.test:${port}/redirect/loop` } });
    if (path === '/wiki/api/v2/pages/403') return answer(403);
    if (path.startsWith('/wiki/rest/api/content/') && path.endsWith('/download')) return answer(200, PNG, { raw: true, type: 'image/png' });
    if (path === '/wiki/download/attachments/555/SPACE') return answer(200, PNG, { raw: true, type: 'image/png' });
    if (path === '/wiki/download/attachments/555/page.html') return answer(200, Buffer.from('<html>login</html>'), { raw: true, type: 'text/html' });
    if (path === '/wiki/download/attachments/555/fake.png') return answer(200, Buffer.from('<html>not a png</html>'), { raw: true, type: 'image/png' });
    if (path === '/wiki/api/v2/pages/100/labels') return list(labelRows);
    if (path === '/wiki/api/v2/pages/200/labels') return answer(403);
    if (path === '/wiki/api/v2/spaces') return list([space]);
    if (path === '/wiki/api/v2/spaces/10/pages') return list([{ id: '100', title: 'Home', spaceId: '10', status: 'current' }, { id: '200', title: 'Plain page', spaceId: '10', status: 'current' }]);
    if (path === '/wiki/api/v2/spaces/10') return answer(200, space);
    const props = /^\/wiki\/api\/v2\/pages\/(\d+)\/properties$/.exec(path);
    if (props) {
      const key = url.searchParams.get('key') as string;
      const value = properties[props[1]]?.[key];
      return value === undefined ? list([]) : list([{ id: 'prop1', key, value, version: { number: 1 } }]);
    }
    const info = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
      id, title, spaceId: '10', parentId: null, parentType: null, authorId: 'acc1', createdAt: '2020-01-01T10:00:00.000Z',
      _links: { base: 'https://x.atlassian.net/wiki' }, ...extra,
    });
    if (path === '/wiki/api/v2/pages/100') {
      const found = page100.find((v) => v.number === Number(version)) ?? page100[page100.length - 1];
      return answer(200, info('100', found.title, { version: { number: found.number }, ...wrap(found.adf) }));
    }
    if (path === '/wiki/api/v2/pages/100/versions') return list(page100.map((v) => ({ number: v.number, authorId: 'acc1', createdAt: `2020-0${v.number}-01T10:00:00.000Z` })));
    if (path === '/wiki/api/v2/pages/100/attachments') {
      const file = (id: string, title: string, mediaType: string, fileId: string) => ({
        id, title, mediaType, fileSize: PNG.length, fileId, downloadLink: `/download/attachments/100/${title}`, version: { authorId: 'acc1', createdAt: '2020-01-02T10:00:00.000Z' },
      });
      return list([file('att1', 'logo one.png', 'image/png', 'f1'), file('att2', 'cover.png', 'image/png', 'f2'), file('att3', 'notes.txt', 'text/plain', 'f3')]);
    }
    if (path === '/wiki/api/v2/pages/300') return answer(200, info('300', 'Target page'));
    if (path === '/wiki/api/v2/pages/200') return answer(200, info('200', 'Plain page', { createdAt: '2020-05-01T10:00:00.000Z', version: { number: 1 }, ...wrap(doc(p(t('x')))) }));
    if (path === '/wiki/api/v2/pages/200/versions') return list([{ number: 1, authorId: 'acc1', createdAt: '2020-05-01T10:00:00.000Z' }]);
    if (/^\/wiki\/api\/v2\/pages\/(100|200)\/(footer-comments|inline-comments)$/.test(path)) return list([]);
    if (path === '/wiki/api/v2/pages/200/attachments') return list([]);
    return answer(404);
  }

  async function call(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as { text: string }[];
    return { text: content.map((c) => c.text).join('\n'), isError: result.isError === true };
  }

  const importPage = (id: string, extra: Record<string, unknown> = {}) =>
    call('import_confluence_page', { content_id: id, content_type: 'page', space_key: 'ENGX', mapping_path: mappingPath, ...extra });
  const putCalls = () => sophia.writes().filter((c) => c.method === 'PUT' && !c.path.endsWith('/labels'));
  const labelCalls = () => sophia.writes().filter((c) => c.path.endsWith('/labels'));
  const created = (id: string) => sophia.writes().find((c) => c.path === '/import/spaces/ENGX/pages' && c.body?.sourceId === id);
  const titles = (id: string) => (created(id)?.body?.versions as { title: string }[]).map((v) => v.title);

  before(async () => {
    confluence = createServer((req, res) => {
      seen.push(req.url ?? '');
      const result = route(req) as { status: number; body?: unknown; raw?: boolean; type?: string; headers?: Record<string, string>; chunks?: Buffer[] };
      res.writeHead(result.status, { 'Content-Type': result.type ?? 'application/json', ...result.headers });
      if (result.chunks) {
        for (const chunk of result.chunks) res.write(chunk);
        res.end();
        return;
      }
      res.end(result.raw ? (result.body as Buffer) : result.body === undefined ? undefined : JSON.stringify(result.body));
    });
    await new Promise<void>((done) => confluence.listen(0, '127.0.0.1', done));
    port = (confluence.address() as AddressInfo).port;
    const folder = await mkdtemp(join(tmpdir(), 'sophia-mcp-cover-'));
    mappingPath = join(folder, 'mapping.json');
    await writeFile(mappingPath, JSON.stringify({ people: { acc1: U1 }, spaces: { ENG: 'ENGX' } }));
  });

  beforeEach(async () => {
    seen = [];
    resolved = { 'internal.test': ['192.168.1.5'] };
    properties = {};
    labelRows = [{ id: '1', name: 'howto', prefix: 'global' }, { id: '2', name: 'mine', prefix: 'my' }];
    space = { id: '10', key: 'ENG', name: 'Engineering', type: 'global', homepageId: '100' };
    page100 = [
      { number: 1, title: 'Home', adf: doc(p(t('see '), CARD_300, { type: 'emoji', attrs: { id: '1f4d8', text: '\\uD83D\\uDCD8', shortName: ':closed_book:' } })) },
      { number: 2, title: 'Home', adf: doc(p(CARD_300)) },
    ];
    sophia = new FakeSophia();
    const server = new McpServer({ name: 'sophia', version: 'test' });
    registerConfluenceTools(server, new Sophia(sophia, 'https://w.test/sophia'), {
      maxFileBytes: 1024 * 1024,
      atlassian: { origin: `http://127.0.0.1:${port}`, email: EMAIL, apiToken: 'atl-secret-token', basePath: '', timeoutMs: 5000, maxRetries: 1, concurrency: 2 },
      coverHosts: ['cover.test', 'internal.test'],
      cover: {
        allowHttp: true,
        maxBytes: 400,
        // Public-looking addresses unless a test says otherwise; the connection itself goes to the local test server.
        resolve: async (host) => resolved[host] ?? ['203.0.113.9'],
        dial: () => '127.0.0.1',
      },
    } satisfies ToolConfig);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  });

  after(() => confluence.close());

  it('prefixes the title emoji to every version, also when title overrides it, and reports it', async () => {
    properties['100'] = { 'emoji-title-published': '"1f4d8"' };
    const result = await importPage('100', { title: 'Engineering' });
    assert.equal(result.isError, false, result.text);
    assert.deepEqual(titles('100'), ['📘 Engineering', '📘 Engineering']);
    assert.match(result.text, /^title emoji: 📘$/m);
    assert.ok(seen.some((u) => u.startsWith('/wiki/api/v2/pages/100/properties?key=emoji-title-published')));
  });

  it('keeps the Confluence titles with the emoji, joins code points and skips a title that already has it', async () => {
    properties['100'] = { 'emoji-title-published': '1f468-200d-1f4bb' };
    const first = await importPage('100');
    assert.equal(first.isError, false, first.text);
    assert.deepEqual(titles('100'), ['👨‍💻 Home', '👨‍💻 Home']);
    assert.match(first.text, /title emoji: 👨‍💻/);
    sophia.reset();
    properties['100'] = { 'emoji-title-published': '1f4d8' };
    await importPage('100', { title: '📘 Already' });
    assert.deepEqual(titles('100'), ['📘 Already', '📘 Already']);
  });

  it('an unreadable emoji property is a warning, not a failure; no property is "none"', async () => {
    properties['100'] = { 'emoji-title-published': 'not an emoji at all' };
    const result = await importPage('100');
    assert.equal(result.isError, false, result.text);
    assert.deepEqual(titles('100'), ['Home', 'Home']);
    assert.match(result.text, /title emoji: none/);
    assert.match(result.text, /title emoji unrecognized/);
  });

  it('preview shows the title emoji, the decoded emoji node and the page titles of link cards', async () => {
    properties['100'] = { 'emoji-title-published': '1f4d8' };
    const result = await call('confluence_preview', { page_id: '100', version: 1, mapping_path: mappingPath });
    assert.match(result.text, /^"📘 Home" · page 100 · version 1/);
    assert.match(result.text, /\[Target page\]\(\/sophia\/spaces\/ENGX\/pages\//);
    assert.match(result.text, /\)📘$/);
    assert.ok(!result.text.includes('uD83D'));
  });

  it('copies the page labels to Sophia, normalized, skipping personal ones, and a re-run sends the same set', async () => {
    labelRows = [
      { id: '1', name: 'How To', prefix: 'global' },
      { id: '2', name: 'mine', prefix: 'my' },
      { id: '3', name: 'Revisión_2024', prefix: 'team' },
      { id: '4', name: 'how-to', prefix: 'global' },
      { id: '5', name: '***', prefix: 'global' },
    ];
    const first = await importPage('100');
    assert.equal(first.isError, false, first.text);
    const pageId = importId('confluence_page', '100');
    assert.deepEqual(labelCalls().map((c) => [c.method, c.path, c.body]), [['PUT', `/import/pages/${pageId}/labels`, { labels: ['how-to', 'revision_2024'] }]]);
    assert.match(first.text, /^labels: set \(2\)$/m);
    assert.match(first.text, /labels personal skipped ×1/);
    assert.match(first.text, /label dropped ×1/);
    const again = await importPage('100');
    assert.equal(again.isError, false, again.text);
    assert.deepEqual(labelCalls().map((c) => c.body), [{ labels: ['how-to', 'revision_2024'] }, { labels: ['how-to', 'revision_2024'] }]);
  });

  it('a page without labels still sends the empty set, so labels removed in Confluence are cleared; an unreadable list is a warning', async () => {
    labelRows = [];
    const none = await importPage('100');
    assert.match(none.text, /^labels: none \(cleared\)$/m);
    assert.deepEqual(labelCalls().map((c) => c.body), [{ labels: [] }]);
    sophia.reset();
    labelRows = [{ id: '2', name: 'mine', prefix: 'my' }];
    await importPage('100');
    assert.deepEqual(labelCalls().map((c) => c.body), [{ labels: [] }], 'only personal labels: empty set');
    sophia.reset();
    const denied = await importPage('200');
    assert.equal(denied.isError, false, denied.text);
    assert.match(denied.text, /labels: failed \(could not read them/);
    assert.match(denied.text, /labels unreadable: HTTP 403/);
    assert.equal(labelCalls().length, 0, 'nothing is sent when Confluence cannot be read');
  });

  it('an older Sophia without the label route (404) is a warning and the import still succeeds', async () => {
    sophia.failPut.set(`/import/pages/${importId('confluence_page', '100')}/labels`, 404);
    const result = await importPage('100');
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /labels: skipped/);
    assert.match(result.text, /labels not supported by this Sophia/);
  });

  it('a 5xx on the labels is a failure to retry; other 4xx is a warning', async () => {
    const route = `/import/pages/${importId('confluence_page', '100')}/labels`;
    sophia.failPut.set(route, 500);
    const down = await importPage('100');
    assert.equal(down.isError, true);
    assert.match(down.text, /FAILED/);
    assert.match(down.text, /labels: /);
    sophia.reset();
    sophia.failPut.set(route, 400);
    const refused = await importPage('100');
    assert.equal(refused.isError, false, refused.text);
    assert.match(refused.text, /labels refused by Sophia/);
  });

  it('links to Confluence pages use the page title, with one GET per page id', async () => {
    const result = await importPage('100');
    assert.equal(result.isError, false, result.text);
    const bodies = (created('100')?.body?.versions as { body: string }[]).map((v) => v.body);
    const target = importId('confluence_page', '300');
    assert.equal(bodies[0], `see [Target page](/sophia/spaces/ENGX/pages/${target})📘`);
    assert.equal(bodies[1], `[Target page](/sophia/spaces/ENGX/pages/${target})`);
    assert.equal(seen.filter((u) => u.split('?')[0] === '/wiki/api/v2/pages/300').length, 1);
  });

  it('keeps the old link text when the title cannot be fetched', async () => {
    page100[1].adf = doc(p({ type: 'inlineCard', attrs: { url: 'https://x.atlassian.net/wiki/pages/viewpage.action?pageId=999' } }));
    const result = await importPage('100');
    assert.equal(result.isError, false, result.text);
    const body = (created('100')?.body?.versions as { body: string }[])[1].body;
    assert.match(body, /^\[page [0-9a-f]{8}\]\(\/sophia\/spaces\/ENGX\/pages\//);
  });

  it('sets the cover from the file id of an attachment, after the files, with its position', async () => {
    properties['100'] = { 'cover-picture-id-published': '{"id":"f2","position":30}' };
    const result = await importPage('100');
    assert.equal(result.isError, false, result.text);
    const pageId = importId('confluence_page', '100');
    const [cover] = putCalls().filter((c) => c.path.endsWith('/cover'));
    assert.equal(cover.path, `/import/pages/${pageId}/cover`);
    assert.deepEqual(cover.body, { attachmentId: importId('confluence_attachment', 'att2'), position: 30 });
    const writes = sophia.writes();
    const lastFile = writes.map((c) => c.path).lastIndexOf(`/import/attachments/${importId('confluence_attachment', 'att3')}/complete`);
    assert.ok(lastFile > 0 && writes.indexOf(cover) > lastFile, 'the cover is set after every file is imported');
    assert.match(result.text, /^cover: set \(position 30\)$/m);
  });

  it('a plain file id defaults the position to 50', async () => {
    properties['100'] = { 'cover-picture-id-published': 'f2' };
    await importPage('100');
    assert.deepEqual(putCalls().find((c) => c.path.endsWith('/cover'))?.body, { attachmentId: importId('confluence_attachment', 'att2'), position: 50 });
  });

  it('downloads an image URL as an extra attachment (cover:<pageId>) by the page author and sets it', async () => {
    properties['200'] = { 'cover-picture-id-published': JSON.stringify({ id: `http://cover.test:${port}/img/cover.jpg`, position: 80 }) };
    const result = await importPage('200');
    assert.equal(result.isError, false, result.text);
    const pageId = importId('confluence_page', '200');
    const coverId = importId('confluence_attachment', 'cover:200');
    const reserve = sophia.writes().find((c) => c.path === `/import/pages/${pageId}/attachments`);
    assert.equal(reserve?.body?.sourceId, 'cover:200');
    assert.equal(reserve?.body?.id, coverId);
    assert.equal(reserve?.body?.uploadedByUserId, U1);
    assert.equal(reserve?.body?.createdAt, '2020-05-01T10:00:00.000Z');
    assert.equal(reserve?.body?.contentType, 'image/jpeg');
    assert.equal(reserve?.body?.fileName, 'cover-200.jpg');
    assert.equal(sophia.puts, 1);
    assert.deepEqual(putCalls().find((c) => c.path.endsWith('/cover'))?.body, { attachmentId: coverId, position: 80 });
    assert.match(result.text, /cover: set \(position 80\)/);
  });

  it('a cover URL that is not an image, or an unknown format, is a warning and the import still succeeds', async () => {
    properties['200'] = { 'cover-picture-id-published': `http://cover.test:${port}/img/not-an-image` };
    const notImage = await importPage('200');
    assert.equal(notImage.isError, false, notImage.text);
    assert.match(notImage.text, /cover: failed \(cover not an image: text\/html\)/);
    assert.equal(putCalls().length, 0);

    sophia.reset();
    properties['200'] = { 'cover-picture-id-published': 'two words here' };
    const unknown = await importPage('200');
    assert.equal(unknown.isError, false, unknown.text);
    assert.match(unknown.text, /cover: failed \(unknown format/);
    assert.match(unknown.text, /cover format unknown/);

    sophia.reset();
    properties['100'] = { 'cover-picture-id-published': 'nope-not-a-file' };
    const missing = await importPage('100');
    assert.equal(missing.isError, false, missing.text);
    assert.match(missing.text, /cover: failed \(file nope-not-a-file is not an attachment of the page\)/);
    assert.equal(putCalls().length, 0);
  });

  it('a 4xx from Sophia on the cover or icon is a warning; a 5xx is a failure to retry', async () => {
    properties['100'] = { 'cover-picture-id-published': 'f3' };
    space = { ...space, icon: { path: '/wiki/download/attachments/100/logo%20one.png' } };
    const pageId = importId('confluence_page', '100');
    sophia.failPut.set(`/import/pages/${pageId}/cover`, 400);
    sophia.failPut.set(`/import/pages/${pageId}/icon`, 404);
    const refused = await importPage('100');
    assert.equal(refused.isError, false, refused.text);
    assert.match(refused.text, /cover: failed \(That file is not an image/);
    assert.match(refused.text, /icon: failed/);
    assert.match(refused.text, /cover refused by Sophia/);
    assert.match(refused.text, /icon refused by Sophia/);

    sophia.reset();
    sophia.failPut.set(`/import/pages/${pageId}/cover`, 503);
    sophia.failPut.set(`/import/pages/${pageId}/icon`, 500);
    const down = await importPage('100');
    assert.equal(down.isError, true);
    assert.match(down.text, /cover: failed/);
    assert.match(down.text, /FAILED: 2 item\(s\)/);
  });

  it('cover URLs: a refused host, a private address and bad redirects fetch nothing and upload nothing', async () => {
    const coverFor = (url: string) => {
      properties['200'] = { 'cover-picture-id-published': JSON.stringify({ id: url, position: 10 }) };
      return importPage('200');
    };
    const nothingUploaded = () => {
      assert.equal(sophia.writes().filter((c) => c.path.includes('/attachments') || c.path.endsWith('/cover')).length, 0);
      assert.equal(sophia.puts, 0);
    };
    // a host that is not in the allowlist: never fetched
    const other = await coverFor(`http://example.com:${port}/img/cover.jpg`);
    assert.equal(other.isError, false, other.text);
    assert.match(other.text, /cover: failed \(cover url host not allowed: example\.com\)/);
    assert.match(other.text, /cover url host not allowed: example\.com/);
    assert.ok(!seen.some((u) => u.startsWith('/img/')), 'no request reached the image host');
    nothingUploaded();
    // the local test server itself, by address, is not in the allowlist either
    const local = await coverFor(`http://127.0.0.1:${port}/img/cover.jpg`);
    assert.match(local.text, /cover url host not allowed: 127\.0\.0\.1/);
    // allowed host that resolves to a private address
    resolved['cover.test'] = ['10.0.0.5'];
    const priv = await coverFor(`http://cover.test:${port}/img/cover.jpg`);
    assert.match(priv.text, /cover: failed \(cover url refused: cover\.test points to a private or local address\)/);
    assert.ok(!seen.some((u) => u.startsWith('/img/')));
    nothingUploaded();
    // one of several addresses is private
    resolved['cover.test'] = ['203.0.113.9', '169.254.169.254'];
    assert.match((await coverFor(`http://cover.test:${port}/img/cover.jpg`)).text, /private or local address/);
    resolved = { 'internal.test': ['192.168.1.5'] };
    // a redirect to a private address, to another host, and a loop
    const toPrivate = await coverFor(`http://cover.test:${port}/redirect/private`);
    assert.match(toPrivate.text, /cover url refused: internal\.test points to a private or local address/);
    assert.ok(!seen.some((u) => u.startsWith('/img/')), 'the private hop was never requested');
    assert.match((await coverFor(`http://cover.test:${port}/redirect/other-host`)).text, /cover url host not allowed: evil\.test/);
    assert.match((await coverFor(`http://cover.test:${port}/redirect/loop`)).text, /too many redirects/);
    nothingUploaded();
    // a redirect that stays on allowed hosts works
    const ok = await coverFor(`http://cover.test:${port}/redirect/ok`);
    assert.match(ok.text, /cover: set \(position 10\)/);
  });

  it('cover URLs: only images are uploaded (content type and magic bytes), and the size cap is enforced', async () => {
    const coverFor = (path: string) => {
      properties['200'] = { 'cover-picture-id-published': `http://cover.test:${port}${path}` };
      return importPage('200');
    };
    const nothingUploaded = () => {
      assert.equal(sophia.writes().filter((c) => c.path.includes('/attachments') || c.path.endsWith('/cover')).length, 0);
      assert.equal(sophia.puts, 0);
    };
    const html = await coverFor('/img/not-an-image');
    assert.equal(html.isError, false, html.text);
    assert.match(html.text, /cover not an image: text\/html/);
    nothingUploaded();
    const fake = await coverFor('/img/fake.jpg');
    assert.match(fake.text, /cover: failed \(cover not an image: the bytes are not png, jpeg, gif, webp or svg/);
    nothingUploaded();
    assert.match((await coverFor('/img/big-header.jpg')).text, /cover too large/);
    assert.match((await coverFor('/img/big-stream.jpg')).text, /cover too large/);
    nothingUploaded();
    // svg is sniffed from its text
    const svg = await coverFor('/img/icon.svg');
    assert.match(svg.text, /cover: set/);
    const reserve = sophia.writes().find((c) => c.path.endsWith('/attachments'));
    assert.equal(reserve?.body?.contentType, 'image/svg+xml');
    assert.equal(reserve?.body?.fileName, 'cover-200.svg');
  });

  it('cover downloads: https only by default, the default host list, and the address ranges', async () => {
    assert.deepEqual(coverPolicy(undefined).hosts, ['images.unsplash.com']);
    assert.deepEqual(parseCoverHosts(undefined), ['images.unsplash.com']);
    assert.deepEqual(parseCoverHosts(' Images.Example.com , cdn.test,'), ['images.example.com', 'cdn.test']);
    assert.deepEqual(parseCoverHosts(' , '), ['images.unsplash.com']);
    const strict = coverPolicy(undefined, { resolve: async () => ['203.0.113.9'] });
    await assert.rejects(downloadCover('http://images.unsplash.com/a.jpg', 'c', strict), /only https is allowed/);
    await assert.rejects(downloadCover('https://example.com/a.jpg', 'c', strict), /cover url host not allowed: example\.com/);
    await assert.rejects(downloadCover('https://images.unsplash.com:8443/a.jpg', 'c', strict), /port 8443 is not allowed/);
    await assert.rejects(downloadCover('https://user:pw@images.unsplash.com/a.jpg', 'c', strict), /carries credentials/);
    await assert.rejects(downloadCover('https://images.unsplash.com/a.jpg', 'c', coverPolicy(undefined, { resolve: async () => ['127.0.0.1'] })), /private or local/);
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.1', '169.254.169.254', '100.64.0.1', '100.127.255.255', '0.0.0.0', '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', '::ffff:10.0.0.1', '::ffff:7f00:1', 'not-an-ip']) {
      assert.equal(isPrivateAddress(ip), true, ip);
    }
    for (const ip of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '203.0.113.9', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
      assert.equal(isPrivateAddress(ip), false, ip);
    }
  });

  it('titles are kept within 200 characters, cutting the title and never the emoji', async () => {
    properties['100'] = { 'emoji-title-published': '1f4d8' };
    page100[0].title = 'a'.repeat(200);
    page100[1].title = 'b'.repeat(200);
    const result = await importPage('100');
    assert.equal(result.isError, false, result.text);
    const [first, second] = titles('100');
    assert.equal(first.length, 200);
    assert.equal(first, `📘 ${'a'.repeat(196)}…`);
    assert.equal(second, `📘 ${'b'.repeat(196)}…`);

    sophia.reset();
    const override = await importPage('100', { title: 'c'.repeat(200) });
    assert.equal(override.isError, false, override.text);
    assert.deepEqual(titles('100').map((x) => x.length), [200, 200]);
    assert.ok(titles('100').every((x) => x.startsWith('📘 c') && x.endsWith('…')));

    // without an emoji a long Confluence title is cut too; a short one is untouched
    assert.equal(withTitleEmoji('x'.repeat(250), undefined).length, 200);
    assert.equal(withTitleEmoji('Short', undefined), 'Short');
    // a title that starts with the emoji without its variation selector is not doubled
    assert.equal(withTitleEmoji('⚠ Careful', '⚠️'), '⚠ Careful');
    assert.equal(withTitleEmoji('⚠️ Careful', '⚠'), '⚠️ Careful');
    assert.equal(withTitleEmoji('Careful', '⚠️'), '⚠️ Careful');
    assert.equal(emojiFromHex(Array(13).fill('1f600').join('-')), undefined, 'at most 12 code points');
    assert.equal(emojiFromHex(Array(12).fill('1f600').join('-'))?.length, 24);
    assert.equal(decodeEscapes('\\u{1F600}'), '😀');
    assert.equal(decodeEscapes('a\\u{1F600}b\\uD83D\\uDCD8'), 'a😀b📘');
  });

  it('link titles are cached for the whole server process; only successes and 404s', async () => {
    const card = (id: string) => ({ type: 'inlineCard', attrs: { url: `https://x.atlassian.net/wiki/pages/viewpage.action?pageId=${id}` } });
    page100[1].adf = doc(p(card('300'), t(' '), card('404'), t(' '), card('403')));
    const gets = (id: string) => seen.filter((u) => u.split('?')[0] === `/wiki/api/v2/pages/${id}`).length;
    const first = await importPage('100');
    assert.equal(first.isError, false, first.text);
    assert.match(first.text, /link title unreadable: 403 \(HTTP 403\)/);
    sophia.reset();
    const second = await importPage('100');
    assert.equal(second.isError, false, second.text);
    assert.equal(gets('300'), 1, 'two tool calls, one GET');
    assert.equal(gets('404'), 1, 'a 404 is cached too');
    assert.equal(gets('403'), 2, 'a 403 is not cached');
    // the preview shares the same cache
    await call('confluence_preview', { page_id: '100', mapping_path: mappingPath });
    assert.equal(gets('300'), 1);
  });

  it('no properties: cover and icon none, no PUT', async () => {
    const result = await importPage('200');
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /title emoji: none/);
    assert.match(result.text, /^cover: none$/m);
    assert.match(result.text, /^icon: none$/m);
    assert.equal(putCalls().length, 0);
  });

  it('sets the space logo as the icon of the homepage', async () => {
    space = { ...space, icon: { path: '/wiki/download/attachments/100/logo%20one.png?version=1&modificationDate=1&api=v2', apiDownloadLink: '/x' } };
    const result = await importPage('100');
    assert.equal(result.isError, false, result.text);
    const [icon] = putCalls();
    assert.equal(icon.path, `/import/pages/${importId('confluence_page', '100')}/icon`);
    assert.deepEqual(icon.body, { attachmentId: importId('confluence_attachment', 'att1') });
    assert.match(result.text, /^icon: set$/m);
    assert.ok(seen.some((u) => u.startsWith('/wiki/api/v2/spaces/10?include-icon=true')));
  });

  it('skips default logos and personal spaces; a page that is not the homepage gets no icon', async () => {
    space = { ...space, icon: { path: '/images/logo/default-space-logo-256.png' } };
    const def = await importPage('100');
    assert.match(def.text, /^icon: none$/m);
    assert.equal(putCalls().length, 0);

    sophia.reset();
    space = { ...space, key: '~712020abc', type: 'personal', icon: { path: '/wiki/download/attachments/100/logo%20one.png' } };
    const personal = await importPage('100');
    assert.match(personal.text, /^icon: none$/m);
    assert.equal(putCalls().length, 0);

    sophia.reset();
    space = { id: '10', key: 'ENG', name: 'Engineering', type: 'global', homepageId: '100', icon: { path: '/wiki/download/attachments/100/logo%20one.png' } };
    const other = await importPage('200');
    assert.match(other.text, /^icon: none$/m);
    assert.equal(putCalls().length, 0);
  });

  it('running it again repeats cover and icon (idempotent) without a second upload', async () => {
    properties['100'] = { 'cover-picture-id-published': '{"id":"f2","position":30}' };
    space = { ...space, icon: { path: '/wiki/download/attachments/100/logo%20one.png' } };
    await importPage('100');
    sophia.calls = [];
    sophia.puts = 0;
    const again = await importPage('100');
    assert.equal(again.isError, false, again.text);
    assert.equal(sophia.puts, 0);
    assert.equal(putCalls().length, 2);
    assert.match(again.text, /cover: set/);
    assert.match(again.text, /icon: set/);
  });
  describe('space logo that is not a file of the homepage', () => {
    const logoUpload = () => sophia.writes().find((c) => c.path.endsWith('/attachments') && c.body?.sourceId === 'space-logo:10');
    const logoPath = '/wiki/download/attachments/555/SPACE?version=2&modificationDate=1700000000000&api=v2';

    it('downloads it from the site, imports it as a file of the homepage and sets the icon', async () => {
      space = { ...space, icon: { path: logoPath } };
      const result = await importPage('100');
      assert.equal(result.isError, false, result.text);
      const upload = logoUpload();
      assert.ok(upload, 'the logo was reserved as a file of the homepage');
      assert.equal(upload.path, `/import/pages/${importId('confluence_page', '100')}/attachments`);
      assert.equal(upload.body?.id, importId('confluence_attachment', 'space-logo:10'));
      assert.equal(upload.body?.fileName, 'space-logo.png');
      assert.equal(upload.body?.contentType, 'image/png');
      assert.equal(upload.body?.uploadedByUserId, U1);
      assert.equal(upload.body?.createdAt, '2020-01-01T10:00:00.000Z');
      const [icon] = putCalls();
      assert.equal(icon.path, `/import/pages/${importId('confluence_page', '100')}/icon`);
      assert.deepEqual(icon.body, { attachmentId: importId('confluence_attachment', 'space-logo:10') });
      assert.match(result.text, /^icon: set \(space logo\)$/m);
      assert.ok(seen.some((u) => u.startsWith('/wiki/download/attachments/555/SPACE?version=2')));
      assert.doesNotMatch(result.text, /atl-secret-token/);
    });

    it('accepts an absolute URL on the site, rooted at the configured origin', async () => {
      // The v2 API told us the site host (_links.base) while talking to the configured origin.
      space = { ...space, icon: { path: 'https://x.atlassian.net/wiki/download/attachments/555/SPACE?api=v2' } };
      const result = await importPage('100');
      assert.match(result.text, /^icon: set \(space logo\)$/m, result.text);
    });

    it('refuses an absolute URL on another host', async () => {
      space = { ...space, icon: { path: 'https://evil.test/download/attachments/555/SPACE?token=SECRET' } };
      const result = await importPage('100');
      assert.equal(result.isError, false, result.text);
      assert.match(result.text, /^icon: failed/m);
      assert.match(result.text, /another host/);
      assert.doesNotMatch(result.text, /SECRET/);
      assert.equal(logoUpload(), undefined);
      assert.equal(putCalls().length, 0);
      assert.ok(!seen.some((u) => u.includes('/download/attachments/555')));
    });

    it('refuses a download that is not an image (content type or bytes) and uploads nothing', async () => {
      for (const name of ['page.html', 'fake.png']) {
        sophia.reset();
        space = { ...space, icon: { path: `/wiki/download/attachments/555/${name}` } };
        const result = await importPage('100');
        assert.equal(result.isError, false, result.text);
        assert.match(result.text, /^icon: failed/m);
        assert.match(result.text, /space logo not an image/);
        assert.equal(logoUpload(), undefined);
        assert.equal(putCalls().length, 0);
      }
    });

    it('a path of an unknown shape is tried and the warning shows it without the query string', async () => {
      space = { ...space, icon: { path: `/wiki/odd/shape/logo.png?token=SECRET&x=${'y'.repeat(200)}` } };
      const result = await importPage('100');
      assert.equal(result.isError, false, result.text);
      assert.match(result.text, /space logo path has an unknown shape: \/wiki\/odd\/shape\/logo\.png(\s|\||$)/);
      assert.doesNotMatch(result.text, /SECRET/);
      assert.match(result.text, /^icon: failed/m);
      assert.equal(putCalls().length, 0);
    });

    it('a 404 on the logo is a warning, not a failure of the page', async () => {
      space = { ...space, icon: { path: '/wiki/download/attachments/555/gone.png' } };
      const result = await importPage('100');
      assert.equal(result.isError, false, result.text);
      assert.match(result.text, /space logo download failed/);
      assert.ok(created('100'));
    });

    it('runs again without a second upload and sets the icon again', async () => {
      space = { ...space, icon: { path: logoPath } };
      await importPage('100');
      const uploads = sophia.puts; // the three files of the homepage plus the logo
      assert.equal(uploads, 4);
      sophia.calls = [];
      const again = await importPage('100');
      assert.equal(again.isError, false, again.text);
      assert.equal(sophia.puts, uploads, 'no second upload');
      assert.equal(putCalls().length, 1);
      assert.match(again.text, /^icon: set \(space logo\)$/m);
    });
  });
  describe('confluence_feature_scan', () => {
    let out = '';
    beforeEach(async () => {
      out = join(await mkdtemp(join(tmpdir(), 'sophia-mcp-scan-')), 'scan.json');
    });
    const scan = (args: Record<string, unknown>) => call('confluence_feature_scan', { out_path: out, ...args });

    it('scans a list of page ids, reports failures and writes only structure', async () => {
      const result = await scan({ page_ids: ['100', '200', '999', '100'] });
      assert.equal(result.isError, false, result.text);
      assert.match(result.text, /2 pages scanned, 2 failed/);
      assert.match(result.text, /labels: 1 pages with labels, 2 in total \(global 1, my 1\)/);
      assert.match(result.text, /node:paragraph: 2 pages/);
      const json = JSON.parse(await readFile(out, 'utf8'));
      assert.equal(json.space, 'page_ids');
      assert.equal(json.pagesScanned, 2);
      assert.deepEqual(json.pagesFailed.map((f: { id: string }) => f.id), ['200', '999']);
      assert.equal(json.pagesFailed[0].reason, 'labels: 403');
      assert.equal(json.features['node:paragraph'].pages, 2, 'ADF counts are kept when labels fail');
      assert.deepEqual(json.labels, { pagesWithLabels: 1, labelsTotal: 2, names: { howto: 1, mine: 1 }, prefixes: { global: 1, my: 1 } });
      assert.equal(json.features['node:paragraph'].pages, 2);
      assert.equal(json.features['card.inlineCard.host=x.atlassian.net'].examples[0].title, 'Home');
      assert.ok(seen.some((u) => u.startsWith('/wiki/api/v2/pages/100?body-format=atlas_doc_format')));
      assert.ok(!seen.some((u) => u.includes('/versions') || u.includes('/attachments') || u.includes('comments')));
      assert.doesNotMatch(await readFile(out, 'utf8'), /atl-secret-token|reader@example/);
    });

    it('scans a space (current pages only), and needs exactly one of space_key and page_ids', async () => {
      const both = await scan({ space_key: 'ENG', page_ids: ['100'] });
      assert.equal(both.isError, true);
      assert.match(both.text, /exactly one/);
      const neither = await scan({});
      assert.equal(neither.isError, true);
      const whole = await scan({ space_key: 'ENG' });
      assert.equal(whole.isError, false, whole.text);
      assert.match(whole.text, /^Space ENG \(Engineering\): 2 pages scanned, 1 failed/);
      assert.equal(JSON.parse(await readFile(out, 'utf8')).space.key, 'ENG');
      const again = await scan({ space_key: 'ENG' });
      assert.equal(again.isError, true);
      assert.match(again.text, /already exists/);
      assert.equal((await scan({ space_key: 'ENG', overwrite: true })).isError, false);
    });
  });
});
