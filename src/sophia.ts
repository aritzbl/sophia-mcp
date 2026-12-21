import type { SophiaApi } from './client.js';
import { labelNamesOf } from './labels.js';

/** A tool was called with something that cannot work (not an API failure). */
export class ToolInputError extends Error {}

export const SPACE_ROLES = ['viewer', 'editor', 'admin'] as const;
export const IMPORT_TYPES = [
  'confluence_page',
  'confluence_space',
  'confluence_comment',
  'confluence_attachment',
] as const;

export interface PersonRef {
  id: string;
  displayName: string;
}

export interface Me {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  displayName: string;
  role: string;
  permissions?: string[];
}

export interface Space {
  id: string;
  key: string;
  name: string;
  description: string;
  kanbioProjectId?: string | null;
  archivedAt: string | null;
  myRole: string | null;
  /** null while the space is locked. */
  memberCount: number | null;
  /** The space is protected: members unlock it with a code sent by email. */
  protected?: boolean;
  /** Protected and not unlocked by this token: only the name is shown. */
  locked?: boolean;
  /** Whether tokens may unlock it (only when protected). */
  mcpAccessAllowed?: boolean;
  /** When the current unlock ends (null when none). */
  unlockExpiresAt?: string | null;
}

export interface TreeNode {
  id: string;
  parentPageId: string | null;
  title: string;
  position: number;
  updatedAt: string;
}

export interface Page {
  id: string;
  space: { id: string; key: string; name: string };
  parentPageId: string | null;
  title: string;
  body: string;
  version: number;
  createdBy: PersonRef;
  updatedBy: PersonRef;
  createdAt: string;
  updatedAt: string;
  trashedAt: string | null;
  /** Set when the page is archived (read-only); null when it is not. APIs that predate archiving omit it. */
  archived?: { at: string; by: PersonRef } | null;
  breadcrumbs: { id: string; title: string }[];
  myRole: string | null;
}

export interface VersionSummary {
  version: number;
  title: string;
  author: PersonRef;
  authoredAt: string;
  current: boolean;
}

export interface VersionDetail {
  version: number;
  title: string;
  body: string;
  author: PersonRef;
  authoredAt: string;
}

export interface SearchResult {
  pageId: string;
  title: string;
  space: { key: string; name: string };
  snippet: string;
  updatedAt: string;
  /** Only present when the API knows archiving; archived hits come only with includeArchived. */
  archived?: boolean;
}

/** One row of the archive list of a space. */
export interface PageArchiveItem {
  id: string;
  parentPageId: string | null;
  title: string;
  archivedAt: string;
  archivedBy: PersonRef;
}

/** What the import route answers when it archives a page. */
export interface ImportArchived {
  archived: { at: string; byUserId: string };
  changed: boolean;
}

export interface RecentResult {
  pageId: string;
  title: string;
  space: { key: string; name: string };
  updatedAt: string;
}

export interface Comment {
  id: string;
  pageId: string;
  parentCommentId: string | null;
  author: PersonRef;
  body: string | null;
  createdAt: string;
  editedAt: string | null;
  deleted: boolean;
}

export interface Attachment {
  id: string;
  pageId: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  status: 'pending' | 'ready';
  uploadedBy: PersonRef;
  createdAt: string;
}

/** What the API answers to a reservation: the row and the signed PUT. */
export interface Reservation {
  attachment: Attachment;
  upload: { url: string; method: 'PUT'; headers: Record<string, string>; expiresAt?: string };
  created?: boolean;
}

export interface ImportUser {
  id: string;
  email: string;
  displayName: string;
  deactivated: boolean;
}

export interface ImportVersion {
  title: string;
  body: string;
  authorUserId: string;
  authoredAt: string;
}

export interface ImportPageInput {
  id: string;
  sourceId: string;
  parentPageId?: string | null;
  position?: number;
  createdByUserId: string;
  createdAt: string;
  versions: ImportVersion[];
  trashed?: { at: string; byUserId: string };
}

export interface ImportAttachmentInput {
  id: string;
  sourceId: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  uploadedByUserId: string;
  createdAt: string;
}

export interface ImportCommentInput {
  sourceId: string;
  parentCommentId?: string;
  body: string;
  authorUserId: string;
  createdAt: string;
  editedAt?: string;
}

/** One call per Sophia API route the tools use. */
export class Sophia {
  constructor(
    readonly api: SophiaApi,
    /** Base of the web app, to build page links. */
    readonly webUrl: string,
  ) {}

