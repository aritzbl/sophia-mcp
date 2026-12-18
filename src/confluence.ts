import { basicAuth, sendsCredentials } from './attachments.js';
import type { AtlassianConfig } from './client.js';
import { ToolInputError } from './sophia.js';

/**
 * Read-only client for the Confluence Cloud REST API (v2, plus v1 for user
 * names). It only ever sends GET: there is no method to write. Credentials
 * (basic auth) go only to the configured origin; a redirect to anywhere else
 * is followed without them. Neither the cloud id nor the full base is ever
 * printed: errors show the host and the API path only.
 */

const MAX_REDIRECTS = 5;
const MAX_WAIT_MS = 30_000;
const PAGE_LIMIT = 250;

/** A Confluence request failed. Extends ToolInputError so the tools print the message as is. */
export class ConfluenceError extends ToolInputError {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export interface CfSpace {
  id: string;
  key: string;
  name: string;
  /** Id of the space's homepage page; empty when Confluence does not report one. */
  homepageId: string;
}

/** A space with its logo (v2 `include-icon=true`). */
export interface CfSpaceDetail {
  id: string;
  key: string;
  type: string;
  homepageId: string;
  /** Path (or URL) of the space logo; undefined when the space reports none. */
  iconPath?: string;
}

export interface CfVersionRef {
  number: number;
  authorId?: string;
  createdAt?: string;
  message?: string;
}

/** A page or a folder as listed in a space. */
export interface CfNode {
  id: string;
  type: 'page' | 'folder';
  title: string;
  parentId: string | null;
  parentType: string | null;
  authorId?: string;
  createdAt?: string;
  version?: CfVersionRef;
}

export interface CfPageInfo {
  id: string;
  title: string;
  spaceId: string;
  version: CfVersionRef;
  authorId?: string;
  createdAt?: string;
  parentId: string | null;
  parentType: string | null;
  /** `current`, `archived`, `trashed`, `draft`...; undefined when Confluence does not say. */
  status?: string;
  /** The cover of the page as v2 page metadata reports it (`headerImage`), when it does. */
  headerImage?: { fileId?: string; position?: unknown };
}

export interface CfPageVersion {
  title: string;
  /** ADF as a JSON string, or '' when the version has no body. */
  adf: string;
}

export interface CfAttachment {
  id: string;
  title: string;
  mediaType: string;
  fileSize: number;
  fileId: string;
  downloadLink: string;
  createdAt?: string;
  authorId?: string;
  /** `current`, or `archived` for the files of an archived page. */
  status?: string;
}

export interface CfComment {
  id: string;
  kind: 'footer' | 'inline';
  parentId: string | null;
  authorId?: string;
  createdAt?: string;
  adf: string;
  /** Inline comments: the text of the page they were anchored to. */
  selection?: string;
  resolved?: boolean;
}

export interface CfUser {
  accountId: string;
  displayName: string | null;
  email: string | null;
}

type Json = Record<string, unknown>;

const record = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined;
const text = (value: unknown): string => (value === undefined || value === null ? '' : String(value));
/**
 * A date as an ISO string. The v2 folder routes answer `createdAt` as epoch milliseconds (a number), the
 * page routes as an ISO string; both are accepted.
 */
const instant = (value: unknown): string | undefined =>
  str(value) ?? (typeof value === 'number' && Number.isFinite(value) && value > 0 ? new Date(value).toISOString() : undefined);

/** Runs `work` on every item, at most `limit` at a time, keeping the order of the results. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return results;
}

export const TITLE_CACHE_MAX = 5000;
const RETRY_STATUS = new Set([429, 502, 503, 504]);

export class ConfluenceClient {
  /** Origins of the site learned from the API itself (the gateway hides the site host). */
  readonly siteOrigins = new Set<string>();
  private readonly base: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  readonly concurrency: number;

  constructor(
    private readonly config: AtlassianConfig,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
    /** Page titles (null: the page is not there), shared by every client of the process. */
    private readonly titleCache: Map<string, string | null> = new Map(),
  ) {
    this.base = `${config.origin}${config.basePath ?? ''}`;
    this.timeoutMs = config.timeoutMs ?? 30_000;
    this.maxRetries = config.maxRetries ?? 5;
    this.concurrency = config.concurrency ?? 4;
    this.siteOrigins.add(config.origin);
  }

  // ---- generic GET ----

