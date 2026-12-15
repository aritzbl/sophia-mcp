import { createWriteStream } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PreparedFile } from './attachments.js';
import { ToolInputError } from './sophia.js';

/**
 * Downloads the image of a Confluence cover that is given as a URL. The URL comes from page data written by
 * people, so it is never trusted: https only, a host allowlist (CONFLUENCE_COVER_URL_HOSTS), the host is
 * resolved first and every address must be public, the connection goes to the address that was checked (no
 * second lookup), redirects are followed by hand (at most 3) with the same checks on each hop, and the bytes
 * must be an image (content type and magic bytes) before anything is reserved or uploaded. No credentials are
 * ever sent.
 */

export const DEFAULT_COVER_HOSTS: readonly string[] = ['images.unsplash.com'];
const MAX_COVER_BYTES = 10 * 1024 * 1024;
const COVER_TIMEOUT_MS = 30_000;
const MAX_COVER_REDIRECTS = 3;

export interface CoverPolicy {
  /** Hosts a cover URL may point to (exact, lowercase). */
  hosts: readonly string[];
  /** Addresses of a host; the default is the system resolver. */
  resolve: (host: string) => Promise<string[]>;
  maxBytes: number;
  timeoutMs: number;
  /** Tests only: allows http and any port. */
  allowHttp: boolean;
  /** Tests only: the address to really connect to, after the checks, for the one that was resolved. */
  dial: (address: string) => string;
}

export function coverPolicy(hosts: readonly string[] | undefined, overrides: Partial<CoverPolicy> = {}): CoverPolicy {
  return {
    hosts: (hosts && hosts.length > 0 ? hosts : DEFAULT_COVER_HOSTS).map((h) => h.toLowerCase()),
    resolve: async (host) => (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address),
    maxBytes: MAX_COVER_BYTES,
    timeoutMs: COVER_TIMEOUT_MS,
    allowHttp: false,
    dial: (address) => address,
    ...overrides,
  };
}

/** CONFLUENCE_COVER_URL_HOSTS: comma-separated hosts; empty or unset gives the default. */
export function parseCoverHosts(raw: string | undefined): string[] {
  const hosts = (raw ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return hosts.length > 0 ? hosts : [...DEFAULT_COVER_HOSTS];
}

/** The cover URL was refused or could not be fetched; the message is a warning for the summary. */
export class CoverRefused extends ToolInputError {}

// ------------------------------------------------------------- addresses ----

function groupsOfV6(address: string): number[] | undefined {
  let text = address.toLowerCase().split('%')[0];
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (tail) {
    const parts = tail[1].split('.').map(Number);
    text = text.slice(0, -tail[1].length) + ((parts[0] << 8) | parts[1]).toString(16) + ':' + ((parts[2] << 8) | parts[3]).toString(16);
  }
  const [head, rest, extra] = text.split('::');
  if (extra !== undefined) return undefined;
  const left = head ? head.split(':') : [];
  const right = rest ? rest.split(':') : [];
  if (rest === undefined && left.length !== 8) return undefined;
  const fill = rest === undefined ? [] : Array(8 - left.length - right.length).fill('0');
  const all = [...left, ...fill, ...right].map((g) => Number.parseInt(g, 16));
  return all.length === 8 && all.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? all : undefined;
}

/** Loopback, link-local, private, CGNAT, unspecified, multicast and reserved ranges, v4 and v6. Unknown shapes count as private. */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  if (family === 6) {
    const g = groupsOfV6(address);
    if (!g) return true;
    if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
      // ::ffff:a.b.c.d (mapped), ::a.b.c.d (compatible), :: and ::1
      if (g[5] === 0 && g[6] === 0 && g[7] <= 1) return true;
      return isPrivateAddress(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
    }
    return (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xff00) === 0xff00;
  }
  return true;
}

// -------------------------------------------------------------- fetching ----

function hostName(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
}

/** Checks one URL (scheme, port, host allowlist, every resolved address) and returns the address to connect to. */
async function vet(url: URL, policy: CoverPolicy): Promise<string> {
  if (url.protocol !== 'https:' && !(policy.allowHttp && url.protocol === 'http:')) {
    throw new CoverRefused(`cover url refused: only https is allowed (${url.protocol.replace(':', '')})`);
  }
  if (url.username || url.password) throw new CoverRefused('cover url refused: it carries credentials');
  if (url.port && !policy.allowHttp) throw new CoverRefused(`cover url refused: port ${url.port} is not allowed`);
  const host = hostName(url);
  if (!policy.hosts.includes(host)) throw new CoverRefused(`cover url host not allowed: ${host}`);
  let addresses: string[];
  try {
    addresses = isIP(host) ? [host] : await policy.resolve(host);
  } catch (error) {
    throw new CoverRefused(`cover url refused: ${host} does not resolve (${error instanceof Error ? error.message : String(error)})`);
  }
  if (addresses.length === 0) throw new CoverRefused(`cover url refused: ${host} does not resolve`);
  if (addresses.some(isPrivateAddress)) throw new CoverRefused(`cover url refused: ${host} points to a private or local address`);
  return addresses[0];
}

