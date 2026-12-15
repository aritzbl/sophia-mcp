import assert from 'node:assert/strict';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { createServer, IncomingMessage, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, describe, it } from 'node:test';
import {
  absolutePath,
  attachmentToken,
  downloadFile,
  importAttachment,
  localFile,
} from './attachments.js';
import { SophiaApi } from './client.js';
import { Sophia, ToolInputError } from './sophia.js';

const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PAGE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const USER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const EMAIL = 'migrator@example.test';
const API_TOKEN = 'atl-secret-token';
const BASIC = `Basic ${Buffer.from(`${EMAIL}:${API_TOKEN}`).toString('base64')}`;

interface Seen {
  url: string;
  authorization?: string;
}

/** A tiny HTTP server that answers like a Confluence site and a CDN, and records who asked with which credentials. */
interface Answer {
  status: number;
  headers?: Record<string, string>;
  body?: Buffer;
}

function startServer(handler: (req: IncomingMessage, seen: Seen[]) => Answer) {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    seen.push({ url: req.url ?? '', authorization: req.headers.authorization });
    const answer = handler(req, seen);
    res.writeHead(answer.status, answer.headers);
    res.end(answer.body);
  });
  return new Promise<{ server: Server; seen: Seen[]; port: number }>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: (server.address() as AddressInfo).port }));
  });
}

let folder = '';
let site: Awaited<ReturnType<typeof startServer>>;
let cdn: Awaited<ReturnType<typeof startServer>>;
const siteUrl = (path: string) => `http://127.0.0.1:${site.port}${path}`;
// "localhost" and "127.0.0.1" are different origins: the CDN stands in for any other host.
const cdnUrl = (path: string) => `http://localhost:${cdn.port}${path}`;
const atlassian = () => ({ origin: `http://127.0.0.1:${site.port}`, email: EMAIL, apiToken: API_TOKEN });