  pageUrl(spaceKey: string, pageId: string): string {
    return `${this.webUrl}${pagePath(spaceKey, pageId).replace(/^\/sophia/, '')}`;
  }

  me() {
    return this.api.get<Me>('/users/me');
  }

  spaces(search: string | undefined, archived: 'false' | 'true' | 'all') {
    return this.api.get<Space[]>('/spaces', { search, archived });
  }

  tree(spaceKey: string) {
    return this.api.get<TreeNode[]>(`/spaces/${enc(spaceKey)}/tree`);
  }

  page(id: string) {
    return this.api.get<Page>(`/pages/${enc(id)}`);
  }

  versions(id: string) {
    return this.api.get<VersionSummary[]>(`/pages/${enc(id)}/versions`);
  }

  version(id: string, version: number) {
    return this.api.get<VersionDetail>(`/pages/${enc(id)}/versions/${version}`);
  }

  search(q: string, spaceKey: string | undefined, limit: number, includeArchived = false) {
    return this.api.get<SearchResult[]>('/search', {
      q,
      spaceKey,
      limit,
      ...(includeArchived ? { includeArchived: true } : {}),
    });
  }

  /** Archives a page (editor role). With children: the page and its live descendants; without: its children move up one level. */
  archivePage(id: string, withChildren: boolean) {
    return this.api.post<Page>(`/pages/${enc(id)}/archive`, { withChildren });
  }

  /** Moves a page (and its subtree) inside its space or, with spaceKey, to another space. Position past the last sibling puts it last. */
  movePage(id: string, body: { parentPageId: string | null; position: number; spaceKey?: string }) {
    return this.api.post<Page>(`/pages/${enc(id)}/move`, body);
  }

  /** Unarchives a page (editor role), with its archived descendants or alone. */
  unarchivePage(id: string, withChildren: boolean) {
    return this.api.post<Page>(`/pages/${enc(id)}/unarchive`, { withChildren });
  }

  /** The archived pages of a space (not the ones in the trash), newest first. */
  archivedPages(spaceKey: string) {
    return this.api.get<PageArchiveItem[]>(`/spaces/${enc(spaceKey)}/archive`);
  }

  recent(limit: number) {
    return this.api.get<RecentResult[]>('/pages/recent', { limit });
  }

  createPage(spaceKey: string, input: { parentPageId?: string; title: string; body?: string }) {
    return this.api.post<Page>(`/spaces/${enc(spaceKey)}/pages`, input);
  }

  savePage(id: string, input: { title: string; body: string; version: number }) {
    return this.api.put<Page>(`/pages/${enc(id)}`, input);
  }

  /** The labels of a page (they follow read access to it). */
  async pageLabels(pageId: string): Promise<string[]> {
    return labelNamesOf(await this.api.get<unknown>(`/pages/${enc(pageId)}/labels`));
  }

  /** Replaces the whole label set of a page (editor role). Answers the saved set. */
  async setPageLabels(pageId: string, labels: string[]): Promise<string[]> {
    return labelNamesOf(await this.api.put<unknown>(`/pages/${enc(pageId)}/labels`, { labels }));
  }

  comments(pageId: string) {
    return this.api.get<Comment[]>(`/pages/${enc(pageId)}/comments`);
  }

  addComment(pageId: string, input: { body: string; parentCommentId?: string }) {
    return this.api.post<Comment>(`/pages/${enc(pageId)}/comments`, input);
  }

  attachments(pageId: string) {
    return this.api.get<Attachment[]>(`/pages/${enc(pageId)}/attachments`);
  }

  reserveAttachment(
    pageId: string,
    input: { fileName: string; contentType: string; sizeBytes: number },
  ) {
    return this.api.post<Reservation>(`/pages/${enc(pageId)}/attachments`, input);
  }

  completeAttachment(id: string) {
    return this.api.post<Attachment>(`/attachments/${enc(id)}/complete`, {});
  }

  // ---- Import (import:write, global admin) ----

  importUsers(search: string | undefined) {
    return this.api.get<ImportUser[]>('/import/users', { search });
  }

  importEnsureUser(input: {
    email: string;
    firstName: string;
    lastName: string;
    displayName?: string;
    deactivated: boolean;
  }) {
    return this.api.post<{ user: ImportUser; created: boolean }>('/import/users', input);
  }

