import { NETWORK_ERROR, SophiaApiError, StorageUploadError } from './client.js';
import { ToolInputError } from './sophia.js';

const CREATE_TOKEN_HINT =
  'The user can create one in Sophia ("Conectar con IA" in the sidebar) and put it in SOPHIA_TOKEN.';

/** Scopes as the token screen names them, for the hints. */
const SCOPE_NAMES: Record<string, string> = {
  'pages:read': 'read pages',
  'pages:write': 'create and edit pages',
  'comments:write': 'comment',
  'attachments:write': 'upload files',
  'import:write': 'import (global admin only)',
};

/** Why a body was refused (details.reason of PAGE_BODY_INVALID / COMMENT_BODY_INVALID). */
const BODY_REASONS: Record<string, string> = {
  link_scheme:
    'a link or image points somewhere not allowed. Links: http(s), mailto, /site-paths, #anchors, attachment:<uuid> and user:<uuid> tokens. Images: attachment:<uuid> or http(s). Convert anything else to plain text (relative or javascript: links are refused).',
  attachment_not_allowed: 'comments cannot carry files; put the file on the page instead.',
  attachment_not_available:
    'the body shows a file (![name](attachment:<uuid>)) that is not a finished attachment of this space. Upload it first (upload_attachment, or import_attachment with that same id) and use the id exactly. For imports, import_check_page lists the missing ones.',
  mention_unknown:
    'the body mentions a person who does not exist. Use ids from import_find_users / import_ensure_user in @[Name](user:<uuid>), or write plain text.',
  nesting_too_deep: 'quotes or lists are nested too deeply; flatten them.',
  too_complex: 'the Markdown is too complex to process; split it or simplify it.',
};

/**
 * Turns any failure into a sentence an AI can act on (and repeat to the
 * user): what went wrong and what would fix it. Never includes a token.
 */
