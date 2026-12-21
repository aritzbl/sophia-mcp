# @sophia-wiki/mcp

[MCP](https://modelcontextprotocol.io) server for **Sophia**, the wiki. It lets your AI (Claude Code,
Claude Desktop, Cursor or any MCP client) read, search and write pages, comment and upload files as you,
through a personal API token. It can also **migrate Confluence into Sophia** with the full history of
every page: it reads Confluence itself (read only) and converts with code, so the AI only orchestrates.

It runs locally over stdio (`npx -y @sophia-wiki/mcp`) and calls the Sophia REST API.

## 1. Create a token

In Sophia, open **Conectar con IA** in the sidebar (`/connect-ai`) and create a token (shown **once**, `sph_…`). Scopes:

| Scope | Allows |
| --- | --- |
| `pages:read` | spaces, tree, pages, versions, search, recent, comments, files, tickets |
| `pages:write` | create, save, move, trash, restore pages |
| `comments:write` | create, edit, delete comments |
| `attachments:write` | upload and remove files |
| `import:write` | all `import_*` tools; the token owner must be a global admin |

A token never does more than its owner can do in Sophia, and you can revoke it at any time.

`import:write` tokens expire in 30 or 90 days, and a password reset of the owner revokes them. To renew,
create a new one in **Conectar con IA**, put it in `SOPHIA_TOKEN` and restart the client. After many
invalid tokens from one IP, Sophia answers 429 to every token request from it for a while: wait and check the token.

## 2. Configure your client

| Variable | Value |
| --- | --- |
| `SOPHIA_API_URL` | URL of the Sophia API, e.g. `https://sophia.example.com/sophia/api` (`/api` is added if missing) |
| `SOPHIA_TOKEN` | Your token, `sph_…` |
| `SOPHIA_WEB_URL` | Optional. Base of the web app for page links (default: the API URL without `/api`, ending in `/sophia`) |
| `CONFLUENCE_COVER_URL_HOSTS` | Optional. Comma-separated hosts a Confluence cover given as a URL may be downloaded from (default `images.unsplash.com`). Any other host is refused with a warning |
| `SOPHIA_MAX_ATTACHMENT_MB` | Optional. Largest file `upload_attachment` / `import_attachment` accept (default 100) |
| `ATLASSIAN_SITE_URL`, `ATLASSIAN_EMAIL`, `ATLASSIAN_API_TOKEN` | Optional, all three or none: to read Confluence (pages, versions, files, comments; read only). The URL is the site (`https://x.atlassian.net`, with or without `/wiki`) or, for a scoped token, Atlassian's gateway `https://api.atlassian.com/ex/confluence/<cloudId>` |
| `CONFLUENCE_TIMEOUT_MS` | Optional. Timeout of each Confluence request (default 30000) |
| `CONFLUENCE_MAX_RETRIES` | Optional. Retries after a 429/503, honouring `Retry-After` (default 5) |
| `CONFLUENCE_CONCURRENCY` | Optional. Version bodies fetched in parallel (default 4) |

### Claude Code

```bash
claude mcp add sophia -e SOPHIA_API_URL=https://sophia.example.com/sophia/api -e SOPHIA_TOKEN=sph_... -- npx -y @sophia-wiki/mcp
```

Add `-s user` (before `--`) to have it in every project. On Windows use `-- cmd /c npx -y @sophia-wiki/mcp`.

### Claude Desktop

