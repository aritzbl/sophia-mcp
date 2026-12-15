import { open } from 'node:fs/promises';
import { extname } from 'node:path';
import type { AtlassianConfig } from './client.js';
import { downloadFile } from './attachments.js';
import type { PreparedFile } from './attachments.js';
import type { ConfluenceClient } from './confluence.js';
import { imageKind, sniffImage } from './cover.js';
import { ToolInputError } from './sophia.js';

const MAX_LOGO_BYTES = 10 * 1024 * 1024;
const LOGO_TIMEOUT_MS = 30_000;
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg']);

/** A space logo that is not an attachment of the homepage: where to get it. */
export interface RemoteLogo {
  /** `icon.path` as Confluence gave it. */
  path: string;
  /** True when the path has the `/download/attachments/<id>/<name>` shape. */
  known: boolean;
  contentId?: string;
  fileName?: string;
}

/** The path without its query string, cut for a warning (queries can carry tokens). */
export function shownPath(path: string): string {
  return path.split(/[?#]/)[0].slice(0, 120);
}

/**
 * Downloads the space logo with the Confluence credentials, only from the configured site (a foreign host is
 * refused), and checks it is an image (content type and magic bytes), within 10 MB and 30 s. Tries the site
 * path first; when that fails and the path names an attachment, asks the REST API for that attachment and
 * downloads it from there (the API gateway does not serve site paths). The message of a failure is fit for a
 * warning and never holds a query string or credentials.
 */
export async function downloadSpaceLogo(client: ConfluenceClient, atlassian: AtlassianConfig, logo: RemoteLogo): Promise<PreparedFile> {
  const direct = client.siteUrl(logo.path);
  if (!direct) throw new ToolInputError('space logo skipped: its URL is on another host than ATLASSIAN_SITE_URL');
  const limit = { timeoutMs: LOGO_TIMEOUT_MS };
  let file: PreparedFile;
  try {
    file = await downloadFile(direct, MAX_LOGO_BYTES, atlassian, limit);
  } catch (first) {
    if (!logo.contentId || !logo.fileName) throw first;
    let url: string | undefined;
    try {
      const id = await client.attachmentIdByName(logo.contentId, logo.fileName);
      url = id ? client.downloadUrl(logo.contentId, id) : undefined;
    } catch {
      /* keep the first error */
    }
    if (!url) throw first;
    file = await downloadFile(url, MAX_LOGO_BYTES, atlassian, limit);
  }
  try {
    const served = file.contentType;
    if (!served.startsWith('image/') && served !== 'application/octet-stream') {
      throw new ToolInputError(`space logo not an image: ${served.slice(0, 40)}`);
    }
    const handle = await open(file.path, 'r');
    const head = Buffer.alloc(1024);
    const { bytesRead } = await handle.read(head, 0, 1024, 0).finally(() => handle.close());
    const kind = sniffImage(head.subarray(0, bytesRead));
    if (!kind) throw new ToolInputError('space logo not an image: the bytes are not png, jpeg, gif, webp or svg');
    const { type, ext } = imageKind(kind);
    if (served.startsWith('image/') && served !== type && !(kind === 'jpeg' && served.includes('jp'))) {
      throw new ToolInputError(`space logo not an image: declared ${served.slice(0, 40)} but the bytes are ${type}`);
    }
    const given = logo.fileName?.trim();
    const name = given && IMAGE_EXTENSIONS.has(extname(given).toLowerCase()) ? given.slice(0, 120) : `space-logo${ext}`;
    return { ...file, name, contentType: type };
  } catch (error) {
    await file.cleanup();
    throw error;
  }
}