  private url(api: 'v2' | 'v1', path: string, query: Record<string, string | number | undefined> = {}): URL {
    const url = new URL(`${this.base}/wiki/${api === 'v2' ? 'api/v2' : 'rest/api'}${path}`);
    for (const [name, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    return url;
  }

  /** The path of a request without the base (which may carry the cloud id) or the query. */
  private shown(url: URL): string {
    const path = url.pathname.startsWith(this.config.basePath ?? '\0') ? url.pathname.slice((this.config.basePath ?? '').length) : url.pathname;
    return `${url.host}${path}`;
  }

  private async get(first: URL): Promise<Json> {
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await this.fetchFollowing(first);
      } catch (error) {
        // Network errors and timeouts (status 0) are transient: same backoff and cap as 429/503.
        if (error instanceof ConfluenceError && error.status === 0 && attempt < this.maxRetries) {
          await this.sleep(Math.min(1000 * 2 ** attempt, MAX_WAIT_MS));
          continue;
        }
        throw error;
      }
      if (RETRY_STATUS.has(response.status) && attempt < this.maxRetries) {
        await response.body?.cancel();
        await this.sleep(this.waitMs(response, attempt));
        continue;
      }
      const body = await response.text();
      if (!response.ok) throw this.failure(response.status, first);
      try {
        const json = record(JSON.parse(body));
        const base = str(record(json._links).base);
        if (base) {
          try {
            this.siteOrigins.add(new URL(base).origin);
          } catch {
            /* not a URL: ignore */
          }
        }
        return json;
      } catch {
        throw new ConfluenceError(`Confluence answered something that is not JSON for GET ${this.shown(first)}. Check ATLASSIAN_SITE_URL.`, response.status);
      }
    }
  }

