import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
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
import type { CfAttachment, CfSpaceDetail } from './confluence.js';
import { parseCover, registerConfluenceTools, spaceLogo } from './confluence-tools.js';
import { decodeEscapes, emojiFromHex, parseEmojiProperty, withTitleEmoji } from './emoji.js';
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
    assert.match(spaceLogo(space({ iconPath: '/download/attachments/555/logo%20one.png' }), '100', attachments).reason ?? '', /not a file of the homepage/);
    assert.match(spaceLogo(space({ iconPath: '/download/attachments/100/missing.png' }), '100', attachments).reason ?? '', /not an attachment of the homepage/);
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
  failPut = new Set<string>();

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
    if (this.failPut.has(path)) throw new SophiaApiError(400, 'not an image', 'ATTACHMENT_NOT_IMAGE');
    if (/^\/import\/pages\/[^/]+\/(cover|icon)$/.test(path)) return {} as never;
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
  let space: Record<string, unknown> = {};
  let page100: { number: number; title: string; adf: string }[] = [];

  const answer = (status: number, body?: unknown, extra: { raw?: boolean; type?: string } = {}) => ({ status, body, ...extra });
  const list = (results: unknown[]) => answer(200, { results, _links: { base: 'https://x.atlassian.net/wiki' } });

  function route(req: IncomingMessage) {
    const url = new URL(req.url ?? '/', 'http://x');
    const path = url.pathname;
    const version = url.searchParams.get('version');
    if (path === '/img/cover.jpg') return answer(200, JPG, { raw: true, type: 'image/jpeg' });
    if (path === '/img/not-an-image') return answer(200, Buffer.from('<html>hi</html>'), { raw: true, type: 'text/html' });
    if (path.startsWith('/wiki/rest/api/content/') && path.endsWith('/download')) return answer(200, PNG, { raw: true, type: 'image/png' });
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
  const putCalls = () => sophia.writes().filter((c) => c.method === 'PUT');
  const created = (id: string) => sophia.writes().find((c) => c.path === '/import/spaces/ENGX/pages' && c.body?.sourceId === id);
  const titles = (id: string) => (created(id)?.body?.versions as { title: string }[]).map((v) => v.title);

  before(async () => {
    confluence = createServer((req, res) => {
      seen.push(req.url ?? '');
      const result = route(req) as { status: number; body?: unknown; raw?: boolean; type?: string };
      res.writeHead(result.status, { 'Content-Type': result.type ?? 'application/json' });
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
    properties = {};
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
    });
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
    properties['200'] = { 'cover-picture-id-published': JSON.stringify({ id: `http://127.0.0.1:${port}/img/cover.jpg`, position: 80 }) };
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
    assert.equal(sophia.puts, 1);
    assert.deepEqual(putCalls().find((c) => c.path.endsWith('/cover'))?.body, { attachmentId: coverId, position: 80 });
    assert.match(result.text, /cover: set \(position 80\)/);
  });

  it('a cover URL that is not an image, or an unknown format, is a warning and the import still succeeds', async () => {
    properties['200'] = { 'cover-picture-id-published': `http://127.0.0.1:${port}/img/not-an-image` };
    const notImage = await importPage('200');
    assert.equal(notImage.isError, false, notImage.text);
    assert.match(notImage.text, /cover: failed \(the URL is not an image: text\/html\)/);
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

  it('Sophia refusing the cover is reported as a failure of the import (run it again to retry)', async () => {
    properties['100'] = { 'cover-picture-id-published': 'f3' };
    sophia.failPut.add(`/import/pages/${importId('confluence_page', '100')}/cover`);
    const result = await importPage('100');
    assert.equal(result.isError, true);
    assert.match(result.text, /cover: failed \(That file is not an image/);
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
});
