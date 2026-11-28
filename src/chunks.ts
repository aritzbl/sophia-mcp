import { ToolInputError } from './sophia.js';
import type { ImportVersion } from './sophia.js';

/** Most versions the API takes per request (IMPORT_VERSIONS_MAX). */
export const VERSIONS_PER_REQUEST = 500;
/** The API refuses requests over IMPORT_REQUEST_MAX_MB (25); stay under it, leaving room for the rest of the body. */
export const REQUEST_BYTES = 20 * 1024 * 1024;

const sizeOf = (version: ImportVersion) => Buffer.byteLength(JSON.stringify(version), 'utf8');

/** Splits versions (kept in order) into requests of at most `maxCount` versions and `maxBytes` bytes. */
export function chunkVersions(
  versions: ImportVersion[],
  maxCount = VERSIONS_PER_REQUEST,
  maxBytes = REQUEST_BYTES,
): ImportVersion[][] {
  const chunks: ImportVersion[][] = [];
  let current: ImportVersion[] = [];
  let bytes = 0;
  for (const version of versions) {
    const size = sizeOf(version);
    if (size > maxBytes) {
      throw new ToolInputError(
        `The version "${version.title}" (${version.authoredAt}) weighs ${Math.round(size / 1024 / 1024)} MB; the API takes requests of up to ${Math.round(maxBytes / 1024 / 1024)} MB. Shorten its body.`,
      );
    }
    if (current.length >= maxCount || bytes + size > maxBytes) {
      chunks.push(current);
      current = [];
      bytes = 0;
    }
    current.push(version);
    bytes += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}