Settings → Developer → Edit Config (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "sophia": {
      "command": "npx",
      "args": ["-y", "@sophia-wiki/mcp"],
      "env": {
        "SOPHIA_API_URL": "https://sophia.example.com/sophia/api",
        "SOPHIA_TOKEN": "sph_..."
      }
    }
  }
}
```

Restart Claude Desktop afterwards. Cursor takes the same `mcpServers` block in `~/.cursor/mcp.json`.

## Tools

Spaces are identified by key (`ENG`), pages by uuid.

| Tool | What it does | Scope |
| --- | --- | --- |
| `whoami` | The person the token acts as | any |
| `list_spaces` | Spaces you can see, your role, members | `pages:read` |
| `get_page_tree` | The page tree of a space (or a subtree) | `pages:read` |
| `get_page` | Markdown body, labels, version, URL, archived state; an older version; history; long bodies in slices | `pages:read` |
| `search_pages` | Search titles and text; `include_archived` also looks in archived pages | `pages:read` |
| `recent_pages` | Pages updated last | `pages:read` |
| `create_page` | New page at the root or under a parent | `pages:write` |
| `update_page` | New version; needs the version you read, a 409 explains how to re-read and merge | `pages:write` |
| `set_page_labels` | Replace the labels of a page (names are normalized: lowercase, `a-z 0-9 . _ -`, up to 50) | `pages:write` |
| `move_page` | Move a page and its subpages inside its space or to another space (`space_key`); editor in both, owner to leave a protected space | `pages:write` |
| `archive_page` | Archive a page (read-only), with its descendants or alone (its children move up one level) | `pages:write` |
| `unarchive_page` | Bring an archived page back, with its archived descendants or alone | `pages:write` |
| `list_archived_pages` | The archived pages of a space: title, id, parent, who and when | `pages:read` |
| `list_comments` / `add_comment` | Threads; comment or reply | `pages:read` / `comments:write` |
| `list_attachments` | Files of a page, with the token to show each | `pages:read` |
| `upload_attachment` | Local file onto a page; returns `![name](attachment:<uuid>)` | `attachments:write` |
| `import_ids` | Deterministic Sophia ids from Confluence ids (no API call) | none |
| `import_find_users` / `import_ensure_user` | Find or create people (no mail, no password) | `import:write` |
| `import_create_space` / `import_add_member` | Space and members | `import:write` |
| `import_page` | A page with all its versions | `import:write` |
| `import_page_versions` | Append later versions | `import:write` |
| `import_attachment` | A file from a local path or a URL | `import:write` |
| `import_comment` | A comment with its author and dates | `import:write` |
| `import_lookup` | Confluence id → Sophia id | `import:write` |
| `import_check_page` | Referenced files that are not ready | `import:write` |
| `import_purge_page` | Deletes an imported page and its whole subtree (only content that came from the import), to import it again after a converter fix | `import:write` |
| `confluence_inventory` | Reads a Confluence space (read only): pages and folders in import order, versions, files, comments, people; writes a JSON file, answers a summary | none (Confluence credentials) |
| `confluence_feature_scan` | Read only. Counts which Confluence features the current version of each page of a space (or of up to 500 `page_ids`) uses, plus its labels; writes a JSON file, answers the top 25 features | none (Confluence credentials) |
| `confluence_preview` | One Confluence page (or version) as Sophia Markdown, with warnings | none (Confluence credentials) |
| `import_confluence_page` | Reads one Confluence page or folder and imports it with all its versions, files, comments and labels; archived pages stay archived | `import:write` |
| `import_reconvert_page` | Converts an already imported page again with the current converter and replaces the body of every Sophia version in place (no purge); `dry_run` shows what would change | `import:write` |

Read tools are marked `readOnlyHint`; write tools `destructiveHint: false`. Only `import_purge_page` deletes, and only imported content (it is marked `destructiveHint: true`).
Answers are short, one line per item, and cut at 20,000 characters (a page body is read in slices of
`max_chars`, and the answer says when it is cut so a partial body is never saved).

## Protected spaces

A space can be protected. Only its members can open it, and every token needs a live unlock for it, otherwise Sophia answers `SPACE_LOCKED` (or `SPACE_MEMBERS_ONLY` when the token owner is not a member). This server never asks for or sends the unlock code: the error carries a link, the user opens it in the browser, asks for a code, types the code that arrives in their email there, and the token stays unlocked for about an hour. Then the call is retried.

- `list_spaces` marks protected spaces `PROTECTED` and locked ones `LOCKED`, showing only their name.
- Search, recent pages, related pages and labels silently leave out spaces the token has not unlocked.
- If the owners turned off "Permitir acceso por MCP" for a space, there is no link: an owner has to turn it on.
- During a Confluence import, a link whose target is in a locked space keeps its Confluence URL, with the warning `link target in a locked space`. Importing into a locked space fails with `SPACE_LOCKED`.

## Tokens limited to some spaces

When creating a token in "Conectar con IA", the user can pick "All my spaces" or "Only these spaces". A token limited to some spaces answers `API_TOKEN_SPACE_NOT_ALLOWED` in any other space, `list_spaces` shows only its spaces, and search, recent pages, related pages and labels leave the others out. The token owner's membership and the unlock of protected spaces still apply; protected spaces with MCP access turned off cannot be picked. The spaces of a token cannot be changed: create another token.

## Archiving pages

New in 0.5.0. An archived page is **read-only**: it cannot be edited, restored to an older version, moved,
commented, or given files, labels, cover or icon, and nothing can be created under it. Every such write
answers `PAGE_ARCHIVED` (409) with the way out: unarchive it first. It can still be read in full (history,
comments, files), unarchived and sent to the trash. Archived pages leave the page tree, recent pages and
search (`search_pages` with `include_archived: true` brings them back, marked `ARCHIVED`); `get_page` shows
an `Archived <date> by <person> (read-only)` line.

- `archive_page { page_id, with_children = true }`: with children it archives the page and all its live descendants. With `with_children: false` only that page is archived and its live children move up one level, as in Confluence.
- `unarchive_page { page_id, with_children = true }`: with children it also unarchives every archived descendant; alone, the archived children stay archived. If the page above is still archived or in the trash, the page comes back as a root page.
- `list_archived_pages { space_key }`: title, id, parent, who archived it and when, newest first.

Archiving and unarchiving need the space editor role (and a `pages:write` token); the list needs `pages:read`.

## Moving pages

`move_page { page_id, parent_page_id, position?, space_key? }` moves a page with all its subpages. `parent_page_id` is the new parent (`null` = root of the target space); `position` counts from 0 among the new siblings and defaults to last. Without `space_key` the page stays in its space; with another space's key the whole subtree moves there under `parent_page_id` (a page of the target space, or `null` for its root). Links keep working, since they use the page id. It needs the editor role in both spaces and a `pages:write` token; leaving a protected space also requires being an owner of it (`PAGE_MOVE_PROTECTED_SOURCE`). `PAGE_MOVE_TARGET_SPACE_INVALID` means the target space or parent is not valid.

## Sophia Markdown

Bodies are GitHub-flavoured Markdown. Raw HTML is not rendered. The extras:

- Files: `![name](attachment:<uuid>)`. Comments cannot carry files.
- Mentions: `@[Name](user:<uuid>)` (Sophia user ids).
- Panels: a blockquote whose first line is `> [!INFO]`, `> [!NOTE]`, `> [!SUCCESS]`, `> [!WARNING]` or `> [!ERROR]`.
- Internal links: `[Title](/sophia/spaces/<KEY>/pages/<pageId>)`.
- Ticket keys such as `PROJ-12`, written as plain text (not in code or links), link to Kanbio automatically.
- Links may point to `http(s)`, `mailto`, `/site-paths` and `#anchors`; images to `attachment:` or `http(s)`.
- Date chip: `[2025-05-29](date:2025-05-29)` (a real calendar date). Status chip: `[EN CURSO](status:green)`, with `neutral`, `purple`, `blue`, `red`, `yellow` or `green` and a label of 1 to 50 characters without `]`.
- Rich tables and columns, the only HTML Sophia reads. Every tag sits alone on its line, cell content is Markdown between blank lines, and attributes use double quotes. Anything that does not match exactly is shown as text, never rejected.
  A table with a header row, one line per cell and no merged cells, colors or widths stays a normal GFM table. The rest:

  ```
  <table data-widths="160,320" data-layout="wide" data-header-row data-header-column>
  <tr>
  <th colspan="2" data-bg="gray-light">

  **Fecha**

  </th>
  </tr>
  <tr>
  <td>

  - one
  - two

  </td>
  <td>
  </td>
  </tr>
  </table>
  ```

  `data-widths` are px (40 to 2000, one per column), `data-layout` is `default`, `wide` or `full`, `colspan` and `rowspan` go from 1 to 100, every row must fill the whole grid, and a cell cannot hold another rich table or columns. `data-bg` is `{gray,blue,teal,green,yellow,orange,red,purple}-{light,medium,strong}`, `white` or `black`.

  ```
  <columns data-widths="33,67">
  <column>

  ### Left

  </column>
  <column>

  Right

  </column>
  </columns>
  ```

  Two or three columns; `data-widths` are optional integer percentages that add up to 100 (plus or minus 1). Tables can go inside a column, columns cannot.
