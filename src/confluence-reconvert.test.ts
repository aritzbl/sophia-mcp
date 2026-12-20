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
import { keepSophiaMentionNames, registerConfluenceTools } from './confluence-tools.js';
import { describeError } from './errors.js';
import { importId } from './ids.js';
import { Sophia } from './sophia.js';

const ANA = '0a0a0a0a-0000-4000-8000-000000000001';
const doc = (...content: unknown[]) => JSON.stringify({ type: 'doc', version: 1, content });
const p = (...content: unknown[]) => ({ type: 'paragraph', content });
const t = (text: string) => ({ type: 'text', text });
const link = (text: string, href: string) => ({ type: 'text', text, marks: [{ type: 'link', attrs: { href } }] });
const wrap = (adf: string) => ({ body: { atlas_doc_format: { representation: 'atlas_doc_format', value: adf } } });
const macro = (type: string, key: string, params: Record<string, string> = {}) => ({
  type,
  attrs: { extensionType: 'com.atlassian.confluence.macro.core', extensionKey: key, parameters: { macroParams: Object.fromEntries(Object.entries(params).map(([name, value]) => [name, { value }])) } },
});

/** Confluence versions of the pages: 700 has a space-home list and two includes; 701 includes a page that does not exist. */
const CONFLUENCE: Record<string, { title: string; versions: { number: number; adf: string }[] }> = {
  '700': {
    title: 'Reco',
    versions: [
      { number: 1, adf: doc(p(t('Old'))) },
      {
        number: 2,
        adf: doc(
          macro('extension', 'recently-updated', { types: 'page', max: '10', hideHeading: 'true' }),
          macro('extension', 'include', { '': 'General' }),
          p(t('Ver '), macro('inlineExtension', 'excerpt-include', { '': 'OPS:Gatekeeper', nopanel: 'true' }), t(' hoy')),
        ),
      },
    ],
  },
  '701': { title: 'Lost include', versions: [{ number: 1, adf: doc(macro('extension', 'include', { '': 'Missing' })) }] },
  '702': {
    title: 'Links',
    versions: [
      {
        number: 1,
        adf: doc(
          p(link('a', 'https://x.atlassian.net/wiki/x/vAI')),
          p({ type: 'inlineCard', attrs: { url: 'https://x.atlassian.net/wiki/spaces/ENG/pages/edit-v2/701' } }),
          p(link('c', 'https://x.atlassian.net/wiki/spaces/ENG/folder/900?atlOrigin=x')),
          p(link('d', 'https://x.atlassian.net/wiki/spaces/tech/overview')),
          p(link('e', 'https://x.atlassian.net/wiki/x/5wM')),
          p(link('f', 'https://x.atlassian.net/wiki/spaces/ENG/pages/edit-v2/703')),
          p(link('g', 'https://x.atlassian.net/wiki/spaces/OPS/whiteboard/5')),
        ),
      },
    ],
  },
  '704': {
    title: 'Mentions',
    versions: [
      { number: 1, adf: doc(p(t('Hola '), { type: 'mention', attrs: { id: 'acc1', text: '@ana gómez' } })) },
      { number: 2, adf: doc(p(t('Hola '), { type: 'mention', attrs: { id: 'acc1' } }, t(' y '), { type: 'mention', attrs: { id: 'acc1', text: '@Ana Gómez (Unlicensed)' } })) },
    ],
  },
  '100': { title: 'Home', versions: [{ number: 1, adf: doc(macro('extension', 'recently-updated', { max: '5' }), macro('extension', 'contributors', { scope: 'descendants', limit: '10' })) }] },
};

const EXPECTED_V2 = [
  '<recent-pages data-limit="10">',
  '</recent-pages>',
  '',
  `[General](/sophia/spaces/ENGX/pages/${importId('confluence_page', '800')})`,
  '',
  'Ver [Gatekeeper](card:https://x.atlassian.net/wiki/spaces/OPS/pages/910/Gatekeeper) hoy',
].join('\n');

interface Call {
  method: string;
  path: string;
  body?: Record<string, any>;
}

