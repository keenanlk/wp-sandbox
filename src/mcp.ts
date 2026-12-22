import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RESOURCE_MIME_TYPE, registerAppResource, registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ENVIRONMENT_TYPES, SiteError, WP_VERSION_RE, type SiteManager } from './sites.js';
import type { UploadStore } from './uploads.js';

/** Advertised to callers; the server still checks against PHP_VERSIONS from its config. */
const PHP_CHOICES = ['7.4', '8.0', '8.1', '8.2', '8.3', '8.4', '8.5'] as const;

export const SERVER_INFO = { name: 'wp-sandbox', version: '0.5.0' };

/** MCP App view for list_sites: the sites and their logins, rendered inline in the chat. */
const SITES_VIEW_URI = 'ui://wp-sandbox/sites.html';
// Built by scripts/build-view.mjs; read once, it never changes while running.
const SITES_VIEW_HTML = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'view', 'sites.html'), 'utf8');

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

function ok(value: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

/** SiteErrors are the caller's problem and are shown as-is; anything else is ours. */
async function run(fn: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return ok(await fn());
  } catch (err) {
    const msg = err instanceof SiteError ? err.message : `Internal error: ${err instanceof Error ? err.message : String(err)}`;
    return { content: [{ type: 'text', text: msg }], isError: true };
  }
}

const slug = z.string().describe('Site slug, e.g. "plugin-test". The site lives at https://<slug>.<base domain>.');