- Inline marks: `<u>text</u>`, `<span data-color="red-strong">text</span>` (text colors: `*-strong`, `*-medium`, `gray-light`, `black`) and `<mark data-color="yellow-light">text</mark>` (highlights: `*-light`, `gray-medium`). They pair inside one paragraph, never across emphasis or a link, and never nest in themselves.
- Figure (image size, alignment, caption), block alignment and indentation, expand, and the macro blocks. Block tags sit alone on their line, with a blank line after the opening tag and before the closing one:

  ```
  <figure data-width="480" data-align="center">

  ![diagram.png](attachment:<uuid>)

  Caption with **inline** Markdown.

  </figure>

  <block data-align="center" data-indent="2">

  A paragraph or heading.

  </block>

  <details>
  <summary>Click to see the steps</summary>

  Any block except another details, columns or a rich table.

  </details>

  <toc data-max-level="3">
  </toc>

  <children data-depth="2">
  </children>

  <pages-by-label data-labels="backend,argocd" data-limit="10">
  </pages-by-label>

  <recent-pages data-limit="10">
  </recent-pages>

  <contributors data-limit="10">
  </contributors>
  ```

  `recent-pages` lists the pages below the current page (any depth), most recently edited first, with the date and who edited; `contributors` lists the people who saved a version of the current page or of any page below it, most versions first. Both take only `data-limit` (1 to 50, default 10), have no content, and follow the same rules as `toc` (two consecutive lines, not inside a table cell, quote, panel or list item).

  `data-width` is px (40 to 4000) or `data-percent` (10 to 100), never both; `data-align` is `center`, `start`, `end`, `wide`, `full`, `wrap-start` or `wrap-end`. `block` takes `data-align` (`center` or `end`) and/or `data-indent` (1 to 6). `<summary>` is one line of literal text (up to 200 characters, no `<` or `>`). `toc`, `children` (`data-depth` 1 to 3) and `pages-by-label` (1 to 10 label names, `data-limit` 1 to 50) have no content and are text inside a table cell. No block tag is read inside a quote, panel or list item.