class FakeSophia implements SophiaApi {
  calls: Call[] = [];
  map = new Map<string, string>();
  /** page id → the versions Sophia has now (oldest first). */
  stored = new Map<string, { title: string; body: string }[]>();
  /** Sophia page ids that are in the trash. */
  trashed = new Set<string>();
  /** Sophia page ids in a protected space the token has not unlocked. */
  locked = new Set<string>();
  /** When set, the bodies route answers this. */
  failBodies: Error | null = null;

  writes() {
    return this.calls.filter((call) => call.method !== 'GET');
  }

  async get(path: string, query?: Record<string, unknown>): Promise<never> {
    this.calls.push({ method: 'GET', path });
    const answer = (value: unknown) => value as never;
    if (path === '/import/map') {
      const type = String(query?.type);
      return answer((query?.sourceIds as string[]).filter((id) => this.map.has(`${type}:${id}`)).map((id) => ({ sourceId: id, entityId: this.map.get(`${type}:${id}`) })));
    }
    let match = /^\/pages\/([^/]+)$/.exec(path);
    if (match && this.locked.has(match[1])) {
      throw new SophiaApiError(403, 'The space ENGX is protected with a password and is locked', 'SPACE_LOCKED', { spaceKey: 'ENGX', unlockUrl: 'https://w.test/spaces/ENGX/unlock?token=t' });
    }
    if (match) return answer({ id: match[1], version: this.stored.get(match[1])?.length ?? 0, space: { id: 's', key: 'ENGX', name: 'Eng' }, title: 'x', body: '', trashedAt: this.trashed.has(match[1]) ? '2026-01-01T00:00:00.000Z' : null });
    match = /^\/pages\/([^/]+)\/versions$/.exec(path);
    if (match) return answer((this.stored.get(match[1]) ?? []).map((v, index) => ({ version: index + 1, title: v.title, author: { id: 'u', displayName: 'U' }, authoredAt: '2020-01-01T00:00:00.000Z', current: false })));
    match = /^\/pages\/([^/]+)\/versions\/(\d+)$/.exec(path);
    if (match) {
      const row = this.stored.get(match[1])?.[Number(match[2]) - 1];
      return answer({ version: Number(match[2]), title: row?.title, body: row?.body });
    }
    throw new Error(`Unexpected GET ${path}`);
  }

  async post(path: string): Promise<never> {
    throw new Error(`Unexpected POST ${path}`);
  }

  async put(path: string, body: Record<string, any>): Promise<never> {
    this.calls.push({ method: 'PUT', path, body });
    const match = /^\/import\/pages\/([^/]+)\/bodies$/.exec(path);
    if (match) {
      if (this.failBodies) throw this.failBodies;
      const current = this.stored.get(match[1]) ?? [];
      if (body.versions.length !== current.length) throw new SophiaApiError(400, 'count', 'VALIDATION_FAILED');
      const changedVersions = body.versions.flatMap((v: { title: string; body: string }, index: number) => (v.title === current[index].title && v.body === current[index].body ? [] : [index + 1]));
      this.stored.set(match[1], body.versions.map((v: { title: string; body: string }) => ({ ...v })));
      return { page: { id: match[1], version: body.versions.length }, changedVersions } as never;
    }
    throw new Error(`Unexpected PUT ${path}`);
  }

  async putFile(): Promise<void> {}
}

