#!/usr/bin/env node
import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { SophiaClient, readConfig } from './client.js';
import { registerConfluenceTools } from './confluence-tools.js';
import { Sophia } from './sophia.js';
import { registerTools } from './tools.js';

const { version } = createRequire(import.meta.url)('../package.json') as {
  version: string;
};

const server = new McpServer(
  { name: 'sophia', version },
  {
    instructions:
      'Sophia is a wiki (spaces of Markdown pages with version history, comments and files). Spaces are identified by key (ENG), pages by uuid. Start with list_spaces, get_page_tree or search_pages; read with get_page and write with create_page / update_page (send the version you read; on a 409 re-read, merge and save again). Pages can be archived (archive_page, unarchive_page, list_archived_pages): an archived page is read-only, leaves the tree and search, and any write to it answers PAGE_ARCHIVED until it is unarchived; the Confluence import respects the archived state of Confluence pages. Bodies are GitHub-flavoured Markdown with a few Sophia tokens (files, mentions, panels, internal links): the tool descriptions explain them, and raw HTML is not rendered. The import_* tools migrate content from Confluence with its full history and need an import:write token owned by a global admin; they are idempotent by source id. To migrate a space, do not relay page content yourself: confluence_inventory lists the space and its people, and import_confluence_page reads one page from Confluence (read only, ATLASSIAN_* variables) and converts and imports it with all its versions, files and comments; confluence_preview shows a conversion first. Writes act as the token owner. When a tool answers with a permission error, do not retry: tell the user which scope the token lacks.',
  },
);

const { config, problems } = readConfig(process.env);
if (config) {
  const sophia = new Sophia(new SophiaClient(config, `sophia-mcp/${version}`), config.webUrl);
  registerTools(server, sophia, config);
  registerConfluenceTools(server, sophia, config);
} else {
  // Start anyway, so the client shows the server and the AI can explain
  // what is missing instead of a silent crash.
  for (const problem of problems) process.stderr.write(`sophia-mcp: ${problem}\n`);
  server.registerTool(
    'sophia_setup_help',
    {
      title: 'Sophia setup problem',
      description: 'sophia-mcp is not configured. Call this to see what is missing.',
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => ({
      content: [{ type: 'text', text: problems.join('\n') }],
      isError: true,
    }),
  );
}

await server.connect(new StdioServerTransport());