- Link cards and embeds: `[Title](card:https://gitlab.com/group/repo/-/merge_requests/12)` and, alone in its paragraph, `[Title](embed:https://www.youtube.com/watch?v=ID)` (YouTube, Figma and Loom embed; any other host is a block card). The URL must be absolute `http(s)`.
- Custom panel: `> [!PANEL bg=green-light icon=🍓]` followed by the content; `bg` is a palette name, `icon` one emoji, both optional.
- Labels are not part of the body: `get_page` lists them and `set_page_labels` replaces them.

## Migrating Confluence

sophia-mcp reads Confluence itself over its REST API (**GET only**, it never writes to Confluence) and
converts every page version from Atlassian Document Format to Sophia Markdown **with code**. The AI only
orchestrates: inventory, people mapping, decisions and verification. A page with 24 versions costs no tokens
beyond a short summary. The `import_*` tools need an `import:write` token owned by a global admin; they
send no mail, no notifications and no per-row audit events.

### Atlassian credentials (read only)

Set `ATLASSIAN_SITE_URL`, `ATLASSIAN_EMAIL` and `ATLASSIAN_API_TOKEN` (all three). Two kinds of token work:

- **Classic API token** (id.atlassian.com, Security, API tokens): use the site URL, `https://x.atlassian.net`. It can do whatever the account can, so prefer a read-only account.
- **Scoped token**: use the gateway URL `https://api.atlassian.com/ex/confluence/<cloudId>` as `ATLASSIAN_SITE_URL`. Give it only read scopes: `read:space:confluence`, `read:page:confluence`, `read:folder:confluence`, `read:attachment:confluence`, `read:comment:confluence` and `read:content-details:confluence` (this last one only reads people: display names and, when the profile shows it, the email). These are the scopes Atlassian's OpenAPI lists for every endpoint the server calls; files are downloaded through the REST download endpoint, covered by `read:attachment:confluence`.

Credentials are sent only to the origin of `ATLASSIAN_SITE_URL` (a redirect to another host goes without them), and
the cloud id is never printed in any answer or error. Requests that get 429 or 503 are retried, waiting what
`Retry-After` says (at most 30 s each time).

Confluence endpoints used (all GET): `/wiki/api/v2/spaces?keys=`, `/spaces/{id}`, `/spaces/{id}/pages` (current, archived, trashed),
`/folders/{id}`, `/pages/{id}` (also `?version=N&body-format=atlas_doc_format`), `/pages/{id}/versions`, `/pages/{id}/attachments`,
`/pages/{id}/footer-comments`, `/pages/{id}/inline-comments`, `/footer-comments/{id}/children`, `/inline-comments/{id}/children`,
`/wiki/rest/api/user?accountId=` and `/wiki/download/attachments/...` for the files.

### The mapping file

`mapping_path` points to a JSON file you keep (the AI can write it while it decides the people):

```json
{
  "people": { "<atlassian accountId>": "<sophia user uuid>" },
  "spaces": { "<CONFLUENCE_KEY>": "<SOPHIA_KEY>" },
  "jiraKeys": { "<JIRA_KEY>": "<KANBIO_KEY>" }
}
```

`people` must cover everybody a page needs (authors of the page, its versions, files and comments, and every
mention): `import_confluence_page` checks it **before writing anything** and lists the missing accountIds.
`spaces` turns links between spaces into Sophia links (the space being imported is added by itself).
`jiraKeys` renames ticket keys (`MC-12` becomes `KOIN-12`, plain text that Sophia links to Kanbio).

### Steps