describe('import_reconvert_page (fake Confluence + fake Sophia)', () => {
  let confluence: Server;
  let seen: { method: string; url: string }[] = [];
  let sophiaApi: FakeSophia;
  let client: Client;
  let mappingPath = '';
  const ID700 = importId('confluence_page', '700');

  const answer = (status: number, body?: unknown) => ({ status, body });
  const list = (results: unknown[]) => answer(200, { results, _links: { base: 'https://x.atlassian.net/wiki' } });

  function route(req: IncomingMessage) {
    const url = new URL(req.url ?? '/', 'http://x');
    const path = url.pathname;
    const version = url.searchParams.get('version');
    if (path === '/wiki/api/v2/spaces') return list([url.searchParams.get('keys') === 'OPS' ? { id: '20', key: 'OPS', name: 'Ops', homepageId: '1' } : { id: '10', key: 'ENG', name: 'Eng', homepageId: '100' }]);
    if (path === '/wiki/api/v2/spaces/10') return answer(200, { id: '10', key: 'ENG', name: 'Eng', homepageId: '100' });
    if (path === '/wiki/api/v2/pages' && url.searchParams.get('space-id') === '10' && url.searchParams.get('title') === 'General') {
      return list([{ id: '800', title: 'General', _links: { webui: '/spaces/ENG/pages/800/General' } }]);
    }
    if (path === '/wiki/api/v2/pages' && url.searchParams.get('space-id') === '20' && url.searchParams.get('title') === 'Gatekeeper') {
      return list([{ id: '910', title: 'Gatekeeper', _links: { webui: '/spaces/OPS/pages/910/Gatekeeper' } }]);
    }
    if (path === '/wiki/api/v2/pages') return list([]);
    if (path === '/wiki/rest/api/user') return answer(200, { displayName: 'Ana Gómez (Unlicensed)' });
    if (path === '/wiki/api/v2/folders/900') return answer(200, { id: '900', title: 'Docs', parentId: null, parentType: null });
    const match = /^\/wiki\/api\/v2\/pages\/(\d+)(\/versions|\/attachments)?$/.exec(path);
    const page = match ? CONFLUENCE[match[1]] : undefined;
    if (match && page) {
      if (match[2] === '/versions') return list(page.versions.map((v) => ({ number: v.number, authorId: 'acc1', createdAt: '2020-01-01T10:00:00.000Z' })));
      if (match[2]) return list([]);
      const found = version ? page.versions.find((v) => v.number === Number(version)) : page.versions[page.versions.length - 1];
      if (!found) return answer(404);
      return answer(200, { id: match[1], title: page.title, spaceId: '10', parentId: null, parentType: null, authorId: 'acc1', createdAt: '2020-01-01T10:00:00.000Z', version: { number: found.number }, ...wrap(found.adf) });
    }
    return answer(404);
  }

  async function call(args: Record<string, unknown>) {
    const result = await client.callTool({ name: 'import_reconvert_page', arguments: { mapping_path: mappingPath, ...args } });
    const content = result.content as { text: string }[];
    return { text: content.map((c) => c.text).join('\n'), isError: result.isError === true };
  }

  const seed = (confluenceId: string, versions: { title: string; body: string }[]) => {
    const id = importId('confluence_page', confluenceId);
    sophiaApi.map.set(`confluence_page:${confluenceId}`, id);
    sophiaApi.stored.set(id, versions);
    return id;
  };

  before(async () => {
    confluence = createServer((req, res) => {
      seen.push({ method: req.method ?? '', url: req.url ?? '' });
      const result = route(req);
      res.writeHead(result.status, { 'Content-Type': 'application/json' });
      res.end(result.body === undefined ? undefined : JSON.stringify(result.body));
    });
    await new Promise<void>((done) => confluence.listen(0, '127.0.0.1', done));
    const port = (confluence.address() as AddressInfo).port;
    const folder = await mkdtemp(join(tmpdir(), 'sophia-mcp-reconvert-'));
    mappingPath = join(folder, 'mapping.json');
    await writeFile(mappingPath, JSON.stringify({ people: { acc1: ANA }, spaces: { ENG: 'ENGX' }, jiraKeys: {} }));
    sophiaApi = new FakeSophia();
    const server = new McpServer({ name: 'sophia', version: 'test' });
    registerConfluenceTools(server, new Sophia(sophiaApi, 'https://w.test/sophia'), {
      maxFileBytes: 1024 * 1024,
      atlassian: { origin: `http://127.0.0.1:${port}`, email: 'r@example.test', apiToken: 'secret', basePath: '', timeoutMs: 5000, maxRetries: 1, concurrency: 2 },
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
    sophiaApi.map.clear();
    sophiaApi.stored.clear();
    sophiaApi.failBodies = null;
    sophiaApi.trashed.clear();
    seen = [];
  });

  it('dry_run writes nothing and says which versions would change, with the warnings', async () => {
    seed('700', [{ title: 'Reco 1', body: 'Old' }, { title: 'Reco 2', body: 'stale body without the lists' }]);
    const result = await call({ content_id: '700', dry_run: true });
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /DRY RUN, nothing was written: 1 of 2 version\(s\) would change/);
    assert.match(result.text, /- version 2: line 1: "stale body without the lists" → "<recent-pages data-limit=\\?"10\\?">"/);
    assert.ok(!/- version 1:/.test(result.text));
    assert.match(result.text, /macro recently-updated ×1/, 'page 700 is not the homepage');
    assert.match(result.text, /macro include ×1/);
    assert.match(result.text, /macro excerpt-include ×1/);
    assert.equal(sophiaApi.writes().length, 0);
    assert.ok(seen.every((s) => s.method === 'GET'));
  });

  it('dry_run on a page that is already right says so', async () => {
    seed('700', [{ title: 'Reco 1', body: 'Old' }, { title: 'Reco 2', body: `${EXPECTED_V2}\n` }]);
    const result = await call({ content_id: '700', dry_run: true });
    assert.match(result.text, /0 of 2 version\(s\) would change \(the bodies are already what the current converter writes\)/);
  });

  it('replaces every version in one PUT, oldest first, keeping the Sophia titles', async () => {
    seed('700', [{ title: 'Reco 1', body: 'Old' }, { title: 'Reco 2 (renamed)', body: 'stale' }]);
    const result = await call({ content_id: '700' });
    assert.equal(result.isError, false, result.text);
    const [put, ...more] = sophiaApi.writes();
    assert.equal(more.length, 0);
    assert.equal(put.method, 'PUT');
    assert.equal(put.path, `/import/pages/${ID700}/bodies`);
    assert.deepEqual(put.body, { versions: [{ title: 'Reco 1', body: 'Old' }, { title: 'Reco 2 (renamed)', body: EXPECTED_V2 }] });
    assert.match(result.text, /reconverted: 1 of 2 version\(s\) changed: 2;/);
    assert.ok(seen.every((s) => s.method === 'GET'), 'Confluence only ever got GET');
  });

  it('is idempotent: the same request twice leaves the same state', async () => {
    seed('700', [{ title: 'Reco 1', body: 'Old' }, { title: 'Reco 2', body: 'stale' }]);
    await call({ content_id: '700' });
    const first = JSON.stringify([...sophiaApi.stored]);
    const again = await call({ content_id: '700' });
    assert.equal(again.isError, false, again.text);
    assert.equal(JSON.stringify([...sophiaApi.stored]), first);
    const bodies = sophiaApi.writes().map((w) => JSON.stringify(w.body));
    assert.equal(bodies[0], bodies[1]);
    assert.match(again.text, /reconverted: no version changed \(all 2 bodies were already/);
  });

  it('reports which versions the API says changed', async () => {
    seed('700', [{ title: 'Reco 1', body: 'stale' }, { title: 'Reco 2', body: EXPECTED_V2 }]);
    const result = await call({ content_id: '700' });
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /reconverted: 1 of 2 version\(s\) changed: 1;/);
  });

  it('the space homepage gets recent-pages and contributors with no warnings', async () => {
    seed('100', [{ title: 'Home', body: 'x' }]);
    const result = await call({ content_id: '100' });
    assert.equal(result.isError, false, result.text);
    assert.deepEqual(sophiaApi.writes()[0].body, { versions: [{ title: 'Home', body: '<recent-pages data-limit="5">\n</recent-pages>\n\n<contributors data-limit="10">\n</contributors>' }] });
    assert.match(result.text, /warnings: none/);
  });

  it('an include whose page does not exist is dropped with a warning', async () => {
    seed('701', [{ title: 'Lost include', body: 'x' }]);
    const result = await call({ content_id: '701' });
    assert.equal(result.isError, false, result.text);
    assert.deepEqual(sophiaApi.writes()[0].body, { versions: [{ title: 'Lost include', body: '' }] });
    assert.match(result.text, /macro include ×1/);
    assert.match(result.text, /page not found: Missing, dropped/);
  });

  it('tiny, editor, folder and space links to imported pages become internal links; the rest keep their URL with a warning', async () => {
    seed('702', [{ title: 'Links', body: 'old' }]);
    for (const id of ['700', '701', '900', '100', '703']) sophiaApi.map.set(`confluence_page:${id}`, importId('confluence_page', id));
    sophiaApi.trashed.add(importId('confluence_page', '703'));
    const internal = (id: string) => `/sophia/spaces/ENGX/pages/${importId('confluence_page', id)}`;
    const expected = [
      `[a](${internal('700')})`,
      `[Lost include](${internal('701')})`,
      `[c](${internal('900')})`,
      `[d](${internal('100')})`,
      '[e](https://x.atlassian.net/wiki/x/5wM)',
      '[f](https://x.atlassian.net/wiki/spaces/ENG/pages/edit-v2/703)',
      '[g](https://x.atlassian.net/wiki/spaces/OPS/whiteboard/5)',
    ].join('\n\n');
    const dry = await call({ content_id: '702', dry_run: true });
    assert.equal(dry.isError, false, dry.text);
    assert.match(dry.text, /DRY RUN, nothing was written: 1 of 1 version\(s\) would change/);
    assert.match(dry.text, /tiny link ×1/);
    assert.match(dry.text, /editor link ×1/);
    assert.match(dry.text, /tiny link: https:\/\/x\.atlassian\.net\/wiki\/x\/5wM \(page 999 not imported\)/);
    assert.match(dry.text, /editor link: https:\/\/x\.atlassian\.net\/wiki\/spaces\/ENG\/pages\/edit-v2\/703 \(page 703 not imported\)/);
    assert.equal(sophiaApi.writes().length, 0);
    const lookups = sophiaApi.calls.filter((c) => c.path === '/import/map' || /^\/pages\/[^/]+$/.test(c.path));
    assert.ok(lookups.length > 0, 'the targets were looked up in Sophia');
    assert.ok(seen.some((s) => s.url.startsWith('/wiki/api/v2/spaces?keys=tech')), 'the space key was looked up in Confluence');
    const written = await call({ content_id: '702' });
    assert.equal(written.isError, false, written.text);
    assert.deepEqual(sophiaApi.writes()[0].body, { versions: [{ title: 'Links', body: expected }] });
    assert.ok(seen.every((s) => s.method === 'GET'), 'Confluence only ever got GET');
  });

  it('a link target in a locked space keeps its Confluence URL with a specific warning and does not break the conversion', async () => {
    seed('702', [{ title: 'Links', body: 'old' }]);
    for (const id of ['700', '701', '900', '100']) sophiaApi.map.set(`confluence_page:${id}`, importId('confluence_page', id));
    sophiaApi.locked.add(importId('confluence_page', '700'));
    const dry = await call({ content_id: '702', dry_run: true });
    sophiaApi.locked.clear();
    assert.equal(dry.isError, false, dry.text);
    assert.match(dry.text, /link target in a locked space ×1/);
    assert.match(dry.text, /link target in a locked space: 700/);
    assert.ok(!/unlockUrl|unlock\?token/.test(dry.text), 'the warning carries no unlock link');
    assert.ok(!/link target unreadable/.test(dry.text));
    assert.equal(sophiaApi.writes().length, 0);
  });

  it('mentions keep the names Sophia shows (per version), not the ones Confluence gives today', async () => {
    seed('704', [{ title: 'Mentions', body: `Hola @[Ana Gómez](user:${ANA})` }, { title: 'Mentions', body: `Hola @[Ana G.](user:${ANA}) y @[Ana G.](user:${ANA})` }]);
    const dry = await call({ content_id: '704', dry_run: true });
    assert.equal(dry.isError, false, dry.text);
    assert.match(dry.text, /0 of 2 version\(s\) would change/);
    sophiaApi.stored.set(importId('confluence_page', '704'), [{ title: 'Mentions', body: 'stale' }, { title: 'Mentions', body: 'stale' }]);
    const fresh = await call({ content_id: '704' });
    assert.equal(fresh.isError, false, fresh.text);
    assert.deepEqual(sophiaApi.writes()[0].body, {
      versions: [
        { title: 'Mentions', body: `Hola @[ana gómez](user:${ANA})` },
        { title: 'Mentions', body: `Hola @[Ana Gómez (Unlicensed)](user:${ANA}) y @[Ana Gómez (Unlicensed)](user:${ANA})` },
      ],
    }, 'bodies that show no name for the person: the Confluence names are used');
  });

  it('a different number of versions is reported and nothing is written', async () => {
    seed('700', [{ title: 'a', body: '1' }, { title: 'b', body: '2' }, { title: 'c', body: '3' }]);
    const result = await call({ content_id: '700' });
    assert.equal(result.isError, true);
    assert.match(result.text, /Confluence has 2 version\(s\) of page 700 and Sophia has 3/);
    assert.match(result.text, /nothing was changed/);
    assert.match(result.text, /MORE versions than Confluence.*edited in Sophia.*import_purge_page/);
    assert.equal(sophiaApi.writes().length, 0);
  });

  it('a page that is not imported, a folder and an unknown id are reported without writing', async () => {
    const notImported = await call({ content_id: '700' });
    assert.equal(notImported.isError, true);
    assert.match(notImported.text, /not imported into Sophia.*Nothing was changed/);
    const folder = await call({ content_id: '900' });
    assert.equal(folder.isError, true);
    assert.match(folder.text, /is a folder: folders have no body/);
    const unknown = await call({ content_id: '999' });
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, /Not found in Confluence \(404\)/);
    assert.equal(sophiaApi.writes().length, 0);
  });

  it('explains the 409 in plain words, for both reasons', async () => {
    seed('700', [{ title: 'a', body: '1' }, { title: 'b', body: '2' }]);
    sophiaApi.failBodies = new SophiaApiError(409, 'not reconvertible', 'IMPORT_PAGE_NOT_RECONVERTIBLE', {}, { reason: 'edited_in_sophia' });
    const edited = await call({ content_id: '700' });
    assert.equal(edited.isError, true);
    assert.match(edited.text, /Conflict \(409\).*nothing was changed: somebody saved a version of this page in Sophia after the import, so converting it again would overwrite their work/);
    assert.match(edited.text, /import_purge_page/);
    sophiaApi.failBodies = new SophiaApiError(409, 'not reconvertible', 'IMPORT_PAGE_NOT_RECONVERTIBLE', {}, { reason: 'page_not_imported' });
    const notImported = await call({ content_id: '700' });
    assert.equal(notImported.isError, true);
    assert.match(notImported.text, /this page was not created by the Confluence import/);
    assert.ok(!/import_purge_page/.test(notImported.text));
    assert.match(describeError(new SophiaApiError(409, 'x', 'IMPORT_PAGE_NOT_RECONVERTIBLE')), /Conflict \(409\)/);
  });

  it('fails clearly without Atlassian settings', async () => {
    const server = new McpServer({ name: 'sophia', version: 'test' });
    registerConfluenceTools(server, new Sophia(sophiaApi, 'https://w.test/sophia'), { maxFileBytes: 1, atlassian: null });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const bare = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([server.connect(b), bare.connect(a)]);
    const result = await bare.callTool({ name: 'import_reconvert_page', arguments: { content_id: '700', mapping_path: mappingPath } });
    assert.equal(result.isError, true);
    assert.match((result.content as { text: string }[])[0].text, /Confluence is not configured/);
    await bare.close();
  });
});