  importSpace(input: {
    sourceId: string;
    key: string;
    name: string;
    description?: string;
    createdByUserId: string;
    createdAt?: string;
  }) {
    return this.api.post<{ space: Space; created: boolean }>('/import/spaces', input);
  }

  importMember(spaceKey: string, userId: string, role: string) {
    return this.api.put<{ created: boolean }>(
      `/import/spaces/${enc(spaceKey)}/members/${enc(userId)}`,
      { role },
    );
  }

  importPage(spaceKey: string, input: ImportPageInput) {
    return this.api.post<{ page: { id: string; version: number }; created: boolean }>(
      `/import/spaces/${enc(spaceKey)}/pages`,
      input,
    );
  }

  importVersions(pageId: string, versions: ImportVersion[]) {
    return this.api.post<{ page: { id: string; version: number } }>(
      `/import/pages/${enc(pageId)}/versions`,
      { versions },
    );
  }

  /** Signs the PUT (nothing is inserted yet); an already imported source answers upload: null. */
  importReserveAttachment(pageId: string, input: ImportAttachmentInput) {
    return this.api.post<{
      attachment: Attachment;
      upload: Reservation['upload'] | null;
      created: boolean;
    }>(`/import/pages/${enc(pageId)}/attachments`, input);
  }

  /** The reserve body plus pageId (and body.id must equal the route id): creates the attachment, ready. */
  importCompleteAttachment(pageId: string, input: ImportAttachmentInput) {
    return this.api.post<{ attachment: Attachment; created: boolean }>(
      `/import/attachments/${enc(input.id)}/complete`,
      { ...input, pageId },
    );
  }

  importComment(pageId: string, input: ImportCommentInput) {
    return this.api.post<{ comment: Comment; created: boolean }>(
      `/import/pages/${enc(pageId)}/comments`,
      input,
    );
  }

  importMap(type: string, sourceIds: string[]) {
    return this.api.get<{ sourceId: string; entityId: string }[]>('/import/map', {
      type,
      sourceIds,
    });
  }

  /** Sets the page cover (an image attachment of the page) and its vertical position, 0-100. Idempotent. */
  importSetCover(pageId: string, attachmentId: string, position: number) {
    return this.api.put<unknown>(`/import/pages/${enc(pageId)}/cover`, { attachmentId, position });
  }

  /** Sets the page icon (an image attachment of the page). Idempotent. */
  importSetIcon(pageId: string, attachmentId: string) {
    return this.api.put<unknown>(`/import/pages/${enc(pageId)}/icon`, { attachmentId });
  }

  /** Replaces the labels of an imported page. Idempotent (same set, same result); a 404 means the API predates labels. */
  importSetLabels(pageId: string, labels: string[]) {
    return this.api.put<unknown>(`/import/pages/${enc(pageId)}/labels`, { labels });
  }

  /** Archives one imported page (only that page). Idempotent: an archived page answers what it has, changed: false. */
  importArchive(pageId: string, archivedByUserId: string, archivedAt: string) {
    return this.api.put<ImportArchived>(`/import/pages/${enc(pageId)}/archive`, { archivedByUserId, archivedAt });
  }

  /**
   * Replaces the title and body of EVERY version of an imported page (oldest first, one entry per version, the current one
   * last), keeping authors, dates and everything else. Only for pages that came from the import and were never saved in
   * Sophia (IMPORT_PAGE_NOT_RECONVERTIBLE, 409, says which of the two is not true). Idempotent.
   */
  importReconvertBodies(pageId: string, versions: { title: string; body: string }[]) {
    return this.api.put<{ page: { id: string; version: number }; changedVersions: number[] }>(`/import/pages/${enc(pageId)}/bodies`, { versions });
  }

  /** Deletes an imported page and its whole subtree (only when all of it came from the import). */
  importPurge(pageId: string) {
    return this.api.post<{ pages: number; versions: number; comments: number; attachments: number }>(
      `/import/pages/${enc(pageId)}/purge`,
      {},
    );
  }

  importCheck(pageId: string) {
    return this.api.get<{ missingAttachments: string[] }>(`/import/pages/${enc(pageId)}/check`);
  }
}

const enc = encodeURIComponent;

/** The site path of a page, as written inside bodies. */
export const pagePath = (spaceKey: string, pageId: string) =>
  `/sophia/spaces/${spaceKey}/pages/${pageId}`;
