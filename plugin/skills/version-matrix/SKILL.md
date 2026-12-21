---
name: version-matrix
description: Test a local WordPress plugin build across a matrix of WordPress and PHP versions on throwaway wp-sandbox sites, and report where it installs, activates and runs cleanly and where it errors. Use when the user asks to check compatibility, test "across versions", "on old WordPress", "on PHP 7.4/8.x", verify a supported range ("Requires at least", "Requires PHP", "Tested up to"), or smoke-test a release before shipping.
---

# Version-matrix test of a plugin

Uses the wp-sandbox MCP tools. Read the `sandbox-plugin-zip` skill for the zip and upload steps and the ground rules (shared sandbox, notes, no real data); they all apply here.

## 1. Decide the matrix

Start from the plugin's own header and `readme.txt`: `Requires at least`, `Requires PHP`, `Tested up to`. Then propose this default, trimmed or extended to fit, and let the user change it before creating anything:

| Pair | Why |
|---|---|
| WP **4.7** / PHP **7.4** | Oldest pair the sandbox supports (and the plugin's floor, if its header says 4.7) |
| WP `Requires at least` / PHP `Requires PHP` | The plugin's declared floor, if different from the row above |
| WP latest / PHP **7.4** | Oldest PHP on current WordPress |
| WP latest / PHP **8.0** | First PHP 8 |
| WP latest / PHP **8.3** | Sandbox default, the common host |
| WP latest / PHP **8.5** | Newest PHP |
| WP `nightly` / PHP 8.3 | Only if the user asks about the next release |

Keep it to 6 sites or fewer at a time: the server caps how many sites exist at once (15 by default), shared with everyone who uses it. Don't pair old WordPress with PHP it never supported (e.g. 4.7 with 8.x) unless asked.

## 2. Upload once

Zip and upload the build once (`create_upload` → `curl`). The same `upload_id` installs on every site for 24 hours.

## 3. Create the sites

For each pair, call `create_site` with:

- `slug`: `vm-<short-plugin>-wp<wp>-php<php>` with dots removed, e.g. `vm-cos-wp47-php74`. Lower-case, letters, digits and dashes.
- `wp_version`, `php_version`
- `plugins`: dependencies by wordpress.org slug first, then `"upload:<upload_id>"`
- `debug: true`
- `ttl_hours: 6`
- `note`: `version-matrix <plugin> <plugin version>: WP <wp> / PHP <php>`

Create them one after another (each takes 10–60 s). If one fails to create, record why and carry on with the rest.

## 4. Check each site

Run these in order and record what you see. `wp_cli` output on a debug site starts with PHP notices, so read the **last line** for JSON.

1. **Install/activate**: the `plugins` entry from `create_site` has `ok: true`.
2. **Still active**: `["plugin","list","--format=json"]`; the plugin's `status` is `active`.
3. **Turn on logging**: `["config","set","WP_DEBUG_LOG","true","--raw","--type=constant"]` and `["config","set","WP_DEBUG_DISPLAY","false","--raw","--type=constant"]`.
4. **Exercise it**:
   - Front end: `curl -s -o /dev/null -w '%{http_code}' <site url>/` should be 200; also fetch the body and look for `critical error` or `Fatal error`.
   - Admin: log in with the user and password `create_site` returned, and fetch the plugin's admin page(s):
     ```bash
     J=$(mktemp); U='<site url>'; ADMIN='<admin user>'; PASS='<admin password>'
     curl -s -c $J -b $J -o /dev/null $U/wp-login.php
     curl -s -c $J -b $J -o /dev/null -b 'wordpress_test_cookie=WP+Cookie+check' --data-urlencode "log=$ADMIN" --data-urlencode "pwd=$PASS" -d 'wp-submit=Log+In&testcookie=1' $U/wp-login.php
     curl -s -b $J "$U/wp-admin/admin.php?page=<plugin-page>" | grep -iE 'critical error|fatal error' || echo clean
     ```
     Find the page slugs from the plugin's `add_menu_page`/`add_submenu_page` calls, or from `["eval","global $submenu,$menu; echo json_encode([$menu,$submenu]);"]`.
   - Anything plugin-specific the user named (a shortcode on a page, a cron hook via `["cron","event","run","<hook>"]`, a REST route via curl).
5. **Read the log**: `["eval","$f=WP_CONTENT_DIR.'/debug.log'; echo file_exists($f)?file_get_contents($f):'(empty)';"]`.
   **Only count lines whose path is inside `wp-content/plugins/<plugin-folder>/`.** Old WordPress on PHP 7.4+ logs plenty of core deprecations and notices (`get_magic_quotes_gpc`, `__autoload`, `compact(): Undefined variable`) that are not the plugin's fault. Group the plugin's lines by type (Fatal, Warning, Deprecated, Notice) and by file:line, with counts.

## 5. Report

One table, one row per pair:

| WP | PHP | Installed | Active | Front end | Admin | Plugin errors | Plugin warnings/deprecations |
|---|---|---|---|---|---|---|---|

Then, below it, each distinct plugin-owned error or deprecation once, with file:line, which pairs hit it, and the message. Call out anything that contradicts the readme's declared range (e.g. it says `Requires PHP: 7.4` but fatals on 7.4).

## 6. Clean up

Ask whether to keep any sites for manual poking (and `extend_site` those). Delete the rest with `delete_site`, **by the exact slugs you created**, never by pattern over `list_sites`.