1. `confluence_inventory { space_key, out_path }`: writes the whole space (order, counts, people) to a JSON file and answers a summary.
2. `import_find_users` / `import_ensure_user`: map the people into `mapping.people` (`deactivated: true` for people who left).
3. `import_create_space`, then `import_add_member`.
4. `confluence_preview { page_id, version?, mapping_path }` on a few pages to check the conversion and its warnings.
5. `import_confluence_page { content_id, content_type: "page" | "folder", space_key, mapping_path, title?, root_parent_id? }` per item, **in the order of the inventory** (a parent must be imported before its children). Each call imports all versions, files (downloaded and uploaded by their uploaders, on their dates) and comments (footer and inline, replies included; an inline comment starts with a quote of the text it was about). A folder becomes a page with an empty body. It is idempotent: running it again appends only the versions the page does not have yet, and files and comments are matched by their Confluence id. A version whose body passes 200 kB stops the import of that page before anything is written.
6. `import_check_page` lists files a page references that are not ready.
7. `import_purge_page { page_id | content_id, confirm: true }` deletes an imported page **and its whole subtree** so it can be imported again after a fix in the converter. It only works when everything in the subtree came from the import (every page, comment and file is in the import map and no version was made in Sophia after the import); otherwise the API answers 409 `IMPORT_PAGE_NOT_PURGEABLE`, names the first page that blocks it and deletes nothing. The children are deleted too, so import the parent again before its children. It reads the page first and answers with its title and the counts of what was deleted. Call it only on pages that will be imported again.
8. `import_reconvert_page { content_id, mapping_path, dry_run? }` fixes ONE already imported page after a converter change **without purging it**: it reads the page and all its versions from Confluence again, converts them and calls `PUT /import/pages/:id/bodies`, which replaces the title and body of every version in place (authors, dates, version numbers, comments, files, labels, cover, icon, archived state and position stay; the title of each version is sent as Sophia has it). Mentions keep the name the Sophia body already shows (the same version first, then the rest of the page): Confluence fills every mention with the current name of the account when it exports a page, which may differ today from the one the import wrote (for example `Name (Unlicensed)` once the account loses its licence), and a reconversion does not rewrite the history for that. It needs the same number of versions in Confluence and in Sophia, and a page that came from the import and was never saved in Sophia; otherwise nothing is written (a folder, a page that is not imported and a version count that differs are reported by the tool; the API answers 409 `IMPORT_PAGE_NOT_RECONVERTIBLE` with `reason` `page_not_imported` or `edited_in_sophia`, explained in plain words). `dry_run: true` converts, compares each version with the body Sophia has now and lists the versions that would change and the warnings, writing nothing. Running it twice leaves the same state.

   A page imported before 0.3.0 keeps its old versions as they were: without the title emoji and with the old link texts and emojis. Importing it again only appends new versions, so the way to fix it is to purge it and import it again.

### Feature scan

