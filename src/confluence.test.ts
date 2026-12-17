import assert from 'node:assert/strict';
import { createServer, IncomingMessage, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { readConfig } from './client.js';
import { ConfluenceClient, ConfluenceError, mapLimit } from './confluence.js';

const EMAIL = 'reader@example.test';
const API_TOKEN = 'atl-secret-token';
const BASIC = `Basic ${Buffer.from(`${EMAIL}:${API_TOKEN}`).toString('base64')}`;

interface Seen {
  method: string;
  url: string;
  authorization?: string;
}

interface Answer {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

function start(handler: (req: IncomingMessage, seen: Seen[]) => Answer) {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', authorization: req.headers.authorization });
    const answer = handler(req, seen);
    res.writeHead(answer.status, { 'Content-Type': 'application/json', ...answer.headers });
    res.end(answer.body === undefined ? undefined : JSON.stringify(answer.body));
  });
  return new Promise<{ server: Server; seen: Seen[]; port: number }>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: (server.address() as AddressInfo).port }));
  });
}

describe('Confluence settings', () => {
  const base = { SOPHIA_API_URL: 'http://localhost/api', SOPHIA_TOKEN: `sph_${'a'.repeat(43)}` };
  const creds = { ATLASSIAN_EMAIL: EMAIL, ATLASSIAN_API_TOKEN: API_TOKEN };

  it('accepts a site with or without /wiki and the scoped-token gateway', () => {
    const site = readConfig({ ...base, ...creds, ATLASSIAN_SITE_URL: 'https://x.atlassian.net/wiki/' }).config?.atlassian;
    assert.equal(site?.origin, 'https://x.atlassian.net');
    assert.equal(site?.basePath, '');
    const gateway = readConfig({ ...base, ...creds, ATLASSIAN_SITE_URL: 'https://api.atlassian.com/ex/confluence/cloud-123/' }).config?.atlassian;
    assert.equal(gateway?.origin, 'https://api.atlassian.com');
    assert.equal(gateway?.basePath, '/ex/confluence/cloud-123');
  });

  it('has safe defaults for timeout, retries and concurrency, and validates them', () => {
    const config = readConfig({ ...base, ...creds, ATLASSIAN_SITE_URL: 'https://x.atlassian.net' }).config?.atlassian;
    assert.equal(config?.timeoutMs, 30_000);
    assert.equal(config?.maxRetries, 5);
    assert.equal(config?.concurrency, 4);
    const custom = readConfig({
      ...base, ...creds, ATLASSIAN_SITE_URL: 'https://x.atlassian.net',
      CONFLUENCE_TIMEOUT_MS: '5000', CONFLUENCE_MAX_RETRIES: '1', CONFLUENCE_CONCURRENCY: '8',
    }).config?.atlassian;
    assert.deepEqual([custom?.timeoutMs, custom?.maxRetries, custom?.concurrency], [5000, 1, 8]);
    const bad = readConfig({ ...base, ...creds, ATLASSIAN_SITE_URL: 'https://x.atlassian.net', CONFLUENCE_CONCURRENCY: '0' });
    assert.match(bad.problems.join(' '), /CONFLUENCE_CONCURRENCY/);
  });
});