export function describeError(error: unknown): string {
  if (error instanceof ToolInputError || error instanceof StorageUploadError) {
    return error.message;
  }
  if (!(error instanceof SophiaApiError)) {
    return `Unexpected error: ${error instanceof Error ? error.message : String(error)}`;
  }
  // The texts below add their own period.
  const message = error.apiMessage.replace(/\.+$/, '');
  switch (error.code) {
    case 'API_TOKEN_INVALID':
      return `Sophia rejected the token: it is wrong, expired, revoked, or its owner was deactivated. ${CREATE_TOKEN_HINT}`;
    case 'API_TOKEN_SCOPE_MISSING': {
      const required = error.details.required;
      const scopes = (Array.isArray(required) ? required : [required])
        .filter((s): s is string => typeof s === 'string')
        .map((s) => `${s} (${SCOPE_NAMES[s] ?? s})`);
      const names = scopes.length > 0 ? scopes.join(', ') : 'a scope it does not have';
      return `Permission denied (403): this token lacks the scope ${names}. Do not retry; tell the user. To allow it they must create a token with that scope in Sophia ("Conectar con IA" in the sidebar).${
        scopes.some((s) => s.startsWith('import:write'))
          ? ' import:write also needs the token owner to be a global admin.'
          : ''
      }`;
    }
    case 'API_TOKEN_ROUTE_NOT_ALLOWED':
      return 'Permission denied (403): Sophia does not allow this action through an API token. The user has to do it in the web app.';
    case 'PAGE_VERSION_CONFLICT':
      return 'Conflict (409): someone saved a newer version of this page. Do not retry as is: read the page again with get_page, merge your change into its current body (keep their edits), and call update_page again with the NEW version.';
    case 'PAGE_BODY_INVALID':
    case 'COMMENT_BODY_INVALID': {
      const reason = String(error.details.reason ?? '');
      const why = BODY_REASONS[reason] ?? message;
      return `Sophia rejected the Markdown (400): ${why}`;
    }
    case 'PAGE_BODY_TOO_LARGE':
    case 'COMMENT_BODY_TOO_LARGE':
      return `The text is too large (413): ${message}. Split the content into several pages (or shorten it).`;
    case 'ATTACHMENT_TYPE_NOT_ALLOWED': {
      const allowed = error.details.allowed;
      const list = Array.isArray(allowed) ? ` Allowed types: ${allowed.map(String).join(', ')}.` : '';
      return `Sophia does not accept this file type (400).${list}`;
    }
    case 'ATTACHMENT_TOO_LARGE': {
      const max = Number(error.details.maxBytes);
      return `The file is too large (413)${max > 0 ? `: the limit for this type is ${Math.round(max / 1024 / 1024)} MB` : ''}.`;
    }
    case 'ATTACHMENT_TOO_MANY_PENDING':
      return 'Too many uploads are waiting to be completed (409). Wait a minute (Sophia purges forgotten ones) and try again with fewer files at a time.';
    case 'ATTACHMENT_UPLOAD_MISSING':
    case 'ATTACHMENT_UPLOAD_MISMATCH':
      return `Sophia did not find the file it expected in storage, or its type or size did not match what was declared (409): ${message}. Reserve and upload it again.`;
    case 'STORAGE_NOT_CONFIGURED':
      return 'Sophia has no file storage configured (503), so files cannot be uploaded. Tell the user.';
    case 'SPACE_ARCHIVED':
      return 'The space is archived (409): it is read-only. A space admin has to unarchive it.';
    case 'PAGE_ARCHIVED':
      return 'The page, or its parent, is archived (409): it is read-only. Unarchive it first with unarchive_page.';
    case 'PAGE_MOVE_TARGET_SPACE_INVALID':
      return `The page cannot go to that space (400): ${message}. Check space_key (list_spaces) and that parent_page_id, if given, is a page of THAT space (or null for its root); the space must not be archived and you need editor role in it.`;
    case 'PAGE_MOVE_PROTECTED_SOURCE':
      return 'Permission denied (403): moving a page out of a protected space requires being an owner of that space. Do not retry; ask an owner of the space to move it or to make you one.';
    case 'PAGE_NOT_ARCHIVED':
      return 'The page is not archived (409): there is nothing to unarchive.';
    case 'PAGE_IN_TRASH':
      return 'The page is in the trash (409). Restore it in the web app first.';
    case 'SPACE_LOCKED': {
      const key = typeof error.params.spaceKey === 'string' ? error.params.spaceKey : 'this space';
      const link = typeof error.params.unlockUrl === 'string' ? error.params.unlockUrl : '';
      if (link) {
        return `The space ${key} is protected and is locked for this token (403). Give the user this exact link: ${link} . They open it in the browser, sign in if asked, ask for a code, and type the code that arrives in their email THERE (never in this chat, and never ask them for the code). That unlocks the space for this token for about an hour. Wait until the user confirms they unlocked it, then retry the same call. Do not retry before that.`;
      }
      if (error.details.reason === 'mcp_disabled') {
        return `The space ${key} is protected and its owners do not allow MCP access to it (403), so this token cannot open it and there is no unlock link. Do not retry. Tell the user: an owner of the space can turn on "Permitir acceso por MCP" in the space settings (Protección); until then the space can only be read in the web app.`;
      }
      return `The space ${key} is protected and is locked (403). Do not retry. The user has to unlock it in the web app with a code sent to their email; the code is typed in the browser, never in this chat.`;
    }
    case 'SPACE_MEMBERS_ONLY': {
      const key = typeof error.params.spaceKey === 'string' ? error.params.spaceKey : 'this space';
      return `The space ${key} is protected and only its members can open it (403); being a global admin does not count. Do not retry. Tell the user to ask an owner of the space to add them as a member.`;
    }
    case 'API_TOKEN_SPACE_NOT_ALLOWED': {
      const key = typeof error.params.spaceKey === 'string' ? error.params.spaceKey : 'this space';
      return `This token is limited to some spaces and ${key} is not one of them (403). Do not retry, and do not look for the same content through search: it leaves those spaces out too. Tell the user: to reach ${key} through the AI they must create a token that includes it in Sophia ("Conectar con IA" in the sidebar); the spaces of a token cannot be changed after it is created.`;
    }
    case 'SPACE_MCP_ACCESS_DISABLED':
      return 'The owners of this protected space do not allow MCP access to it (409), so a token cannot unlock it. Do not retry. An owner can turn on "Permitir acceso por MCP" in the space settings (Protección).';
    case 'SPACE_UNLOCK_CODE_INCORRECT': {
      const left = Number(error.params.attemptsLeft);
      return `The unlock code was wrong (400)${Number.isFinite(left) ? `: ${left} attempt(s) left before the space locks the user out for a while` : ''}. The code is typed by the user in the browser, never through this server: do not ask for it; tell the user to try again there.`;
    }
    case 'SPACE_UNLOCK_CODE_EXPIRED':
      return 'The unlock code expired or was already used (400). The user asks for a new code in the browser and types it there; never ask for it in this chat.';
    case 'SPACE_UNLOCK_CODE_TOO_SOON': {
      const seconds = Number(error.params.seconds);
      return `A code was sent moments ago (429)${seconds > 0 ? `: the user can ask for another in ${seconds} second(s)` : ''}. Tell the user to check their email, including spam.`;
    }
    case 'SPACE_UNLOCK_TOO_MANY_ATTEMPTS': {
      const minutes = Number(error.params.minutes);
      return `Too many wrong codes for this space (429): the user cannot try again${minutes > 0 ? ` for about ${minutes} minute(s)` : ' for a while'}. Do not retry; tell the user to wait, or to ask an owner of the space.`;
    }
    case 'SPACE_NOT_OWNER':
      return 'Permission denied (403): only the owners of this protected space can do this (protection, members, MCP access, owners). The user has to ask an owner, or do it in the web app if they are one.';
    case 'SPACE_NOT_PROTECTED':
      return 'This space is not protected (409), so there is nothing to unlock or remove.';
    case 'SPACE_HAS_ACTIVE_OWNER':
      return 'This protected space still has an active owner (409), so a global admin cannot claim it. Ask one of its owners instead.';
    case 'SPACE_KEY_IN_USE':
      return 'A space with that key already exists (409). Use another key, or import_create_space with the same sourceId to get the existing one.';
    case 'SPACE_KEY_INVALID':
      return 'Invalid space key (400): 2 to 50 characters, an uppercase letter first, then uppercase letters or digits (e.g. ENG, DOCS2).';
    case 'IMPORT_VERSIONS_INVALID': {
      const reasons: Record<string, string> = {
        empty: 'the versions list is empty',
        too_many: 'too many versions in one request (at most 500; import_page splits them for you, import_page_versions takes batches of up to 500)',
        not_chronological: 'versions must be in chronological order, oldest first, by authored_at',
        in_future: 'a date is more than 10 minutes in the future; check authored_at / created_at / trashed.at',
        created_after_first_version: 'created_at is later than the first version authored_at; the page cannot be created after its own history starts',
        trashed_before_created: 'trashed.at is earlier than the page created_at',
        archived_before_created: 'the archive date (the last Confluence version) is earlier than the page created_at',
        before_current: 'these versions are not newer than the page current one: import_page_versions only appends later versions',
      };
      const reason = String(error.details.reason ?? '');
      return `Sophia rejected the versions (400): ${reasons[reason] ?? message}.`;
    }
    case 'IMPORT_SPACE_NOT_IMPORTED':
      return 'Permission denied (403): import writes only work in spaces created with import_create_space (mapped as confluence_space). This space was created another way. Create the space with import_create_space, or import into a space that was.';
    case 'IMPORT_LOOKUP_TOO_MANY': {
      const max = Number(error.details.max);
      return `Too many source ids in one lookup (400)${max > 0 ? `: at most ${max}` : ''}. Split them into smaller calls.`;
    }
    case 'API_TOKEN_LIMIT': {
      const max = Number(error.details.max);
      return `The user already has the maximum of active API tokens (409${max > 0 ? `: ${max}` : ''}). They must revoke one in Sophia ("Conectar con IA").`;
    }
    case 'API_TOKEN_SCOPE_NOT_ALLOWED':
      return 'Permission denied (403): the import:write scope is only for global admins. The token owner is not one.';
    case 'API_TOKEN_NOT_FOUND':
      return 'Not found (404): that API token does not exist or is not one of the user.';
    case 'IMPORT_PAGE_NOT_PURGEABLE': {
      const why = Object.entries(error.details)
        .map(([name, value]) => `${name}: ${typeof value === 'object' ? JSON.stringify(value) : String(value)}`)
        .join('; ');
      return `Conflict (409): this page cannot be purged and nothing was deleted: ${message}${why ? ` (${why})` : ''}. Only pages whose whole subtree came from the import (no version, comment or file made in Sophia) can be purged.`;
    }
    case 'IMPORT_PAGE_NOT_RECONVERTIBLE': {
      const reason = String(error.details.reason ?? '');
      const why =
        reason === 'edited_in_sophia'
          ? 'somebody saved a version of this page in Sophia after the import, so converting it again would overwrite their work'
          : reason === 'page_not_imported'
            ? 'this page was not created by the Confluence import (it was made in Sophia, or by another import), so it has no Confluence original to convert again'
            : message;
      return `Conflict (409): this page cannot be converted again and nothing was changed: ${why}. Only pages that came from the import and were never edited in Sophia can be re-converted${
        reason === 'edited_in_sophia' ? '; if those edits can be lost, import_purge_page and import_confluence_page bring it back from Confluence' : ''
      }.`;
    }
    case 'ATTACHMENT_NOT_IMAGE':
      return `That file is not an image Sophia can show (400): ${message}. A cover or icon must be a png, jpeg, gif, webp or svg attachment of the same page.`;
    case 'IMPORT_ID_TAKEN':
      return 'That id already belongs to something that was not imported from this source (409), so this is not a retry. Check the source_id and id you sent; import_lookup shows what the source id maps to.';
    case 'VALIDATION_FAILED':
      if (error.issues.some((i) => /future|created|trashed/i.test(i))) {
        return `Sophia rejected the request (400): ${error.issues.join('; ')}. Dates cannot be more than 10 minutes in the future, and created_at cannot be after later dates of the same object.`;
      }
      break;
    case 'COMMENT_DELETED':
      return 'That comment was deleted (409), so it cannot take replies.';
    case 'USER_EMAIL_IN_USE':
      return 'That email already belongs to another person (409).';
    default:
  }
  switch (error.status) {
    case NETWORK_ERROR:
      return `${message}. Check SOPHIA_API_URL and that Sophia is up.`;
    case 401:
      return `Sophia rejected the token: it is wrong, expired or revoked. ${CREATE_TOKEN_HINT}`;
    case 403:
      return `Permission denied (403): ${message}. Do not retry; the token never does more than its owner, whose role in this space may be too low (editor to write, space admin to manage).`;
    case 404:
      return `Not found (404): ${message}. A page or space you cannot see also answers 404; check the id or key.`;
    case 409:
      return `Conflict (409): ${message}.`;
    case 413:
      return `Too large (413): ${message}.`;
    case 429:
      return 'Sophia is rate limiting this token (429). Too many requests, or too many invalid tokens came from this IP, which blocks every token request from it for a while. Wait a few minutes, check that SOPHIA_TOKEN is right (not expired or revoked), and try again.';
    case 503:
      return `Sophia is not available right now (503): ${message}. Try again in a moment.`;
    case 400: {
      const issues = error.issues.length > 0 ? ` (${error.issues.join('; ')})` : '';
      return `Sophia rejected the request (400): ${message}${issues}.`;
    }
    default:
      return `Sophia answered ${error.status}: ${message}.`;
  }
}