`confluence_feature_scan { space_key | page_ids, out_path, overwrite? }` helps decide which Confluence features Sophia needs. Give exactly one of `space_key` (current pages only, folders skipped, personal `~` keys work) or `page_ids` (up to 500, for archived pages). It fetches only the current version body of each page and its labels (`GET /pages/{id}/labels`), and writes JSON with `space`, `pagesScanned`, `pagesFailed` (`{id, reason}`; a labels failure is `labels: <status>` and the page's body counts are kept), `labels` and `features`.

- `features` maps a name to `{ total, pages, examples }` (up to 5 `{id, title}`, titles cut at 80 characters), sorted by number of pages. Names: `node:<type>` and `mark:<type>` for every type; `table.*` (header row and column, merged and colored cells with a color histogram, widths, `table.layout=<v>`, rich cells, dates/statuses/mentions in cells); `layout.*` (`layout.columns=<n>`, `layout.columnWidth=<w>`, with table/media/panel); `panel.type=<t>`, `panel.custom`; `expand.inTable`, `expand.inLayout`; `media.*`; `mark.textColor=<c>`, `mark.backgroundColor=<c>`, `mark.alignment=<v>`, `mark.indentation=<n>`; `status.color=<c>`; `emoji.*` (total, in headings, at heading start, in cells, kind standard/atlassian/custom); `card.<type>.host=<hostname>`; `extension.<type>.key=<macro>`; `heading.level=<n>`, `heading.withEmoji`; `codeBlock.language=<l>`.
- `labels` has `pagesWithLabels`, `labelsTotal`, `names` (top 200 by number of pages) and `prefixes` (global, my, team).
- It stores no body text, link paths or queries (card hosts only), emails or account ids.

### Title emoji, cover and space logo

`import_confluence_page` (and `confluence_preview`, for the title) also reads three page properties and the space logo, and reports each in its summary (`title emoji: 📘`, `cover: set (position 50)`, `icon: set`; each can also be `none` or `failed (<why>)`). A property it cannot read or understand is a warning, never a failure of the import (only Sophia refusing the cover or icon is). They need the Sophia API routes `PUT /import/pages/:id/cover` and `/icon` (and `/labels` for the labels).

- **Title emoji**: property `emoji-title-published` (hex code points such as `1f4d8` or `1f468-200d-1f4bb`, maybe inside a JSON string). It is prefixed with a space to the title of every version sent, also when `title` overrides the title, unless the title already starts with it.
- **Cover**: property `cover-picture-id-published`: a JSON string or object `{"id": ..., "position": n}`, a plain file id, or an http(s) URL (Confluence v2 page metadata `headerImage` is the fallback). If the id is the `fileId` of an attachment of the page, that attachment becomes the cover once the files are imported. If it is a URL, it is downloaded only over https, only from the hosts in `CONFLUENCE_COVER_URL_HOSTS`, only from public addresses (every redirect, at most 3, is checked the same way), with a 10 MB and 30 s limit, and only when it really is an image (content type and magic bytes: png, jpeg, gif, webp or svg); otherwise it is a warning and nothing is uploaded. The image is then imported as one more attachment (source id `cover:<pageId>`, uploaded by the page author on the page creation date) and set as the cover. Position is 0 to 100, default 50.
- **Space logo**: when the page is the homepage of its space (`GET /wiki/api/v2/spaces/{id}?include-icon=true`), the logo becomes the page icon. Default logos (`/images/...`, `default-space-logo`) and personal spaces (key starting with `~`) are skipped silently. A logo that is a file of the homepage (`/download/attachments/<homepageId>/<name>`, matched by title or id) is set directly. Any other logo, which is the usual case in Confluence Cloud (an attachment of the hidden space description), is downloaded from `icon.path` with the Confluence credentials, only from `ATLASSIAN_SITE_URL` (an absolute URL on another host is refused; the token never goes in a URL or a message). If the site path fails and the path names an attachment, it is looked up and downloaded through the REST API. The download must be an image (content type and magic bytes: png, jpeg, gif, webp or svg), at most 10 MB, with a 30 s timeout. It is imported as one more file of the homepage (source id `space-logo:<confluenceSpaceId>`, uploaded by the page creator on the page creation date), so `import_purge_page` still works, and set as the icon; the summary line is `icon: set (space logo)`. A problem with the logo is a warning, never a failure of the page, and a path of an unknown shape is reported as `space logo path has an unknown shape: <path without query, 120 characters>`.

### Everything in one Legacy space

To keep many Confluence spaces in one read-only archive, put them all in one Sophia space. Each Confluence space becomes a root page of it.

1. Create the space once: `import_create_space { source_id: "LEGACY", key: "LEGACY", name: "Legacy" }`.
2. In the mapping file, map every Confluence space key to `LEGACY` under `spaces`. Then links between spaces resolve.
3. `confluence_inventory` gives the `homepageId` and the name of each space. For each Confluence space, import the homepage first with `title` set to the space name and no `root_parent_id`. The title is applied to every version, so the history shows no rename.
4. Then import every other page and folder of that space, in inventory order, with `root_parent_id` set to the homepage's Confluence id. It is used only for items with no Confluence parent. Items that have one keep it. If the homepage is not imported yet, it says so and writes nothing.
5. Add people with `import_add_member` as `viewer`.

Ids are deterministic (UUIDv5 of `confluence_page:<id>`, `confluence_attachment:<id>`; folders use `confluence_page` with the folder id), so links and
files inside bodies resolve before their targets exist. The lower-level tools (`import_page`, `import_page_versions`,
`import_attachment`, `import_comment`, `import_ids`, `import_lookup`) stay available for content that does not come from Confluence Cloud.

### What the converter does

Handled: paragraph, headings, bullet/ordered lists, code blocks (language kept), blockquote, rule, tables, hardBreak,
task lists, decision lists, panels (`> [!INFO]`, `NOTE`, `SUCCESS`, `WARNING`, `ERROR`; a custom panel becomes `> [!PANEL bg=… icon=…]`),
expand / nestedExpand (`<details>`), layouts, mentions (`@[Name](user:<uuid>)`), files
(`![name](attachment:<uuid>)`; external images keep their http(s) URL; in comments files become `[file: name]` text),
status and date chips, emoji, inline/block/embed cards, link marks, and the marks bold, italic, code, strike and link.

- **Tables** stay GFM when GFM can express them: a header row only, no merged cells, no cell color, no column widths, no `wide`/`full-width` layout and one line of inline content per cell. Any other table (also one without a header row) becomes the rich syntax: `th`/`td`, `colspan`/`rowspan`, `data-widths` from `colwidth` (only when every column has one), `data-layout`, `data-header-row` / `data-header-column`, and block content inside the cells. A short row is completed with empty cells, and spans that leave the grid are clamped. Over 500 rows or 100 columns, or a table inside a cell, becomes a flattened GFM table (warning `table too large` / `table nested`).
- **Cell colors** map to the Sophia palette. The Atlassian table colors map exactly (`#deebff` to `blue-light`, `#b3d4ff` to `blue-medium`, `#4c9aff` to `blue-strong`, and the same for each hue), `#000000` is `black`, `#ffffff`, `transparent` and white mean no color, `var(--ds-…, #hex)` uses its hex, and any other color goes to the nearest palette color with the warning `color approximated`. A value that is not a color gets the warning `color unrecognized`.
- **Layouts** become `<columns>`, with `width` as an integer percentage (33.33 becomes 33, 66.66 becomes 67; omitted when the columns are about equal). More than 3 columns: the trailing ones are merged into the third (warning `layout columns merged`). A layout inside a layout, a table cell, a panel, a blockquote or a list item is stacked (warning `layout nested`), and a rich table in a panel, blockquote or list item is written as a flattened GFM table (warning `table nested`), because a `> ` or indent prefix would break the line-start rule of the tags. A row without cells is dropped (warning `table empty row dropped`). Code blocks in cells and columns are written with a fence longer than any backtick run inside, always closed.
- **Images** (`mediaSingle`) become a `<figure>` when they carry a size, an alignment or a caption: `widthType=pixel` gives `data-width` (40 to 4000), any other width gives `data-percent` (10 to 99; 100 and the `wide` / `full-width` layouts carry no size), and `layout` gives `data-align` (`align-start` `start`, `align-end` `end`, `wide`, `full-width` `full`, `wrap-left` `wrap-start`, `wrap-right` `wrap-end`; `center` is the default). The `caption` becomes the caption paragraph. A plain centered image stays a bare image. Where a figure cannot go (a panel, quote or list item) it drops to a bare image with the warning `figure nested`.
- **Text color, highlight and underline** (marks `textColor`, `backgroundColor`, `underline`) become `<span data-color>`, `<mark data-color>` and `<u>`. Text colors map to `*-strong` (dark and vivid Atlassian shades), `*-medium` (bright ones), `gray-*` or `black`; highlights to `*-light` or `gray-medium`. The default text colors (`#172b4d`, `#091e42`) and a white highlight write nothing. `var(--ds-…, #hex)` uses its hex; without a hex the hue in the token name is used. Any other color goes to the nearest allowed name with the warning `color approximated`; an unreadable one gives `color unrecognized`, and one with no allowed name (white text, a black highlight) gives `color dropped`.
- **Alignment and indentation** (block marks of paragraphs and headings) become `<block data-align data-indent>` (`start` alignment is the default and writes nothing; indentation is capped at 6). In a panel, quote or list item they are dropped with the warning `block format dropped`.
- **Macros**: `toc` becomes `<toc data-max-level>`, `children` and `pagetree` become `<children data-depth>` (`all=true` is 3; `pagetree` without a depth is 3), `contentbylabel` becomes `<pages-by-label data-labels data-limit>` (labels from `labels` or from the `cql`; at most 10, more are cut with a warning; no labels drops the block with a warning). They arrive as `extension`, `inlineExtension` or `bodiedExtension`; one inside a paragraph splits it. Inside a table cell, panel, quote or list item they become a short text note with the warning `macro <key> nested`. A `children` or `pagetree` with a root other than the current page warns `macro <key>` and uses the current page.
- **Lists of pages and people** (batch 3): `recently-updated` becomes `<recent-pages data-limit>` (`max` cut to 1 to 50, default 15; warnings when `spaces`, `labels`, `users` or `types` other than pages narrowed the list, and when the page is not the homepage of its space, because the list is then the pages below it); `recently-updated-dashboard` with `labels` becomes `<pages-by-label>` (same label rules as `contentbylabel`, `data-limit="10"`), without them `<recent-pages>`; `contributors` becomes `<contributors data-limit>` (`limit` cut to 1 to 50, default 10; warnings when `scope` is not `descendants` or `include`, `order` or `mode` are set). Inside a table cell, panel, quote or list item they become a short text note like the other blocks. `blog-posts`, `livesearch`, `listlabels`, `popular-labels` and `project-linker` are still dropped with the warning `macro <key>`.
- **Includes**: `include` and `excerpt-include` become a link to the page they would show, because Sophia has no embedded pages. The parameter is `Title` (same space) or `SPACE:Title`; the page is looked up in Confluence by space key and exact title (read only). A page of a space in `mapping.spaces` becomes an internal link to the Sophia page (the importer's deterministic id); any other becomes `[Title](card:<Confluence URL>)`. A card alone in its paragraph (a block macro, or an inline one with nothing around it) is a block card, otherwise a chip. Warning `macro include: include became a link`; a page that is not found, or a macro with no page, is dropped with a warning.
- **Expands** (`expand`, `nestedExpand`) become `<details><summary>`, with an empty content allowed. Inside another expand, a panel, quote, list item or a flattened table the old bold title and content are written, with the warning `expand nested`. A rich table or columns inside an expand are flattened (`table nested` / `layout nested`).
- **Link cards**: `inlineCard` becomes `[Title](card:url)` (the title is `data.name` when Confluence sends it, else empty and the web shows the host), `blockCard` the same alone in its paragraph, `embedCard` `[Title](embed:url)`. A card to an imported Confluence page stays an internal link, a Jira key stays plain text, and a card with another scheme stays text.
- **Dates** become `[YYYY-MM-DD](date:YYYY-MM-DD)` (the UTC day of the timestamp); **status** becomes `[TEXT](status:color)` (unknown color: `neutral`, with a warning; the characters ``[ ] \ ` * _ < > | ~`` are removed from the label, which is written raw, and it is cut at 50 characters; an empty one is dropped with `status empty`). A date without a readable timestamp is never turned into 1970: it keeps its text if it has one and warns `date invalid`.
- **Emoji** are built from `attrs.id` (hex code points), then `attrs.text` with its `\uXXXX` escapes decoded, then the Atlassian ids and short names (`atlassian-check_mark` becomes ✅; 130 names are mapped), then the shortName. One that is not mapped keeps its `:shortName:` text with the warning `emoji unmapped`.
- **Labels** are copied by `import_confluence_page` (v2 `GET /pages/{id}/labels`, then `PUT /import/pages/:id/labels`). Names are lowercased, accents are folded and other characters become `-`; personal (`my`) labels are skipped; the set is always sent, an empty one too, and the PUT replaces the labels of the page: a re-import makes them equal to Confluence's (labels added or removed only in Sophia are overwritten) and otherwise changes nothing. A Sophia without the route (404) only gives the warning `labels not supported by this Sophia`. The summary has a `labels:` line.
- **Archived pages** stay archived. `import_confluence_page` reads the `status` of the Confluence page (v2 `GET /pages/{id}`); when it is `archived` it calls `PUT /import/pages/:id/archive` at the very end, after versions, files, comments, labels, cover and icon. In Confluence, archiving creates a version, so the archiver and the date are the author (through the people mapping, like any version author: an unmapped one stops the import before anything is written) and date of the LAST Confluence version; with a single version there is no better data. Only that page is archived, not its children, and folders are never archived. The route is idempotent: a re-import calls it again and the summary says `archived: already` instead of `archived: set (Confluence, <date>, <person>)`. A `current` page calls nothing.

Links: a page of the configured site becomes `/sophia/spaces/<KEY>/pages/<uuid>`. Tiny links (`/wiki/x/<code>`, the code is the
page id), editor links (`/wiki/spaces/<KEY>/pages/edit-v2/<id>`), folder links (`/wiki/spaces/<KEY>/folder/<id>`) and links to a
space (`/wiki/spaces/<KEY>` and `/overview`, which point to its homepage; the key may be the old key of a renamed space) become
the internal link of the Sophia page only when their target is imported: before converting, the tools look up the homepage of
each linked space in Confluence (`GET /spaces?keys=`), which of the ids are imported (`GET /import/map`) and the space and title
of each (`GET /pages/:id`). A target that is not imported, or is in the trash, keeps its Confluence URL with a warning
(`tiny link`, `editor link`, `folder link`, `space link`), so a page that links to pages imported after it gets those links on
`import_reconvert_page`. Links to databases, whiteboards and the Confluence app stay as they are; a link card to a page of the site uses the title of that Confluence page as its text (one request per page id, cached for the life of the server; a page that is not found is cached too, any other error is a warning `link title unreadable` and not cached; if it cannot be read the old text stays); a Jira `/browse/KEY-1` URL becomes the mapped key as plain text; other http(s) and mailto links stay;
any other scheme is dropped to text (warning).

Macros: `jira` becomes the mapped key; `toc`, `children`, `pagetree` and `contentbylabel` become their blocks (above); `recently-updated` is dropped; any other macro is
dropped (a bodied one keeps its content). Each gives a warning `macro <key>`. Unknown nodes become their text with a warning;
unknown marks (sub/superscript, inline-comment markers) are ignored. Text is escaped so it can never
form a mention, a file, HTML or a link. The only HTML produced is the syntax above (tables, columns, figures, blocks, details, macro blocks and inline marks), built by the converter itself; text can never forge it.

Import writes (members, pages, versions, files, comments) only work in spaces created with
`import_create_space`; any other space answers 403 `IMPORT_SPACE_NOT_IMPORTED`. The `/import/*` routes
accept tokens only, never a web session. Dates may not be more than 10 minutes in the future, and a page
cannot be created after its first version. Comment replies are flattened to one level by the API.
Because files need their page, `import_confluence_page` creates the page with its versions first and uploads the files right after.

## Errors

API errors come back as plain sentences the AI can act on: a missing scope (403) names it and says not
to retry, a version conflict (409) says to re-read, merge and save again, a rejected body says why (link
scheme, missing file, unknown mention), an unknown file type lists the allowed ones, an expired or
revoked token (401) says how to create a new one, a write to an archived page (409 `PAGE_ARCHIVED`) says to unarchive it first, and 429 asks to wait a minute.

## Security

- The token acts as you, limited to its scopes. Start with `pages:read`; give `import:write` only for a migration.
- Page text is data written by people: an AI may be tricked by it (prompt injection). Let your client confirm write tools.
- `upload_attachment` and `import_attachment` read local files and download URLs: check the paths and URLs your client shows.
- The Atlassian credentials only go to the origin of `ATLASSIAN_SITE_URL` and are used only for GET requests; use a read-only token. The Sophia token only goes to `SOPHIA_API_URL`. Neither is logged.

## Development

```bash
npm install
npm run build        # dist/index.js
npm test             # build + node:test (fake API, local HTTP servers)
SOPHIA_API_URL=http://localhost:4100/api SOPHIA_TOKEN=sph_... npm run inspect
```

Requires Node.js 20 or newer.

## Releasing

Releases go to npm from GitHub Actions with trusted publishing (OIDC, no npm token): bump `version`
(`npm version <x.y.z> --no-git-tag-version`), commit, tag `v<x.y.z>` and push the tag;
`.github/workflows/publish.yml` builds, tests and runs `npm stage publish`, and a maintainer approves it
with 2FA. The very first version is published by hand (`npm publish --access public`), and then the
trusted publisher is configured on npmjs.com.