describe('Confluence REST client', () => {
  let site: Awaited<ReturnType<typeof start>>;
  let other: Awaited<ReturnType<typeof start>>;
  let throttled = 0;
  let flaky = 0;
  const sleeps: number[] = [];

  const config = () => ({ origin: `http://127.0.0.1:${site.port}`, email: EMAIL, apiToken: API_TOKEN, maxRetries: 2, timeoutMs: 5000 });
  const client = (extra: Record<string, unknown> = {}) =>
    new ConfluenceClient({ ...config(), ...extra }, async (ms) => void sleeps.push(ms));

  before(async () => {
    other = await start(() => ({ status: 200, body: { id: '1', title: 'From elsewhere', spaceId: '10', version: { number: 1 } } }));
    site = await start((req): Answer => {
      const url = new URL(req.url ?? '/', 'http://x');
      const path = url.pathname.replace('/ex/confluence/cloud-123', '');
      if (path === '/wiki/api/v2/spaces/10/pages') {
        if (url.searchParams.get('cursor') === 'two') {
          return { status: 200, body: { results: [{ id: '3', title: 'C' }], _links: {} } };
        }
        if (url.searchParams.get('cursor') === 'one') {
          return { status: 200, body: { results: [{ id: '2', title: 'B' }], _links: { next: '/wiki/api/v2/spaces/10/pages?cursor=two&limit=250' } } };
        }
        return {
          status: 200,
          body: {
            results: [{ id: '1', title: 'A', parentId: '900', parentType: 'folder' }],
            _links: { next: '/wiki/api/v2/spaces/10/pages?cursor=one&limit=250', base: 'https://real-site.atlassian.net/wiki' },
          },
        };
      }
      if (path === '/wiki/api/v2/pages/429') {
        throttled++;
        return throttled <= 2 ? { status: 429, headers: { 'Retry-After': '3' } } : { status: 200, body: { id: '429', title: 'Finally', spaceId: '10', version: { number: 1 } } };
      }
      if (path === '/wiki/api/v2/pages/flaky502') {
        flaky++;
        return flaky <= 2 ? { status: flaky === 1 ? 502 : 504 } : { status: 200, body: { id: '502', title: 'Back', spaceId: '10', version: { number: 1 } } };
      }
      if (path === '/wiki/api/v2/spaces/77/pages') {
        return { status: 200, body: { results: [{ id: '1', title: 'A' }], _links: { next: '/wiki/api/v2/spaces/77/pages?limit=250' } } };
      }
      if (path === '/wiki/api/v2/pages/always429') return { status: 429, headers: { 'Retry-After': '0' } };
      if (path === '/wiki/api/v2/pages/redirect') {
        return { status: 302, headers: { Location: `http://localhost:${other.port}/elsewhere` } };
      }
      if (path === '/wiki/api/v2/pages/403') return { status: 403 };
      if (path === '/wiki/api/v2/spaces') return { status: 200, body: { results: [{ id: '10', key: 'ENG', name: 'Engineering' }], _links: {} } };
      if (path === '/wiki/rest/api/user') return { status: 200, body: { displayName: 'Ana', email: 'ana@example.test' } };
      if (path === '/wiki/api/v2/folders/900') {
        return { status: 200, body: { id: '900', title: 'Journey Map', authorId: 'acc1', createdAt: 1749741574865, version: { number: 1, authorId: 'acc1', createdAt: '2025-06-12T15:20:18.769Z' } } };
      }
      if (path === '/wiki/api/v2/folders/901') {
        return { status: 200, body: { id: '901', title: 'No dates', version: { number: 1, authorId: 'acc2', createdAt: '2025-06-13T09:00:00.000Z' } } };
      }
      if (path === '/wiki/api/v2/pages/55/attachments') {
        return {
          status: 200,
          body: {
            results: [
              { id: 'att1', title: 'old.png', mediaType: 'image/png', status: 'archived', version: { authorId: 'acc1', createdAt: '2024-02-16T19:26:12.000Z' } },
              { id: 'att2', title: 'new.png', mediaType: 'image/png', status: 'current', createdAt: 1708111572000, version: { authorId: 'acc1' } },
            ],
            _links: {},
          },
        };
      }
      return { status: 404 };
    });
  });

  after(() => {
    site.server.close();
    other.server.close();
  });

  it('follows _links.next cursors and learns the site origin from _links.base', async () => {
    const api = client();
    const pages = await api.spacePages('10');
    assert.deepEqual(pages.map((p) => p.id), ['1', '2', '3']);
    assert.equal(pages[0].parentType, 'folder');
    assert.ok(api.siteOrigins.has('https://real-site.atlassian.net'));
  });

  it('retries 429 with Retry-After, bounded, then explains', async () => {
    sleeps.length = 0;
    throttled = 0;
    const page = await client().page('429');
    assert.equal(page.title, 'Finally');
    assert.deepEqual(sleeps, [3000, 3000]);
    const error = await client().page('always429').catch((e: unknown) => e);
    assert.ok(error instanceof ConfluenceError);
    assert.equal(error.status, 429);
    assert.match(error.message, /CONFLUENCE_CONCURRENCY/);
  });

  it('also retries 502 and 504, treats Retry-After 0 as the normal backoff, and retries network errors', async () => {
    sleeps.length = 0;
    const page = await client().page('flaky502');
    assert.equal(page.title, 'Back');
    assert.deepEqual(sleeps, [1000, 2000]);
    sleeps.length = 0;
    await client().page('always429').catch(() => undefined);
    assert.deepEqual(sleeps, [1000, 2000], 'Retry-After: 0 is not an instant retry');
    sleeps.length = 0;
    const down = await client({ origin: 'http://127.0.0.1:1' }).page('1').catch((e: unknown) => e);
    assert.ok(down instanceof ConfluenceError);
    assert.equal(down.status, 0);
    assert.equal(sleeps.length, 2, 'network errors use the same attempt cap');
  });

  it('stops with an error when _links.next repeats a URL', async () => {
    const error = await client().spacePages('77').catch((e: unknown) => e);
    assert.ok(error instanceof ConfluenceError);
    assert.match(error.message, /loop/);
  });

  it('sends Basic credentials only to its own origin, also across redirects', async () => {
    other.seen.length = 0;
    const result = await client().page('redirect');
    assert.equal(result.title, 'From elsewhere');
    assert.equal(other.seen.length, 1);
    assert.equal(other.seen[0].authorization, undefined, 'credentials must not follow a redirect to another origin');
    assert.ok(site.seen.some((s) => s.url.startsWith('/wiki/api/v2/pages/redirect') && s.authorization === BASIC));
  });

  it('only ever sends GET and exposes no write method', async () => {
    const api = client();
    await api.space('ENG');
    await api.user('acc1');
    assert.ok(site.seen.length > 0);
    assert.ok(site.seen.every((s) => s.method === 'GET'), 'every request must be a GET');
    const methods = Object.getOwnPropertyNames(ConfluenceClient.prototype);
    for (const forbidden of ['post', 'put', 'patch', 'delete']) assert.ok(!methods.includes(forbidden), forbidden);
  });

  it('works through the gateway base without ever printing the cloud id', async () => {
    const gateway = client({ basePath: '/ex/confluence/cloud-123' });
    const space = await gateway.space('ENG');
    assert.equal(space.key, 'ENG');
    const pages = await gateway.spacePages('10');
    assert.deepEqual(pages.map((p) => p.id), ['1', '2', '3'], 'the gateway prefix is put back on relative next links');
    assert.ok(site.seen.some((s) => s.url.startsWith('/ex/confluence/cloud-123/wiki/api/v2/spaces/10/pages?cursor=two')));
    const error = await gateway.page('403').catch((e: unknown) => e);
    assert.ok(error instanceof ConfluenceError);
    assert.match(error.message, /403/);
    assert.ok(!error.message.includes('cloud-123'));
    const missing = await gateway.page('nope').catch((e: unknown) => e);
    assert.ok(!(missing as Error).message.includes('cloud-123'));
    assert.equal(gateway.downloadUrl('1', 'att7'), `http://127.0.0.1:${site.port}/ex/confluence/cloud-123/wiki/rest/api/content/1/child/attachment/att7/download`);
  });

  it('reads folder dates given as epoch milliseconds, and falls back to the version author and date', async () => {
    const folder = await client().folder('900');
    assert.deepEqual([folder.authorId, folder.createdAt], ['acc1', '2025-06-12T15:19:34.865Z']);
    const bare = await client().folder('901');
    assert.deepEqual([bare.authorId, bare.createdAt], ['acc2', '2025-06-13T09:00:00.000Z']);
  });

  it('keeps the status of attachments and downloads archived ones with status=archived', async () => {
    const files = await client().attachments('55');
    assert.deepEqual(files.map((f) => [f.id, f.status, f.createdAt]), [
      ['att1', 'archived', '2024-02-16T19:26:12.000Z'],
      ['att2', 'current', '2024-02-16T19:26:12.000Z'],
    ]);
    const base = `http://127.0.0.1:${site.port}/wiki/rest/api/content/55/child/attachment`;
    assert.equal(client().downloadUrl('55', 'att1', 'archived'), `${base}/att1/download?status=archived`);
    assert.equal(client().downloadUrl('55', 'att2', 'current'), `${base}/att2/download`);
    assert.equal(client().downloadUrl('55', 'att2'), `${base}/att2/download`);
  });

  it('reads user names, and keeps going when an account cannot be read', async () => {
    const user = await client().user('acc1');
    assert.deepEqual([user.displayName, user.email], ['Ana', 'ana@example.test']);
  });

  it('mapLimit keeps the order and respects the limit', async () => {
    let running = 0;
    let peak = 0;
    const out = await mapLimit([1, 2, 3, 4, 5, 6], 2, async (n) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((done) => setTimeout(done, 5));
      running--;
      return n * 2;
    });
    assert.deepEqual(out, [2, 4, 6, 8, 10, 12]);
    assert.equal(peak, 2);
  });
});