export function createMcpServer(sites: SiteManager, uploads: UploadStore): McpServer {
  const server = new McpServer(SERVER_INFO, {
    instructions:
      'Throwaway WordPress sites for plugin testing. create_site returns the URL and admin login; ' +
      'sites expire on their own (default 72h) unless extended. Only the visitor addresses the server owner listed can open a site; ' +
      'a 403 "private test site" page means the address it names is not listed, and only the owner can add it (ALLOWED_VISITORS). Use wp_cli for anything inside a site ' +
      '(install a plugin version, change options, create users). Delete sites when done. ' +
      'To install a local plugin zip: create_upload, then send the file with the returned curl command ' +
      '(never pass file contents through a tool call), then install_plugin or create_site with plugins ["upload:<id>"].'
  });

  server.registerTool(
    'create_site',
    {
      title: 'Create a WordPress site',
      description:
        'Create a fresh WordPress site with its own database, install and activate any plugins given, and return its URL and admin login. Pick the WordPress release and PHP version with wp_version and php_version; the site reports what it ended up on. Takes ~10-60s.',
      inputSchema: {
        slug: slug.optional().describe('Optional. Lowercase letters, digits, hyphens; max 30. Random if omitted.'),
        title: z.string().max(200).optional(),
        admin_user: z.string().regex(/^[A-Za-z0-9_.@-]{3,60}$/).optional().describe('Default "admin".'),
        admin_email: z.string().email().optional(),
        admin_password: z.string().min(8).max(100).optional().describe('Default: the server\'s configured default, else a random password. The result always includes the password in use.'),
        ttl_hours: z.number().positive().optional().describe('Hours until automatic deletion. Default 72.'),
        plugins: z
          .array(z.string().min(1))
          .max(20)
          .optional()
          .describe('wordpress.org plugin slugs, https URLs to plugin zips, or "upload:<upload_id>" from create_upload. Installed and activated in order.'),
        wp_version: z
          .string()
          .regex(WP_VERSION_RE, 'Use "latest", "nightly", or a release like 6.4, 6.4.3 or 6.8-RC1.')
          .optional()
          .describe('WordPress release, e.g. "6.4.3", "6.5" (means 6.5.0), "6.8-RC1", "nightly". Default: latest. A version you name is pinned: core auto-updates are off, so it stays on exactly that release.'),
        php_version: z
          .enum(PHP_CHOICES)
          .optional()
          .describe('PHP version the site runs on. Default 8.3. Oldest tested pair: wp_version 4.7 with php_version 7.4.'),
        environment_type: z
          .enum(ENVIRONMENT_TYPES)
          .optional()
          .describe('WP_ENVIRONMENT_TYPE, which plugins read with wp_get_environment_type() (WordPress 5.5+). Default "staging".'),
        debug: z.boolean().optional().describe('Turn on WP_DEBUG.'),
        note: z.string().max(1000).optional().describe('Free text kept with the site, e.g. what it is testing.')
      }
    },
    async a =>
      run(() =>
        sites.create({
          slug: a.slug,
          title: a.title,
          adminUser: a.admin_user,
          adminEmail: a.admin_email,
          adminPassword: a.admin_password,
          ttlHours: a.ttl_hours,
          plugins: a.plugins,
          environmentType: a.environment_type,
          debug: a.debug,
          note: a.note,
          wpVersion: a.wp_version,
          phpVersion: a.php_version
        })
      )
  );

  server.registerTool(
    'create_upload',
    {
      title: 'Start a plugin zip upload',
      description:
        'Get a single-use URL to upload a local plugin zip, valid ~10 minutes. Then run the returned curl command ' +
        '(curl -fsS -T <file> <upload_url>) from the machine that has the file; the server checks size, sha256 and ' +
        'that it is a zip. The upload_id then works with install_plugin and as "upload:<id>" in create_site plugins ' +
        'for 24 hours. Get size and sha256 with e.g. `stat` and `shasum -a 256`.',
      inputSchema: {
        filename: z.string().min(1).max(200).describe('Local file name, e.g. "my-plugin.zip".'),
        size: z.number().int().positive().describe('Exact size in bytes.'),
        sha256: z.string().regex(/^[A-Fa-f0-9]{64}$/).describe('Hex sha256 of the file.')
      }
    },
    async a => run(() => uploads.create(a))
  );

  server.registerTool(
    'install_plugin',
    {
      title: 'Install an uploaded plugin',
      description:
        'Install a received upload on a site. By default replaces an installed copy (force) and activates it, ' +
        'which suits rebuild, upload, reinstall.',
      inputSchema: {
        slug,
        upload_id: z.string().describe('From create_upload, after the file was sent.'),
        activate: z.boolean().optional().describe('Default true.'),
        force: z.boolean().optional().describe('Overwrite an installed copy. Default true.')
      }
    },
    async a => run(() => sites.installUpload(a.slug, a.upload_id, { activate: a.activate, force: a.force }))
  );

  server.registerTool(
    'list_uploads',
    {
      title: 'List uploads',
      description: 'Plugin uploads with status (pending, ready, failed), sha256 and expiry.',
      inputSchema: {},
      annotations: { readOnlyHint: true }
    },
    async () => run(() => uploads.list())
  );

  registerAppResource(
    server,
    'WP sandbox sites',
    SITES_VIEW_URI,
    { description: 'Active sandbox sites with their URLs, admin logins and expiry.' },
    async () => ({
      contents: [
        {
          uri: SITES_VIEW_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: SITES_VIEW_HTML,
          // Copy buttons; no network access needed, the data comes in the tool result.
          _meta: { ui: { prefersBorder: true, permissions: { clipboardWrite: {} } } }
        }
      ]
    })
  );

  registerAppTool(
    server,
    'list_sites',
    {
      title: 'List sites',
      description:
        'All sandbox sites with URL, admin login, PHP/WP versions, status and expiry. Shows them as a table in the chat; ' +
        'use this when the user wants to see their sites or logins.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
      _meta: { ui: { resourceUri: SITES_VIEW_URI } }
    },
    async () => {
      const r = await run(() => sites.list());
      if (r.isError) return r;
      const list = JSON.parse(r.content[0]!.text) as unknown[];
      return { ...r, structuredContent: { sites: list } };
    }
  );

  server.registerTool(
    'get_site',
    {
      title: 'Get a site',
      description: 'One site with URL, admin login, status and expiry.',
      inputSchema: { slug },
      annotations: { readOnlyHint: true }
    },
    async a => run(() => sites.get(a.slug))
  );

  server.registerTool(
    'extend_site',
    {
      title: 'Extend a site',
      description: 'Set a site to expire this many hours from now.',
      inputSchema: { slug, hours: z.number().positive() }
    },
    async a => run(() => sites.extend(a.slug, a.hours))
  );

  server.registerTool(
    'wp_cli',
    {
      title: 'Run wp-cli',
      description:
        'Run a wp-cli command against a site. Pass arguments without the leading "wp", one per array element, e.g. ["plugin","install","woocommerce","--version=9.0.0","--activate"]. No shell is involved.',
      inputSchema: {
        slug,
        args: z.array(z.string()).min(1).max(50)
      }
    },
    async a => run(() => sites.wp(a.slug, a.args))
  );

  server.registerTool(
    'delete_site',
    {
      title: 'Delete a site',
      description: 'Permanently delete a site: its container, files and database.',
      inputSchema: { slug },
      annotations: { destructiveHint: true }
    },
    async a =>
      run(async () => {
        await sites.delete(a.slug);
        return { deleted: a.slug };
      })
  );

  return server;
}