describe('keepSophiaMentionNames', () => {
  const U = '0a0a0a0a-0000-4000-8000-000000000002';
  const V = '0a0a0a0a-0000-4000-8000-000000000003';
  const people = { acc1: U, acc2: V };

  it('gives each mapped person the label the bodies show, ids in any case', () => {
    assert.deepEqual(keepSophiaMentionNames([`hola @[Juan Pérez](user:${U.toUpperCase()}) y @[Eva](user:${V})`], people, ['acc1', 'acc2']), { acc1: 'Juan Pérez', acc2: 'Eva' });
  });

  it('the most used label wins; on a tie, the newest body', () => {
    assert.deepEqual(keepSophiaMentionNames([`@[A](user:${U}) @[A](user:${U})`, `@[B](user:${U})`], people, ['acc1']), { acc1: 'A' });
    assert.deepEqual(keepSophiaMentionNames([`@[Viejo](user:${U})`, `@[Nuevo](user:${U})`], people, ['acc1']), { acc1: 'Nuevo' });
  });

  it('leaves out people who are not mapped, not asked for or not shown', () => {
    assert.deepEqual(keepSophiaMentionNames([`@[Juan](user:${U})`], {}, ['acc1']), {});
    assert.deepEqual(keepSophiaMentionNames([`@[Juan](user:${U})`], people, ['acc2']), {});
    assert.deepEqual(keepSophiaMentionNames(['sin menciones'], people, ['acc1']), {});
  });
});
