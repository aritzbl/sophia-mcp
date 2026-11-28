import { createHash } from 'node:crypto';
import { IMPORT_TYPES } from './sophia.js';

/** Fixed namespace of the deterministic ids: never change it, or retries stop matching earlier imports. */
export const IMPORT_NAMESPACE = '5b0c7d3e-2f61-4a8e-9c14-7e3a6d1f0b92';

export type ImportKind = (typeof IMPORT_TYPES)[number];

/** UUIDv5 (SHA-1) of a name in a namespace. */
export function uuidv5(name: string, namespace: string = IMPORT_NAMESPACE): string {
  const hash = createHash('sha1')
    .update(Buffer.from(namespace.replace(/-/g, ''), 'hex'))
    .update(name, 'utf8')
    .digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The Sophia id an imported Confluence object gets: uuidv5("confluence_page:<id>"). */
export const importId = (kind: ImportKind, sourceId: string): string => uuidv5(`${kind}:${sourceId}`);
