---
name: sandbox-plugin-zip
description: Put a local WordPress plugin (a .zip, or a plugin folder to zip) onto a throwaway wp-sandbox site, or update the plugin on an existing sandbox site. Use when the user wants to try, demo, share or hand-test their plugin build on a real WordPress site, or asks for "a sandbox", "a test site" or "a staging WordPress" for a plugin they have locally.
---

# Put a local plugin on a sandbox site

The wp-sandbox MCP server (tools `create_site`, `create_upload`, `install_plugin`, `wp_cli`, `list_sites`, `get_site`, `extend_site`, `delete_site`) runs throwaway WordPress sites at `https://<slug>.<base domain>`. Only the addresses the server owner listed (`ALLOWED_VISITORS`) can open them; a 403 "private test site" page names an address that isn't listed, and only the owner can add it, so tell the user instead of retrying. Sites can reach the public internet but nothing on the server's own network. They expire on their own (72 h by default, or `ttl_hours`). `create_site` and `get_site` return the site's URL and admin login; use those values, don't guess them.

## Ground rules

- **Other people and other Claude sessions may use the same sandbox.** Run `list_sites` first. Only change or delete sites you created in this session, or ones the user names. Never "clean up" sites you don't recognise.
- Always set `note` on `create_site` to say what the site is for (plugin, version, branch), so the site list explains itself.
- Never put real customer data or real credentials on a sandbox site. If the plugin needs an API key for a staging service, ask the user for a staging key and use it only on that site.
- Never pass file contents through a tool call. The zip goes over HTTP with `curl`, as below.

## 1. Get a zip

- Given a `.zip`: use it as is.
- Given a plugin folder: zip it so the archive holds **one top-level folder named after the plugin slug**, otherwise WordPress installs it under a random name:
  ```bash
  cd <parent-of-plugin-dir> && zip -qr /tmp/<slug>.zip <slug> -x '<slug>/.git/*' '<slug>/node_modules/*' '<slug>/.DS_Store'
  ```
  If the repo has a build step (`composer install --no-dev`, `npm run build`, a `bin/build-zip` script, a Makefile target), prefer the project's own release zip; ask if unsure.
- Max size is 50 MB.

## 2. Upload it

1. Get size and sha256. macOS: `stat -f%z FILE` and `shasum -a 256 FILE`. Linux: `stat -c%s FILE` and `sha256sum FILE`.
2. Call `create_upload` with `filename`, `size` (bytes, integer) and `sha256`. It returns `upload_id`, a one-time `upload_url` (valid 10 minutes) and a ready `command`.
3. Run the returned `curl -fsS -T FILE 'URL'` locally. A 201 means stored. A 400 means the size or hash didn't match; recompute and start again with a new `create_upload`. A 404 means the URL was used or expired.

The `upload_id` stays installable for 24 hours, on any number of sites.

## 3. Install it

- **New site:** `create_site` with `plugins: ["upload:<upload_id>"]`, a meaningful `note`, and `wp_version` / `php_version` if the user named them. Add wordpress.org dependencies by slug in the same list (e.g. `["woocommerce", "upload:<id>"]`; order matters, dependencies first).
- **Existing site:** `install_plugin` with `slug`, `upload_id` (activates and overwrites by default).

Check each entry in the returned `plugins` array: `ok: false` carries the wp-cli output; report it rather than retrying blindly.

## 4. Hand it over

Give the user the site URL, the wp-admin URL, the login, the WordPress/PHP versions it reports, and when it expires. Offer `extend_site` if they need it longer, and `delete_site` when done.

## Versions

- `php_version`: 7.4, 8.0, 8.1, 8.2, 8.3 (default), 8.4, 8.5.
- `wp_version`: `latest` (default), a release like `6.4.3`, `6.5` (means 6.5.0), `6.8-RC1`, or `nightly`. A named version is pinned (no core auto-updates).
- `environment_type`: `local`, `development`, `staging` (default) or `production`; plugins read it with `wp_get_environment_type()` on WordPress 5.5+.
- Oldest supported pair: WordPress 4.7 on PHP 7.4. Old WordPress on new PHP (e.g. 4.7 on 8.x) is not a real-world combination; don't create it unless asked.
- To test across many versions at once, use the `version-matrix` skill.

## Useful wp_cli calls

`wp_cli` takes argv as an array, no shell: `["plugin","list","--format=json"]`. On sites created with `debug: true` the output starts with PHP notices; the JSON is the last line.

- Turn on a debug log: `["config","set","WP_DEBUG_LOG","true","--raw","--type=constant"]`.
- Read it: `["eval","$f=WP_CONTENT_DIR.'/debug.log'; echo file_exists($f)?file_get_contents($f):'(empty)';"]`.
- Switch an option, create a user, seed posts: normal wp-cli commands.
