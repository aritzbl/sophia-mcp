import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import type { AtlassianConfig, SophiaApi } from './client.js';
import { Sophia, ToolInputError } from './sophia.js';
import type { Attachment, ImportAttachmentInput, Reservation } from './sophia.js';

/**
 * Files in pages. Sophia stores each one as an attachment of a page (reserve →
 * PUT to the presigned URL → complete) and a body shows it with
 * `![name](attachment:<uuid>)`. The server decides which types it takes
 * (ATTACHMENT_ALLOWED_TYPES) and answers the list when it refuses one.
 */

/** Content types by extension, for local files and URLs that do not say. */
export const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.zip': 'application/zip',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
};

const MAX_TOKEN_NAME_LENGTH = 80;
const MAX_REDIRECTS = 5;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const MB = 1024 * 1024;

/** The token for a file, with a name Sophia's pattern accepts. */
export function attachmentToken(id: string, name: string): string {
  const hint = name
    .replace(/[[\]()\\\r\n]/g, '')
    .trim()
    .slice(0, MAX_TOKEN_NAME_LENGTH);
  return `![${hint}](attachment:${id})`;
}

/** A path as given: absolute, `~/…`, a `file://` URL or relative to the server's folder. */
export function absolutePath(given: string): string {
  const path = given.trim();
  if (/^file:\/\//i.test(path)) return fileURLToPath(path);
  if (path === '~' || path.startsWith('~/') || path.startsWith('~\\')) {
    return join(homedir(), path.slice(1));
  }
  return isAbsolute(path) ? path : resolve(path);
}

/** A file on disk, ready to be reserved and uploaded. */
export interface PreparedFile {
  path: string;
  name: string;
  contentType: string;
  size: number;
  /** Removes the temporary copy of a download; nothing for a local file. */
  cleanup(): Promise<void>;
}

const megabytes = (bytes: number) =>
  bytes < MB ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${Math.round((bytes / MB) * 10) / 10} MB`;

const typeOf = (name: string) => CONTENT_TYPES[extname(name).toLowerCase()];

/** Checks that a local path is a non-empty file within the size cap. Reads nothing yet. */
export async function localFile(
  given: string,
  maxBytes: number,
  overrides: { fileName?: string; contentType?: string } = {},
): Promise<PreparedFile> {
  const path = absolutePath(given);
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) {
    throw new ToolInputError(
      `File not found: ${path}. Give the absolute path of a file on the machine running the Sophia MCP server.`,
    );
  }
  const name = overrides.fileName?.trim() || basename(path);
  if (info.size === 0) throw new ToolInputError(`"${name}" is empty.`);
  if (info.size > maxBytes) {
    throw new ToolInputError(
      `"${name}" weighs ${megabytes(info.size)}; this server takes files up to ${megabytes(maxBytes)} (SOPHIA_MAX_ATTACHMENT_MB).`,
    );
  }
  return {
    path,
    name,
    contentType: overrides.contentType?.trim().toLowerCase() || typeOf(name) || 'application/octet-stream',
    size: info.size,
    cleanup: async () => undefined,
  };
}

/** The URL without query or fragment: safe to show (queries can carry tokens). */
function shown(url: URL): string {
  // The gateway path carries the site's cloud id: never print it.
  return `${url.origin}${url.pathname.replace(/^\/ex\/confluence\/[^/]+/, '')}`;
}

const isLocalHost = (url: URL) => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);

/** Basic auth goes only to the configured Atlassian origin, and only over https (or to a local test server). */
export function sendsCredentials(url: URL, atlassian: AtlassianConfig | null): atlassian is AtlassianConfig {
  return (
    atlassian !== null &&
    url.origin === atlassian.origin &&
    (url.protocol === 'https:' || isLocalHost(url))
  );
}

/** The Authorization header value for the Atlassian credentials. */
export function basicAuth(atlassian: AtlassianConfig): string {
  return `Basic ${Buffer.from(`${atlassian.email}:${atlassian.apiToken}`).toString('base64')}`;
}

/** The file name of a Content-Disposition header, if it has one. */
function dispositionName(header: string | null): string | undefined {
  if (!header) return undefined;
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim());
    } catch {
      /* fall through */
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/.exec(header);
  return plain?.[1].trim();
}

function urlName(url: URL): string | undefined {
  const last = url.pathname.split('/').filter(Boolean).pop();
  if (!last) return undefined;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

/**
 * Downloads a URL to a temporary file, never holding it in memory, and stops
 * at the size cap. Redirects are followed by hand: the Confluence credentials
 * (basic auth) go only to requests whose origin is ATLASSIAN_SITE_URL, so a
 * redirect to a CDN or anywhere else is fetched without them. Never sends the
 * Sophia token.
 */
export async function downloadFile(
  rawUrl: string,
  maxBytes: number,
  atlassian: AtlassianConfig | null,
  overrides: { fileName?: string; contentType?: string; timeoutMs?: number } = {},
): Promise<PreparedFile> {
  let current: URL;
  try {
    current = new URL(rawUrl);
  } catch {
    throw new ToolInputError('The url is not a valid URL.');
  }
  if (current.protocol !== 'http:' && current.protocol !== 'https:') {
    throw new ToolInputError('Only http(s) URLs can be downloaded.');
  }
  const dir = await mkdtemp(join(tmpdir(), 'sophia-mcp-'));
  const cleanup = () => rm(dir, { recursive: true, force: true });
  try {
    const deadline = AbortSignal.timeout(overrides.timeoutMs ?? DOWNLOAD_TIMEOUT_MS);
    for (let hop = 0; ; hop++) {
      const headers: Record<string, string> = { 'User-Agent': 'sophia-mcp', Accept: '*/*' };
      const withAuth = sendsCredentials(current, atlassian);
      if (withAuth) headers.Authorization = basicAuth(atlassian);
      let response: Response;
      try {
        response = await fetch(current, { headers, redirect: 'manual', signal: deadline });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new ToolInputError(`Could not download ${shown(current)} (${reason}).`);
      }
      const location = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel();
        if (hop >= MAX_REDIRECTS) {
          throw new ToolInputError(`Too many redirects downloading ${shown(current)}.`);
        }
        current = new URL(location, current);
        if (current.protocol !== 'http:' && current.protocol !== 'https:') {
          throw new ToolInputError('The download redirected to a URL that is not http(s).');
        }
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new ToolInputError(downloadFailure(response.status, current, atlassian, withAuth));
      }
      return await save(response, current, dir, cleanup, maxBytes, overrides);
    }
  } catch (error) {
    await cleanup();
    throw error;
  }
}

function downloadFailure(
  status: number,
  url: URL,
  atlassian: AtlassianConfig | null,
  authenticated: boolean,
): string {
  const base = `Could not download ${shown(url)} (HTTP ${status}).`;
  if (status !== 401 && status !== 403 && status !== 404) return base;
  if (authenticated) {
    return `${base} Check ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN (an Atlassian API token, not a password) and that the account can see the attachment.`;
  }
  if (!atlassian) {
    return `${base} It needs authentication: set ATLASSIAN_SITE_URL, ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN to download from Confluence.`;
  }
  return `${base} Credentials are only sent to ${atlassian.origin}; this URL is on another host, so it was fetched without them.`;
}

async function save(
  response: Response,
  url: URL,
  dir: string,
  cleanup: () => Promise<void>,
  maxBytes: number,
  overrides: { fileName?: string; contentType?: string },
): Promise<PreparedFile> {
  const tooBig = () =>
    new ToolInputError(
      `${shown(url)} is larger than ${megabytes(maxBytes)}; this server takes files up to that size (SOPHIA_MAX_ATTACHMENT_MB). Skip it or raise the limit.`,
    );
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw tooBig();
  }
  if (!response.body) throw new ToolInputError(`${shown(url)} answered without a body.`);
  const path = join(dir, 'download');
  let size = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      done(size > maxBytes ? tooBig() : null, chunk);
    },
  });
  try {
    await pipeline(
      Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
      counter,
      createWriteStream(path),
    );
  } catch (error) {
    if (error instanceof ToolInputError) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new ToolInputError(`The download of ${shown(url)} failed midway (${reason}).`);
  }
  if (size === 0) throw new ToolInputError(`${shown(url)} answered an empty file.`);
  const name =
    overrides.fileName?.trim() ||
    dispositionName(response.headers.get('content-disposition')) ||
    urlName(url) ||
    'file';
  const served = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const contentType =
    overrides.contentType?.trim().toLowerCase() ||
    (served && served !== 'application/octet-stream' ? served : undefined) ||
    typeOf(name) ||
    'application/octet-stream';
  return { path, name, contentType, size, cleanup };
}

/**
 * PUTs the file to the presigned target with exactly the headers the API
 * signed, then completes the attachment. `complete` is the route to confirm.
 */
async function send(
  api: Pick<SophiaApi, 'putFile'>,
  reservation: Reservation,
  file: PreparedFile,
  complete: () => Promise<unknown>,
): Promise<void> {
  const bytes = await readFile(file.path);
  await api.putFile(reservation.upload.url, bytes, reservation.upload.headers ?? {});
  await complete();
}

/** upload_attachment: a local file onto a page. Returns the attachment and the token to paste. */
export async function uploadLocalFile(
  sophia: Sophia,
  pageId: string,
  given: string,
  maxBytes: number,
): Promise<{ attachment: Attachment; token: string }> {
  const file = await localFile(given, maxBytes);
  const reservation = await sophia.reserveAttachment(pageId, {
    fileName: file.name,
    contentType: file.contentType,
    sizeBytes: file.size,
  });
  await send(sophia.api, reservation, file, () => sophia.completeAttachment(reservation.attachment.id));
  const { attachment } = reservation;
  return { attachment, token: attachmentToken(attachment.id, attachment.fileName) };
}

export interface ImportAttachmentArgs {
  pageId: string;
  /** Chosen by the importer; defaults to importId('confluence_attachment', sourceId) in the tool. */
  id: string;
  sourceId: string;
  path?: string;
  url?: string;
  fileName?: string;
  contentType?: string;
  uploadedByUserId: string;
  createdAt: string;
}

/**
 * import_attachment: the importer already chose `id` and wrote it in the body.
 * Gets the file (local, or downloaded to a temp file), reserves it with that
 * id and the real size (the API only signs the PUT), PUTs it and completes it
 * with the same body plus pageId, which is what creates the attachment.
 * Idempotent by sourceId: an already imported file answers created=false with
 * no upload, and nothing is sent to storage.
 */
export async function importAttachment(
  sophia: Sophia,
  limits: { maxFileBytes: number; atlassian: AtlassianConfig | null },
  args: ImportAttachmentArgs,
): Promise<{ attachment: Attachment; created: boolean; uploaded: boolean; token: string }> {
  if (!args.path === !args.url) {
    throw new ToolInputError('Give exactly one of path (a local file) or url (a file to download).');
  }
  const overrides = { fileName: args.fileName, contentType: args.contentType };
  const file = args.path
    ? await localFile(args.path, limits.maxFileBytes, overrides)
    : await downloadFile(args.url as string, limits.maxFileBytes, limits.atlassian, overrides);
  try {
    const input: ImportAttachmentInput = {
      id: args.id,
      sourceId: args.sourceId,
      fileName: file.name,
      contentType: file.contentType,
      sizeBytes: file.size,
      uploadedByUserId: args.uploadedByUserId,
      createdAt: args.createdAt,
    };
    const reservation = await sophia.importReserveAttachment(args.pageId, input);
    if (!reservation.created || !reservation.upload) {
      // Already imported from this source: nothing to upload.
      const { attachment } = reservation;
      return { attachment, created: false, uploaded: false, token: attachmentToken(attachment.id, attachment.fileName) };
    }
    const bytes = await readFile(file.path);
    await sophia.api.putFile(reservation.upload.url, bytes, reservation.upload.headers ?? {});
    // complete takes the same body as the reservation, plus the page
    const done = await sophia.importCompleteAttachment(args.pageId, input);
    const { attachment } = done;
    return {
      attachment,
      created: done.created,
      uploaded: true,
      token: attachmentToken(attachment.id, attachment.fileName),
    };
  } finally {
    await file.cleanup();
  }
}
