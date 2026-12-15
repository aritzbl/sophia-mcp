import { parseCoverHosts } from './cover.js';

/** Minimal client for the Sophia REST API, authenticated with a personal API token. */

/** Credentials to read Confluence (read only). They go to that origin and nowhere else. */
export interface AtlassianConfig {
  /** Origin the credentials are sent to: the site (https://example.atlassian.net) or the gateway (https://api.atlassian.com). */
  origin: string;
  email: string;
  apiToken: string;
  /**
   * Path in front of /wiki: empty for a site, `/ex/confluence/<cloudId>` for
   * Atlassian's gateway (scoped tokens). Never shown to the user.
   */
  basePath?: string;
  /** Timeout of each Confluence request, in ms (CONFLUENCE_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Retries after a 429/503 (CONFLUENCE_MAX_RETRIES). */
  maxRetries?: number;
  /** Parallel version-body downloads (CONFLUENCE_CONCURRENCY). */
  concurrency?: number;
}

export interface SophiaConfig {
  /** Base URL of the API, ending in /api. */
  apiUrl: string;
  token: string;
  /** Base of the web app, to build page links (e.g. https://host/sophia). */
  webUrl: string;
  /** Largest file import_attachment accepts, in bytes. */
  maxFileBytes: number;
  atlassian: AtlassianConfig | null;
  /** Hosts a Confluence cover URL may be downloaded from (CONFLUENCE_COVER_URL_HOSTS; default images.unsplash.com). */
  coverHosts: string[];
}

/** An error answered by the API (or the network), with the raw details kept. */
export class SophiaApiError extends Error {
  constructor(
    readonly status: number,
    /** The API message. */
    readonly apiMessage: string,
    /** Machine-readable error code, e.g. PAGE_VERSION_CONFLICT. */
    readonly code?: string,
    /** Values that go with the code. */
    readonly params: Record<string, unknown> = {},
    /** Extra data of the error (e.g. `required` scope, `reason`). */
    readonly details: Record<string, unknown> = {},
    /** Validation issues, as "path: message". */
    readonly issues: string[] = [],
  ) {
    super(`Sophia API ${status}: ${apiMessage}`);
  }
}

/** Status 0: Sophia could not be reached at all. */
export const NETWORK_ERROR = 0;

/** A file could not be PUT to Sophia's file storage (S3). */
export class StorageUploadError extends Error {}

const TIMEOUT_MS = 30_000;
// Files can weigh hundreds of MB.
const UPLOAD_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_MAX_FILE_MB = 100;

/**
 * Reads the environment. SOPHIA_API_URL may be given with or without /api.
 * Returns a list of problems instead of throwing, so the server still starts
 * and the tools can explain what to fix. The messages never include a token.
 */
export function readConfig(
  env: NodeJS.ProcessEnv,
): { config: SophiaConfig; problems: [] } | { config: null; problems: string[] } {
  const problems: string[] = [];
  const rawUrl = env.SOPHIA_API_URL?.trim();
  const token = env.SOPHIA_TOKEN?.trim();
  let apiUrl = '';
  let webUrl = '';
  if (!rawUrl) {
    problems.push(
      'SOPHIA_API_URL is not set (the URL of the Sophia API, e.g. https://sophia.example.com/sophia/api).',
    );
  } else {
    try {
      const url = new URL(rawUrl);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('protocol');
      const path = url.pathname.replace(/\/+$/, '');
      url.pathname = path.endsWith('/api') ? path : `${path}/api`;
      url.search = '';
      url.hash = '';
      apiUrl = url.toString().replace(/\/+$/, '');
      webUrl = webBase(apiUrl);
    } catch {
      problems.push(`SOPHIA_API_URL is not a valid http(s) URL: ${rawUrl}`);
    }
  }
  const rawWeb = env.SOPHIA_WEB_URL?.trim();
  if (rawWeb) {
    try {
      webUrl = new URL(rawWeb).toString().replace(/\/+$/, '');
    } catch {
      problems.push(`SOPHIA_WEB_URL is not a valid URL: ${rawWeb}`);
    }
  }
  if (!token) {
    problems.push(
      'SOPHIA_TOKEN is not set. Create an API token in Sophia ("Conectar con IA" in the sidebar) and set it in the MCP config.',
    );
  } else if (!token.startsWith('sph_')) {
    problems.push('SOPHIA_TOKEN does not look like a Sophia token (they start with "sph_").');
  }

  let maxFileBytes = DEFAULT_MAX_FILE_MB * 1024 * 1024;
  const rawMax = env.SOPHIA_MAX_ATTACHMENT_MB?.trim();
  if (rawMax) {
    const mb = Number(rawMax);
    if (!Number.isFinite(mb) || mb <= 0 || mb > 2048) {
      problems.push('SOPHIA_MAX_ATTACHMENT_MB must be a number of megabytes between 0 and 2048.');
    } else {
      maxFileBytes = Math.floor(mb * 1024 * 1024);
    }
  }

  const site = env.ATLASSIAN_SITE_URL?.trim();
  const email = env.ATLASSIAN_EMAIL?.trim();
  const apiToken = env.ATLASSIAN_API_TOKEN?.trim();
  let atlassian: AtlassianConfig | null = null;
  if (site || email || apiToken) {
    if (!site || !email || !apiToken) {
      problems.push(
        'ATLASSIAN_SITE_URL, ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN go together: set all three (to download Confluence attachments) or none.',
      );
    } else {
      try {
        const url = new URL(site);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('protocol');
        atlassian = {
          origin: url.origin,
          email,
          apiToken,
          basePath: atlassianBasePath(url),
          ...confluenceLimits(env, problems),
        };
      } catch {
        problems.push(`ATLASSIAN_SITE_URL is not a valid URL: ${site}`);
      }
    }
  }
  if (problems.length > 0 || !token) return { config: null, problems };
  return { config: { apiUrl, token, webUrl, maxFileBytes, atlassian, coverHosts: parseCoverHosts(env.CONFLUENCE_COVER_URL_HOSTS) }, problems: [] };
}