  /** One GET, following redirects by hand so credentials never leave the configured origin. */
  private async fetchFollowing(first: URL): Promise<Response> {
    let current = first;
    for (let hop = 0; ; hop++) {
      const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': 'sophia-mcp' };
      if (sendsCredentials(current, this.config)) headers.Authorization = basicAuth(this.config);
      let response: Response;
      try {
        response = await fetch(current, {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new ConfluenceError(
          `Could not reach Confluence at ${current.host} (${reason}). Check ATLASSIAN_SITE_URL and the network, or raise CONFLUENCE_TIMEOUT_MS.`,
          0,
        );
      }
      const location = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel();
        if (hop >= MAX_REDIRECTS) throw new ConfluenceError(`Too many redirects from ${this.shown(first)}.`, response.status);
        current = new URL(location, current);
        if (current.protocol !== 'http:' && current.protocol !== 'https:') {
          throw new ConfluenceError('Confluence redirected to a URL that is not http(s).', response.status);
        }
        continue;
      }
      return response;
    }
  }

  private waitMs(response: Response, attempt: number): number {
    const asked = Number(response.headers.get('retry-after'));
    const backoff = 1000 * 2 ** attempt;
    // Retry-After: 0 still waits the normal backoff.
    const wait = Number.isFinite(asked) && asked > 0 && response.headers.has('retry-after') ? asked * 1000 : backoff;
    return Math.min(wait, MAX_WAIT_MS);
  }

  private failure(status: number, url: URL): ConfluenceError {
    const what = `GET ${this.shown(url)}`;
    switch (status) {
      case 401:
        return new ConfluenceError(
          `Confluence rejected the credentials (401) at ${url.host}. Check ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN (an Atlassian API token, not a password). A scoped token needs the api.atlassian.com gateway URL in ATLASSIAN_SITE_URL.`,
          status,
        );
      case 403:
        return new ConfluenceError(
          `Confluence denied ${what} (403): the token lacks a read scope for this (see the README for the scopes) or the account cannot see it. Do not retry.`,
          status,
        );
      case 404:
        return new ConfluenceError(`Not found in Confluence (404): ${what}. The id may be wrong, deleted, or hidden from this account.`, status);
      case 429:
        return new ConfluenceError(`Confluence is rate limiting this account (429) and ${this.maxRetries} retries were not enough. Wait a few minutes, or lower CONFLUENCE_CONCURRENCY.`, status);
      case 503:
        return new ConfluenceError(`Confluence is not available (503) for ${what}. Try again in a moment.`, status);
      default:
        return new ConfluenceError(`Confluence answered ${status} for ${what}.`, status);
    }
  }

  /** Where `_links.next` points, always on the configured origin (never a link to somewhere else). */
  private next(link: string): URL {
    const url = new URL(link, this.config.origin);
    if (url.origin !== this.config.origin) {
      throw new ConfluenceError(
        `Confluence paginated to another host (${url.host}); refusing to follow it with credentials.`,
        0,
      );
    }
    // Relative links are rooted at the site: put /wiki and the gateway prefix back when missing.
    if (!/^https?:/i.test(link)) {
      const prefix = this.config.basePath ?? '';
      let path =
        url.pathname.startsWith('/wiki/') || url.pathname.startsWith(`${prefix}/wiki/`)
          ? url.pathname
          : `/wiki${url.pathname}`;
      if (prefix && !path.startsWith(`${prefix}/`)) path = `${prefix}${path}`;
      url.pathname = path;
    }
    return url;
  }

  private async list(first: URL): Promise<Json[]> {
    const all: Json[] = [];
    let url: URL | null = first;
    const visited = new Set<string>();
    while (url) {
      if (visited.has(url.href)) {
        throw new ConfluenceError(`Confluence paginated in a loop (the next link repeats ${this.shown(url)}). Stopped to avoid an endless request.`, 0);
      }
      visited.add(url.href);
      const page = await this.get(url);
      all.push(...(Array.isArray(page.results) ? page.results.map(record) : []));
      const next = str(record(page._links).next);
      url = next ? this.next(next) : null;
    }
    return all;
  }

  // ---- spaces and the tree ----

  async space(key: string): Promise<CfSpace> {
    const [found] = await this.list(this.url('v2', '/spaces', { keys: key, limit: 1 }));
    if (!found) throw new ToolInputError(`Confluence space "${key}" was not found, or this account cannot see it. Check the key (it is case sensitive).`);
    return { id: text(found.id), key: text(found.key), name: text(found.name), homepageId: text(found.homepageId) };
  }

  async spacePages(spaceId: string, status: 'current' | 'archived' | 'trashed' = 'current'): Promise<CfNode[]> {
    const rows = await this.list(this.url('v2', `/spaces/${enc(spaceId)}/pages`, { status, limit: PAGE_LIMIT }));
    return rows.map((row) => node(row, 'page'));
  }

  async folder(id: string): Promise<CfNode> {
    return node(await this.get(this.url('v2', `/folders/${enc(id)}`)), 'folder');
  }

  // ---- one page ----

  async page(id: string): Promise<CfPageInfo> {
    const row = await this.get(this.url('v2', `/pages/${enc(id)}`));
    return {
      id: text(row.id),
      title: text(row.title),
      spaceId: text(row.spaceId),
      version: versionRef(row.version),
      authorId: str(row.authorId),
      createdAt: str(row.createdAt),
      parentId: str(row.parentId) ?? null,
      parentType: str(row.parentType) ?? null,
      status: str(row.status),
      headerImage: headerImageOf(row),
    };
  }

  /** The value of one page property (v2), or undefined when the page does not have it. */
  async property(pageId: string, key: string): Promise<unknown> {
    const rows = await this.list(this.url('v2', `/pages/${enc(pageId)}/properties`, { key, limit: 25 }));
    const found = rows.find((row) => row.key === key);
    return found ? found.value : undefined;
  }

  /**
   * The title of a page (undefined when it does not exist). Successes and 404s are cached for the life of the
   * process (at most ${TITLE_CACHE_MAX} entries); any other error is thrown and not cached.
   */
  async pageTitle(id: string): Promise<string | undefined> {
    const known = this.titleCache.get(id);
    if (known !== undefined) return known ?? undefined;
    try {
      const title = str((await this.get(this.url('v2', `/pages/${enc(id)}`))).title);
      this.remember(id, title ?? null);
      return title;
    } catch (error) {
      if (error instanceof ConfluenceError && error.status === 404) {
        this.remember(id, null);
        return undefined;
      }
      throw error;
    }
  }

  /**
   * The current page with exactly this title (case is ignored, as Confluence does) in a space, or undefined when the space
   * or the page is not there. Read only: GET /spaces?keys= and GET /pages?space-id=&title=.
   */
  async findPageByTitle(spaceKey: string, title: string): Promise<{ id: string; title: string; spaceKey: string; url: string } | undefined> {
    let space: CfSpace;
    try {
      space = await this.space(spaceKey);
    } catch (error) {
      if (error instanceof ConfluenceError) throw error;
      return undefined;
    }
    const json = await this.get(this.url('v2', '/pages', { 'space-id': space.id, title, status: 'current', limit: 10 }));
    const rows = Array.isArray(json.results) ? json.results.map(record) : [];
    const found = rows.find((row) => text(row.title).toLowerCase() === title.toLowerCase());
    if (!found) return undefined;
    const id = text(found.id);
    const base = str(record(json._links).base);
    const webui = str(record(found._links).webui);
    const site = [...this.siteOrigins].find((origin) => origin !== this.config.origin) ?? this.config.origin;
    return { id, title: text(found.title), spaceKey: space.key, url: base && webui ? `${base}${webui}` : `${site}/wiki/spaces/${enc(space.key)}/pages/${enc(id)}` };
  }

  private remember(id: string, title: string | null): void {
    if (this.titleCache.size >= TITLE_CACHE_MAX) this.titleCache.delete(this.titleCache.keys().next().value as string);
    this.titleCache.set(id, title);
  }

  /** A space with its logo path. */
  async spaceDetail(spaceId: string): Promise<CfSpaceDetail> {
    const row = await this.get(this.url('v2', `/spaces/${enc(spaceId)}`, { 'include-icon': 'true' }));
    const icon = record(row.icon);
    return {
      id: text(row.id),
      key: text(row.key),
      type: text(row.type),
      homepageId: text(row.homepageId),
      iconPath: str(icon.path) ?? str(icon.apiDownloadLink),
    };
  }

  async spaceKeyOf(spaceId: string): Promise<string> {
    const row = await this.get(this.url('v2', `/spaces/${enc(spaceId)}`));
    return text(row.key);
  }

  /** Every version of a page, oldest first. */
  async versions(pageId: string): Promise<CfVersionRef[]> {
    const rows = await this.list(this.url('v2', `/pages/${enc(pageId)}/versions`, { limit: PAGE_LIMIT }));
    return rows.map(versionRef).sort((a, b) => a.number - b.number);
  }

  /** The title and ADF body of one version (the current one when `version` is left out). */
  async pageVersion(pageId: string, version?: number): Promise<CfPageVersion> {
    const row = await this.get(this.url('v2', `/pages/${enc(pageId)}`, { version, 'body-format': 'atlas_doc_format' }));
    return { title: text(row.title), adf: bodyOf(row.body) };
  }

  /** The labels of a page (name and prefix: global, my or team). */
  async labels(pageId: string): Promise<{ name: string; prefix: string }[]> {
    const rows = await this.list(this.url('v2', `/pages/${enc(pageId)}/labels`, { limit: PAGE_LIMIT }));
    return rows.map((row) => ({ name: text(row.name), prefix: text(row.prefix) })).filter((label) => label.name);
  }

  async attachments(pageId: string): Promise<CfAttachment[]> {
    const rows = await this.list(this.url('v2', `/pages/${enc(pageId)}/attachments`, { limit: PAGE_LIMIT }));
    return rows.map((row) => ({
      id: text(row.id),
      title: text(row.title),
      mediaType: text(row.mediaType) || 'application/octet-stream',
      fileSize: Number(row.fileSize) || 0,
      fileId: text(row.fileId),
      downloadLink: text(row.downloadLink),
      createdAt: instant(row.createdAt) ?? str(record(row.version).createdAt),
      authorId: str(record(row.version).authorId),
      status: str(row.status),
    }));
  }

  /**
   * The URL to download the current file of an attachment, on the configured origin. It is the REST
   * download endpoint (scope `read:attachment:confluence`), not the attachment's `downloadLink`: that one
   * is a site path, which the api.atlassian.com gateway of scoped tokens does not serve. The files of an
   * archived page are `archived` too, and that endpoint answers 404 for them unless it is asked for that status.
   */
  downloadUrl(pageId: string, attachmentId: string, status?: string): string {
    const url = `${this.base}/wiki/rest/api/content/${enc(pageId)}/child/attachment/${enc(attachmentId)}/download`;
    return status === 'archived' ? `${url}?status=archived` : url;
  }

  /**
   * A site path or URL (the space logo path) as a download URL on the configured origin, with /wiki and the
   * gateway prefix put back when missing. An absolute URL is accepted only on the configured origin or a site
   * origin learned from the API; any other host gives undefined. The URL never carries credentials.
   */
  siteUrl(raw: string): string | undefined {
    let url: URL;
    try {
      url = new URL(raw, this.config.origin);
    } catch {
      return undefined;
    }
    if (url.username || url.password) return undefined;
    if (url.origin !== this.config.origin && !this.siteOrigins.has(url.origin)) return undefined;
    const prefix = this.config.basePath ?? '';
    let path = prefix && url.pathname.startsWith(`${prefix}/`) ? url.pathname.slice(prefix.length) : url.pathname;
    if (!path.startsWith('/wiki/')) path = `/wiki${path}`;
    return `${this.config.origin}${prefix}${path}${url.search}`;
  }

  /** The id of the attachment of a content with this file name (REST v1), or undefined. */
  async attachmentIdByName(contentId: string, fileName: string): Promise<string | undefined> {
    const rows = await this.list(new URL(`${this.base}/wiki/rest/api/content/${enc(contentId)}/child/attachment?filename=${encodeURIComponent(fileName)}&limit=1`));
    return str(rows[0]?.id);
  }

  /** Footer comments with all their replies (children, recursively), oldest first within a thread. */
  async footerComments(pageId: string): Promise<CfComment[]> {
    const roots = await this.list(this.url('v2', `/pages/${enc(pageId)}/footer-comments`, { 'body-format': 'atlas_doc_format', limit: PAGE_LIMIT }));
    return this.withReplies(roots, 'footer');
  }

  /** Inline comments, open and resolved, with their replies. */
  async inlineComments(pageId: string): Promise<CfComment[]> {
    const roots = await this.list(
      this.url('v2', `/pages/${enc(pageId)}/inline-comments`, {
        'body-format': 'atlas_doc_format',
        'resolution-status': 'open,reopened,resolved,dangling',
        limit: PAGE_LIMIT,
      }),
    );
    return this.withReplies(roots, 'inline');
  }

  private async withReplies(roots: Json[], kind: 'footer' | 'inline'): Promise<CfComment[]> {
    const out: CfComment[] = [];
    const seen = new Set<string>();
    const visit = async (row: Json, parentId: string | null, depth: number) => {
      const id = text(row.id);
      if (!id || seen.has(id)) return;
      seen.add(id);
      out.push(comment(row, kind, parentId));
      if (depth > 50) return;
      const children = await this.list(
        this.url('v2', `/${kind}-comments/${enc(id)}/children`, { 'body-format': 'atlas_doc_format', limit: PAGE_LIMIT }),
      );
      for (const child of children) await visit(child, id, depth + 1);
    };
    for (const root of roots) await visit(root, str(root.parentCommentId) ?? null, 0);
    return out;
  }

  /** Display name and (when the profile shows it) email. Null name when the account cannot be read. */
  async user(accountId: string): Promise<CfUser> {
    try {
      const row = await this.get(this.url('v1', '/user', { accountId }));
      return {
        accountId,
        displayName: str(row.displayName) ?? str(row.publicName) ?? null,
        email: str(row.email) ?? null,
      };
    } catch (error) {
      if (error instanceof ConfluenceError && [400, 403, 404].includes(error.status)) {
        return { accountId, displayName: null, email: null };
      }
      throw error;
    }
  }
}

const enc = encodeURIComponent;

function headerImageOf(row: Json): CfPageInfo['headerImage'] {
  const header = record(row.headerImage);
  if (Object.keys(header).length === 0) return undefined;
  return { fileId: str(header.fileId) ?? str(header.id), position: header.position };
}

function versionRef(value: unknown): CfVersionRef {
  const row = record(value);
  return { number: Number(row.number) || 0, authorId: str(row.authorId), createdAt: str(row.createdAt), message: str(row.message) };
}

function node(row: Json, type: 'page' | 'folder'): CfNode {
  return {
    id: text(row.id),
    type,
    title: text(row.title),
    parentId: str(row.parentId) ?? null,
    parentType: str(row.parentType) ?? null,
    authorId: str(row.authorId) ?? str(record(row.version).authorId),
    createdAt: instant(row.createdAt) ?? str(record(row.version).createdAt),
    version: row.version ? versionRef(row.version) : undefined,
  };
}

/** The ADF JSON string of a `body` object (representation atlas_doc_format). */
function bodyOf(body: unknown): string {
  const value = record(record(body).atlas_doc_format).value;
  return typeof value === 'string' ? value : value && typeof value === 'object' ? JSON.stringify(value) : '';
}

function comment(row: Json, kind: 'footer' | 'inline', parentId: string | null): CfComment {
  const version = record(row.version);
  const props = record(row.properties);
  const status = str(row.resolutionStatus);
  return {
    id: text(row.id),
    kind,
    parentId,
    authorId: str(version.authorId) ?? str(row.authorId),
    createdAt: str(row.createdAt) ?? str(version.createdAt),
    adf: bodyOf(row.body),
    selection: kind === 'inline' ? str(props.inlineOriginalSelection) : undefined,
    resolved: kind === 'inline' ? status === 'resolved' : undefined,
  };
}