before(async () => {
  folder = await mkdtemp(join(tmpdir(), 'sophia-mcp-test-'));
  await writeFile(join(folder, 'shot.PNG'), PNG);
  await writeFile(join(folder, 'empty.pdf'), '');
  await writeFile(join(folder, 'big.pdf'), Buffer.alloc(2048, 1));
  cdn = await startServer((req): Answer => {
    if (req.url?.startsWith('/big')) return { status: 200, body: Buffer.alloc(5000, 7) };
    if (req.url?.startsWith('/chunked')) return { status: 200, headers: { 'Content-Type': 'application/pdf' }, body: Buffer.alloc(5000, 7) };
    return { status: 200, headers: { 'Content-Type': 'image/png' }, body: PNG };
  });
  site = await startServer((req): Answer => {
    const url = req.url ?? '';
    if (url.startsWith('/wiki/download/')) {
      if (req.headers.authorization !== BASIC) return { status: 401 };
      return {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="Plan%20v2.png"; filename*=UTF-8''Plan%20v2.png`,
        },
        body: PNG,
      };
    }
    if (url.startsWith('/redirect-to-cdn')) return { status: 302, headers: { Location: cdnUrl('/media/file.png?token=SECRET') } };
    if (url.startsWith('/redirect-loop')) return { status: 302, headers: { Location: '/redirect-loop' } };
    if (url.startsWith('/open/')) return { status: 200, headers: { 'Content-Type': 'text/csv' }, body: Buffer.from('a,b\n1,2\n') };
    return { status: 404 };
  });
});

after(() => {
  site.server.close();
  cdn.server.close();
});

describe('Tokens and paths', () => {
  it('writes the token Sophia expects, with a name its pattern accepts', () => {
    assert.equal(attachmentToken(ID, 'plan [final] (1).png'), `![plan final 1.png](attachment:${ID})`);
    assert.equal(attachmentToken(ID, 'a\\b\\.png'), `![ab.png](attachment:${ID})`);
    assert.equal(attachmentToken(ID, `${'x'.repeat(100)}.png`), `![${'x'.repeat(80)}](attachment:${ID})`);
  });

  it('takes absolute paths and file:// URLs', () => {
    const png = join(folder, 'shot.PNG');
    assert.equal(absolutePath(pathToFileURL(png).href).toLowerCase(), png.toLowerCase());
  });
});

describe('Local files', () => {
  it('takes the type from the extension and enforces the size cap', async () => {
    const file = await localFile(join(folder, 'shot.PNG'), 1000);
    assert.deepEqual([file.name, file.contentType, file.size], ['shot.PNG', 'image/png', PNG.length]);
    await assert.rejects(localFile(join(folder, 'big.pdf'), 1000), /weighs 2 KB; this server takes files up to/);
    await assert.rejects(localFile(join(folder, 'empty.pdf'), 1000), /is empty/);
    await assert.rejects(
      localFile(join(folder, 'nope.png'), 1000),
      (error: unknown) => error instanceof ToolInputError && /File not found/.test(error.message),
    );
  });
});

describe('Downloads', () => {
  it('signs in to the Atlassian host with basic auth and reads the file name from the headers', async () => {
    const file = await downloadFile(siteUrl('/wiki/download/attachments/1/x?api=v2'), 10_000, atlassian());
    try {
      assert.deepEqual([file.name, file.contentType, file.size], ['Plan v2.png', 'image/png', PNG.length]);
    } finally {
      await file.cleanup();
    }
    assert.equal(site.seen.at(-1)?.authorization, BASIC);
  });

  it('never sends the credentials to another host, not even after a redirect from the Atlassian host', async () => {
    cdn.seen.length = 0;
    site.seen.length = 0;
    const file = await downloadFile(siteUrl('/redirect-to-cdn'), 10_000, atlassian());
    await file.cleanup();
    assert.equal(file.contentType, 'image/png');
    assert.equal(file.name, 'file.png');
    assert.equal(site.seen[0].authorization, BASIC, 'the first hop is the Atlassian host');
    assert.equal(cdn.seen.length, 1);
    assert.equal(cdn.seen[0].authorization, undefined, 'the CDN gets no credentials');

    cdn.seen.length = 0;
    const direct = await downloadFile(cdnUrl('/plain.png'), 10_000, atlassian());
    await direct.cleanup();
    assert.equal(cdn.seen[0].authorization, undefined);
  });

  it('sends no credentials when none are configured and explains a 401', async () => {
    site.seen.length = 0;
    await assert.rejects(
      downloadFile(siteUrl('/wiki/download/attachments/1/x'), 10_000, null),
      /HTTP 401\)\. .*set ATLASSIAN_SITE_URL, ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN/,
    );
    assert.equal(site.seen[0].authorization, undefined);
    await assert.rejects(
      downloadFile(siteUrl('/wiki/download/attachments/1/x'), 10_000, { ...atlassian(), apiToken: 'wrong' }),
      /Check ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN/,
    );
  });

  it('does not put the query of a URL (it can carry tokens) in its errors', async () => {
    await assert.rejects(downloadFile(siteUrl('/missing?token=SECRET'), 10_000, null), (error: unknown) => {
      assert.ok(error instanceof ToolInputError);
      assert.ok(!error.message.includes('SECRET'));
      assert.match(error.message, /HTTP 404/);
      return true;
    });
  });

  it('stops at the size cap, by header or while streaming, and leaves no temp files', async () => {
    const before = (await readdir(tmpdir())).filter((n) => n.startsWith('sophia-mcp-')).length;
    await assert.rejects(downloadFile(cdnUrl('/big.bin'), 1000, null), /larger than .*SOPHIA_MAX_ATTACHMENT_MB/);
    await assert.rejects(downloadFile(cdnUrl('/chunked.pdf'), 1000, null), /larger than/);
    const after = (await readdir(tmpdir())).filter((n) => n.startsWith('sophia-mcp-')).length;
    assert.equal(after, before);
  });

  it('refuses non-http URLs and redirect loops', async () => {
    await assert.rejects(downloadFile('file:///etc/passwd', 1000, null), /Only http\(s\)/);
    await assert.rejects(downloadFile('not a url', 1000, null), /not a valid URL/);
    await assert.rejects(downloadFile(siteUrl('/redirect-loop'), 1000, null), /Too many redirects/);
  });
});

interface Recorded {
  calls: string[];
  bodies: Record<string, unknown>[];
  puts: { url: string; headers: Record<string, string>; size: number }[];
}

function fakeSophia(options: { known?: boolean } = {}): { sophia: Sophia; rec: Recorded } {
  const rec: Recorded = { calls: [], bodies: [], puts: [] };
  const view = { id: ID, pageId: PAGE, fileName: 'shot.PNG', contentType: 'image/png', sizeBytes: 12, status: 'ready' };
  const api: SophiaApi = {
    get: () => Promise.reject(new Error('unexpected GET')),
    put: () => Promise.reject(new Error('unexpected PUT')),
    post: <T>(path: string, body: unknown) => {
      rec.calls.push(`POST ${path.replace(PAGE, ':page').replace(ID, ':id')}`);
      rec.bodies.push(body as Record<string, unknown>);
      if (path.endsWith('/complete')) return Promise.resolve({ attachment: view, created: true } as T);
      if (options.known) return Promise.resolve({ attachment: view, upload: null, created: false } as T);
      return Promise.resolve({
        attachment: { ...view, status: 'pending' },
        upload: { url: 'https://storage.test/put', method: 'PUT', headers: { 'Content-Type': 'image/png', 'x-amz-checksum': 'z' } },
        created: true,
      } as T);
    },
    putFile: (url, body, headers) => {
      rec.calls.push('PUT storage');
      rec.puts.push({ url, headers, size: body.length });
      return Promise.resolve();
    },
  };
  return { sophia: new Sophia(api, 'https://w.test/sophia'), rec };
}

describe('import_attachment flow', () => {
  const base = { pageId: PAGE, id: ID, sourceId: 'att-1', uploadedByUserId: USER, createdAt: '2020-01-01T00:00:00.000Z' };
  const limits = (atl = true) => ({ maxFileBytes: 10_000, atlassian: atl ? atlassian() : null });

  it('reserves with the chosen id, PUTs with the signed headers, then completes with the same body plus pageId', async () => {
    const { sophia, rec } = fakeSophia();
    const result = await importAttachment(sophia, limits(), { ...base, path: join(folder, 'shot.PNG') });
    assert.deepEqual(rec.calls, ['POST /import/pages/:page/attachments', 'PUT storage', 'POST /import/attachments/:id/complete']);
    assert.deepEqual(rec.bodies[0], {
      id: ID, sourceId: 'att-1', fileName: 'shot.PNG', contentType: 'image/png', sizeBytes: PNG.length,
      uploadedByUserId: USER, createdAt: '2020-01-01T00:00:00.000Z',
    });
    assert.deepEqual(rec.bodies[1], { ...rec.bodies[0], pageId: PAGE });
    assert.deepEqual(rec.puts, [{ url: 'https://storage.test/put', headers: { 'Content-Type': 'image/png', 'x-amz-checksum': 'z' }, size: PNG.length }]);
    assert.equal(result.token, `![shot.PNG](attachment:${ID})`);
    assert.equal(result.created, true);
  });

  it('downloads from the Atlassian host with credentials and uploads the real size', async () => {
    site.seen.length = 0;
    const { sophia, rec } = fakeSophia();
    await importAttachment(sophia, limits(), { ...base, url: siteUrl('/wiki/download/attachments/1/Plan.png'), fileName: 'Plan.png' });
    assert.equal(site.seen[0].authorization, BASIC);
    assert.equal((rec.bodies[0] as { sizeBytes: number }).sizeBytes, PNG.length);
    assert.equal((rec.bodies[0] as { fileName: string }).fileName, 'Plan.png');
    assert.equal((rec.bodies[0] as { contentType: string }).contentType, 'image/png');
    assert.equal(rec.puts[0].size, PNG.length);
  });

  it('downloads from any other host without credentials', async () => {
    cdn.seen.length = 0;
    const { sophia, rec } = fakeSophia();
    await importAttachment(sophia, limits(), { ...base, url: cdnUrl('/files/a.png') });
    assert.equal(cdn.seen[0].authorization, undefined);
    assert.equal(rec.puts.length, 1);
  });

  it('does not reserve anything when the file is over the cap or the source is ambiguous', async () => {
    const { sophia, rec } = fakeSophia();
    await assert.rejects(importAttachment(sophia, { maxFileBytes: 100, atlassian: null }, { ...base, url: cdnUrl('/big.bin') }), /larger than/);
    await assert.rejects(importAttachment(sophia, limits(), { ...base }), /exactly one of path/);
    await assert.rejects(importAttachment(sophia, limits(), { ...base, path: 'a', url: 'http://x' }), /exactly one of path/);
    assert.deepEqual(rec.calls, []);
  });

  it('uploads nothing when the source was already imported (upload: null)', async () => {
    const { sophia, rec } = fakeSophia({ known: true });
    const result = await importAttachment(sophia, limits(), { ...base, path: join(folder, 'shot.PNG') });
    assert.equal(result.created, false);
    assert.equal(result.uploaded, false);
    assert.deepEqual(rec.calls, ['POST /import/pages/:page/attachments']);
  });
});