function request(url: URL, address: string, signal: AbortSignal): Promise<http.IncomingMessage> {
  const lib = url.protocol === 'https:' ? https : http;
  const family = isIP(address);
  return new Promise((resolve, reject) => {
    const req = lib.request(
      url,
      {
        method: 'GET',
        headers: { 'User-Agent': 'sophia-mcp', Accept: 'image/*' },
        signal,
        // Connect to the address that was checked, never to a second DNS answer.
        lookup: ((_host: string, options: { all?: boolean }, done: (...args: unknown[]) => void) =>
          options?.all ? done(null, [{ address, family }]) : done(null, address, family)) as never,
      },
      resolve,
    );
    req.on('error', reject);
    req.end();
  });
}

const KNOWN: Record<string, { type: string; ext: string }> = {
  png: { type: 'image/png', ext: '.png' },
  jpeg: { type: 'image/jpeg', ext: '.jpg' },
  gif: { type: 'image/gif', ext: '.gif' },
  webp: { type: 'image/webp', ext: '.webp' },
  svg: { type: 'image/svg+xml', ext: '.svg' },
};

/** The image kind the first bytes say (png, jpeg, gif, webp, svg), or undefined. */
export function sniffImage(head: Buffer): keyof typeof KNOWN | undefined {
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg';
  if (head.length >= 6 && /^GIF8[79]a$/.test(head.subarray(0, 6).toString('latin1'))) return 'gif';
  if (head.length >= 12 && head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  const text = head.toString('utf8').replace(/^﻿/, '').trimStart();
  if ((text.startsWith('<svg') || text.startsWith('<?xml')) && /<svg[\s>]/.test(text)) return 'svg';
  return undefined;
}

/** Content type and extension of a sniffed image kind. */
export const imageKind = (kind: keyof typeof KNOWN): { type: string; ext: string } => KNOWN[kind];

const DECLARED: Record<string, keyof typeof KNOWN> = {
  'image/png': 'png', 'image/jpeg': 'jpeg', 'image/jpg': 'jpeg', 'image/pjpeg': 'jpeg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg',
};

/**
 * Downloads a cover image to a temporary file and checks it is an image. Throws CoverRefused (a message fit for a
 * warning) for anything else; nothing is left on disk then. The caller removes the file with `cleanup`.
 */
export async function downloadCover(rawUrl: string, baseName: string, policy: CoverPolicy): Promise<PreparedFile> {
  let current: URL;
  try {
    current = new URL(rawUrl);
  } catch {
    throw new CoverRefused('cover url refused: not a valid URL');
  }
  const deadline = AbortSignal.timeout(policy.timeoutMs);
  const dir = await mkdtemp(join(tmpdir(), 'sophia-mcp-cover-'));
  const cleanup = () => rm(dir, { recursive: true, force: true });
  try {
    for (let hop = 0; ; hop++) {
      const address = policy.dial(await vet(current, policy));
      let response: http.IncomingMessage;
      try {
        response = await request(current, address, deadline);
      } catch (error) {
        throw new CoverRefused(`cover download failed: ${deadline.aborted ? 'timeout' : error instanceof Error ? error.message : String(error)}`);
      }
      const status = response.statusCode ?? 0;
      const location = response.headers.location;
      if (status >= 300 && status < 400 && location) {
        response.resume();
        if (hop >= MAX_COVER_REDIRECTS) throw new CoverRefused('cover download failed: too many redirects');
        try {
          current = new URL(location, current);
        } catch {
          throw new CoverRefused('cover download failed: bad redirect');
        }
        continue;
      }
      if (status < 200 || status >= 300) {
        response.resume();
        throw new CoverRefused(`cover download failed: HTTP ${status}`);
      }
      const declared = String(response.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      if (!declared.startsWith('image/')) {
        response.resume();
        throw new CoverRefused(`cover not an image: ${declared || 'no content type'}`);
      }
      const length = Number(response.headers['content-length']);
      if (Number.isFinite(length) && length > policy.maxBytes) {
        response.resume();
        throw new CoverRefused(`cover too large: over ${Math.round(policy.maxBytes / 1024 / 1024)} MB`);
      }
      const path = join(dir, 'cover');
      let size = 0;
      try {
        await new Promise<void>((done, fail) => {
          const out = createWriteStream(path);
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > policy.maxBytes) {
              fail(new CoverRefused(`cover too large: over ${Math.round(policy.maxBytes / 1024 / 1024)} MB`));
              response.destroy();
              out.destroy();
            }
          });
          response.on('error', fail);
          response.on('aborted', () => fail(new CoverRefused('cover download failed: connection closed')));
          out.on('error', fail);
          out.on('finish', done);
          response.pipe(out);
        });
      } catch (error) {
        if (error instanceof CoverRefused) throw error;
        throw new CoverRefused(`cover download failed: ${deadline.aborted ? 'timeout' : error instanceof Error ? error.message : String(error)}`);
      }
      const handle = await open(path, 'r');
      const head = Buffer.alloc(1024);
      const { bytesRead } = await handle.read(head, 0, 1024, 0);
      await handle.close();
      const kind = sniffImage(head.subarray(0, bytesRead));
      if (!kind) throw new CoverRefused(`cover not an image: the bytes are not png, jpeg, gif, webp or svg (declared ${declared})`);
      const claimed = DECLARED[declared];
      if (claimed && claimed !== kind) throw new CoverRefused(`cover not an image: declared ${declared} but the bytes are ${KNOWN[kind].type}`);
      return { path, name: `${baseName}${KNOWN[kind].ext}`, contentType: KNOWN[kind].type, size, cleanup };
    }
  } catch (error) {
    await cleanup();
    throw error;
  }
}