/**
 * Atlassian's gateway for scoped tokens is https://api.atlassian.com/ex/confluence/<cloudId>;
 * a site is https://x.atlassian.net, with or without /wiki. Returns the path in front of /wiki.
 */
function atlassianBasePath(url: URL): string {
  const gateway = /^\/ex\/confluence\/[^/]+/.exec(url.pathname);
  return url.hostname === 'api.atlassian.com' && gateway ? gateway[0] : '';
}

function confluenceLimits(env: NodeJS.ProcessEnv, problems: string[]) {
  const read = (name: string, fallback: number, min: number, max: number) => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      problems.push(`${name} must be a whole number between ${min} and ${max}.`);
      return fallback;
    }
    return value;
  };
  return {
    timeoutMs: read('CONFLUENCE_TIMEOUT_MS', 30_000, 1000, 600_000),
    maxRetries: read('CONFLUENCE_MAX_RETRIES', 5, 0, 20),
    concurrency: read('CONFLUENCE_CONCURRENCY', 4, 1, 16),
  };
}

/** https://host/sophia/api → https://host/sophia; https://host/api → https://host/sophia. */
function webBase(apiUrl: string): string {
  const url = new URL(apiUrl);
  let path = url.pathname.replace(/\/api$/, '');
  if (!path.endsWith('/sophia')) path += '/sophia';
  url.pathname = path;
  return url.toString().replace(/\/+$/, '');
}

type Query = Record<string, string | number | boolean | string[] | undefined>;

/** The calls of the Sophia API the tools use. */
export interface SophiaApi {
  get<T>(path: string, query?: Query): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
  put<T>(path: string, body: unknown): Promise<T>;
  putFile(url: string, body: Uint8Array<ArrayBuffer>, headers: Record<string, string>): Promise<void>;
}

export class SophiaClient implements SophiaApi {
  constructor(
    private readonly config: SophiaConfig,
    private readonly userAgent: string,
  ) {}

  get<T>(path: string, query?: Query): Promise<T> {
    return this.request<T>('GET', path, undefined, query);
  }

  post<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>('POST', path, body);
  }

  put<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>('PUT', path, body);
  }

  /**
   * PUTs a file to the presigned storage URL the API signed, with exactly the
   * headers it returned (they are part of the signature). No token: the URL is
   * the permission, and the bucket rejects a second kind of auth.
   */
  async putFile(
    url: string,
    body: Uint8Array<ArrayBuffer>,
    headers: Record<string, string>,
  ): Promise<void> {
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'PUT',
        headers,
        body,
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new StorageUploadError(
        `Could not reach Sophia's file storage (${reason}). Try again; if it keeps failing, the storage may be down.`,
      );
    }
    if (!response.ok) {
      throw new StorageUploadError(
        `Sophia's file storage rejected the upload (HTTP ${response.status}). Try again; if it keeps failing, tell the user.`,
      );
    }
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    query?: Query,
  ): Promise<T> {
    const url = new URL(`${this.config.apiUrl}${path}`);
    for (const [name, value] of Object.entries(query ?? {})) {
      if (value === undefined) continue;
      url.searchParams.set(name, Array.isArray(value) ? value.join(',') : String(value));
    }
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.config.token}`,
          Accept: 'application/json',
          'User-Agent': this.userAgent,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new SophiaApiError(
        NETWORK_ERROR,
        `Could not reach Sophia at ${this.config.apiUrl} (${reason})`,
      );
    }
    const text = await response.text();
    const payload: unknown = text ? safeJson(text) : null;
    if (!response.ok) throw toApiError(response.status, payload, text);
    return payload as T;
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** The API error body: {statusCode, code, message, params?, details?, field?, issues?}. */
export function toApiError(status: number, payload: unknown, text: string): SophiaApiError {
  if (payload && typeof payload === 'object') {
    const body = payload as {
      message?: unknown;
      code?: unknown;
      params?: unknown;
      details?: unknown;
      issues?: { path?: unknown; message?: unknown }[];
    };
    const message = Array.isArray(body.message)
      ? body.message.map(String).join('; ')
      : typeof body.message === 'string'
        ? body.message
        : `HTTP ${status}`;
    const issues = (Array.isArray(body.issues) ? body.issues : []).map((issue) => {
      const path = Array.isArray(issue.path) ? issue.path.join('.') : String(issue.path ?? '');
      return path ? `${path}: ${String(issue.message)}` : String(issue.message);
    });
    return new SophiaApiError(
      status,
      message,
      typeof body.code === 'string' ? body.code : undefined,
      asRecord(body.params),
      asRecord(body.details),
      issues,
    );
  }
  return new SophiaApiError(status, text.slice(0, 200) || `HTTP ${status}`);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
