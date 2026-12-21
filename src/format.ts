import { attachmentToken } from './attachments.js';
import type {
  Attachment,
  Comment,
  PageArchiveItem,
  RecentResult,
  SearchResult,
  Space,
  TreeNode,
  VersionSummary,
} from './sophia.js';
import { pagePath } from './sophia.js';

/** Most characters of any answer that is not a page body. */
export const MAX_OUTPUT_CHARS = 20_000;

/** Cuts a text to `max` characters and says so, so the AI knows it is incomplete. */
export function cap(text: string, max = MAX_OUTPUT_CHARS, hint = 'narrow the request'): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n… (output cut at ${max} characters; ${hint})`;
}

export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** "2026-11-04 10:15" (UTC), the minute is enough. */
export function when(iso: string | null | undefined): string {
  return iso ? iso.slice(0, 16).replace('T', ' ') : '?';
}

export function spaceLine(space: Space): string {
  const archived = space.archivedAt ? ' · ARCHIVED' : '';
  if (space.locked) {
    return `${space.key} · ${space.name} · PROTECTED · LOCKED: only the name is visible; the content needs the user to unlock it in the browser with a code sent to their email${archived}`;
  }
  const role = space.myRole ? `your role: ${space.myRole}` : 'not a member';
  const protectedMark = space.protected ? ' · PROTECTED · unlocked' : '';
  const members = space.memberCount === null || space.memberCount === undefined ? '' : ` · ${space.memberCount} members`;
  const description = space.description ? ` — ${truncate(oneLine(space.description), 120)}` : '';
  return `${space.key} · ${space.name} · ${role}${members}${protectedMark}${archived}${description}`;
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** The page tree as an indented list: title and id, in the order of the web sidebar. */
export function treeLines(nodes: TreeNode[], rootId?: string): string[] {
  const children = new Map<string | null, TreeNode[]>();
  for (const node of nodes) {
    const list = children.get(node.parentPageId) ?? [];
    list.push(node);
    children.set(node.parentPageId, list);
  }
  for (const list of children.values()) list.sort((a, b) => a.position - b.position);
  const lines: string[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const node of children.get(parent) ?? []) {
      lines.push(`${'  '.repeat(depth)}- ${node.title} (${node.id})`);
      walk(node.id, depth + 1);
    }
  };
  if (rootId) {
    const root = nodes.find((node) => node.id === rootId);
    if (!root) return [];
    lines.push(`- ${root.title} (${root.id})`);
    walk(rootId, 1);
  } else {
    walk(null, 0);
  }
  return lines;
}

export function searchLine(result: SearchResult): string {
  const snippet = result.snippet ? ` — ${truncate(oneLine(result.snippet), 160)}` : '';
  const archived = result.archived ? ' · ARCHIVED' : '';
  return `${result.title} · ${result.space.key} · ${result.pageId} · ${when(result.updatedAt)}${archived}${snippet}`;
}

/** "title · page id · parent · archived date by person". */
export function archiveLine(item: PageArchiveItem): string {
  return `${truncate(item.title, 120)} · ${item.id} · parent ${item.parentPageId ?? 'none (root)'} · archived ${when(item.archivedAt)} UTC by ${item.archivedBy.displayName}`;
}

export function recentLine(result: RecentResult): string {
  return `${result.title} · ${result.space.key} · ${result.pageId} · ${when(result.updatedAt)}`;
}

export function versionLine(version: VersionSummary): string {
  return `v${version.version}${version.current ? ' (current)' : ''} · ${when(version.authoredAt)} · ${version.author.displayName} · ${truncate(version.title, 80)}`;
}

/** Threads: a comment, then its replies indented, oldest first. */
export function commentLines(comments: Comment[]): string[] {
  const replies = new Map<string, Comment[]>();
  const roots: Comment[] = [];
  for (const comment of comments) {
    if (comment.parentCommentId) {
      const list = replies.get(comment.parentCommentId) ?? [];
      list.push(comment);
      replies.set(comment.parentCommentId, list);
    } else {
      roots.push(comment);
    }
  }
  const byDate = (a: Comment, b: Comment) => a.createdAt.localeCompare(b.createdAt);
  const lines: string[] = [];
  for (const root of roots.sort(byDate)) {
    lines.push(commentLine(root, ''));
    for (const reply of (replies.get(root.id) ?? []).sort(byDate)) {
      lines.push(commentLine(reply, '  ↳ '));
    }
  }
  return lines;
}

function commentLine(comment: Comment, indent: string): string {
  const head = `${indent}- [${when(comment.createdAt)}] ${comment.id}`;
  if (comment.deleted || comment.body === null) return `${head} (deleted comment)`;
  const edited = comment.editedAt ? ' (edited)' : '';
  return `${head} ${comment.author.displayName}${edited}: ${truncate(comment.body, 1500)}`;
}

export function attachmentLine(attachment: Attachment): string {
  const size = `${Math.max(1, Math.round(attachment.sizeBytes / 1024))} KB`;
  const pending = attachment.status === 'pending' ? ' · NOT READY' : '';
  return `${attachment.fileName} · ${attachment.contentType} · ${size}${pending} · ${attachmentToken(attachment.id, attachment.fileName)}`;
}

export { pagePath };
