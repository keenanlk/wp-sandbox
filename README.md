# wp-sandbox

Throwaway WordPress sites on your own server, created and destroyed by Claude (or any MCP client).

Ask for a site and get a fresh WordPress at `https://<slug>.sandbox.example.com` in a few seconds: its own database, an admin login, pretty permalinks, and any plugins you asked for already installed and activated. Pick any WordPress release from 4.7 to nightly and PHP 7.4 to 8.5. Load your own plugin build from a local zip. Sites delete themselves after 72 hours unless you extend them.

Built for testing WordPress plugins against clean installs and across versions, without a hosting account or a local PHP stack.

## Tools

| Tool | What it does |
|---|---|
| `create_site` | New site. Optional slug, title, admin user/email/password, `ttl_hours`, `plugins` (wordpress.org slugs, zip URLs, or `upload:<id>`), `wp_version` (`6.4.3`, `6.5`, `6.8-RC1`, `nightly`; default latest), `php_version` (7.4–8.5; default 8.3), `environment_type`, `debug`, `note`. A `wp_version` you name is pinned (no core auto-updates) |
| `create_upload` | `{filename, size, sha256}` → a one-time `upload_url` (10 min) and the `curl -fsS -T` command that sends a local plugin zip |
| `install_plugin` | Install a received upload on a site; replaces the installed copy and activates by default |
| `list_uploads` | Uploads with status, sha256 and expiry |
| `list_sites` | All sites. In clients that support MCP Apps (Claude) it renders as a table with links, login (copy buttons), WP/PHP versions and time left |
| `get_site` | One site's details and login |
| `extend_site` | Expire N hours from now (capped at `MAX_TTL_HOURS`) |
| `wp_cli` | Any wp-cli command as an argv array: `["plugin","install","woocommerce","--version=9.0.0","--activate"]` |
| `delete_site` | Container, files and database, gone |

## Requirements

- A Linux server with Docker and Docker Compose v2. 4 GB of RAM runs about six sites at once; each site is capped at 512 MB and one CPU.
- A domain (or subdomain) whose DNS you control. Point both `sandbox.example.com` and `*.sandbox.example.com` at the server.
- Either ports 80 and 443 open to the internet, or a reverse proxy you already run.

## Install

```bash
git clone https://github.com/keenanlk/wp-sandbox.git && cd wp-sandbox
./setup.sh            # asks for your domain and ingress mode, generates the secrets
docker compose up -d
```

`setup.sh` prints the MCP URL. Add it to Claude Code:

```bash
claude mcp add --transport http wp-sandbox https://sandbox.example.com/mcp \
  --header "Authorization: Bearer $(grep ^MCP_TOKEN= .env | cut -d= -f2-)"
```

Then ask Claude for a WordPress site.

## Who can open a site

Only the addresses in `ALLOWED_VISITORS`: IPs, CIDR ranges, or hostnames (looked up every minute, so a home connection with dynamic DNS works). Everyone else gets a 403 from Traefik before WordPress runs. List yourself and any server that must reach the sites, then `docker compose up -d` to apply.

This matters because test sites often run old WordPress. Bots watch the public certificate logs for new names, and a site on a vulnerable release is taken over within minutes. `ALLOWED_VISITORS=*` opens sites to everyone; don't combine it with old versions.

In `proxy` mode your proxy must append the visitor's address to `X-Forwarded-For` (Caddy, nginx and Nginx Proxy Manager do), and nothing but the proxy should be able to reach `HTTP_PUBLISH`.

## Ingress modes

How sites get onto the internet with HTTPS. `setup.sh` asks; `INGRESS` and `COMPOSE_FILE` in `.env` record the choice.

| Mode | Certificates | You need | Compose files |
|---|---|---|---|
| `direct` (default) | Traefik gets one Let's Encrypt cert per site over HTTP-01 | ports 80 + 443 | `compose.yaml:compose.direct.yaml` |
| `wildcard` | One `*.BASE_DOMAIN` cert over DNS-01; new sites are on HTTPS instantly | port 443, a DNS provider API token in `dns.env` ([providers](https://go-acme.github.io/lego/dns/)) | `compose.yaml:compose.wildcard.yaml` |
| `proxy` | None: your own reverse proxy terminates TLS for `*.BASE_DOMAIN` and forwards plain http to Traefik on `HTTP_PUBLISH` | a proxy with a wildcard cert | `compose.yaml` |
| `npm` | Like `proxy`, and the manager creates one Nginx Proxy Manager host + Let's Encrypt cert per site through NPM's API | Nginx Proxy Manager and a user for it | `compose.yaml` |

In `direct` and `wildcard`, the manager (MCP and plugin uploads) is published at `https://BASE_DOMAIN`. In `proxy` and `npm` it listens on `MCP_PUBLISH` only; put it somewhere your Claude machine can reach (a private network or a VPN such as Tailscale is ideal) and set `UPLOAD_URL_BASE` to that address.

Let's Encrypt issues at most 50 certificates per registered domain per week. If you create many sites, use `wildcard`. While testing, set `ACME_CA_SERVER=https://acme-staging-v02.api.letsencrypt.org/directory`.

## Claude Code plugin

This repo is also a Claude Code plugin marketplace. The plugin connects to your server and adds two skills: `sandbox-plugin-zip` puts a local plugin build on a sandbox site, and `version-matrix` tests a build across WordPress/PHP versions and reports where it breaks.

Set your server's address and token where you launch Claude Code (your shell profile, for example):

```bash
export WP_SANDBOX_URL=https://sandbox.example.com   # no /mcp on the end
export WP_SANDBOX_TOKEN=...                         # MCP_TOKEN from the server's .env
```

Then, in Claude Code:

```
/plugin marketplace add keenanlk/wp-sandbox
/plugin install wp-sandbox@wp-sandbox
```

Use this instead of the `claude mcp add` command above, or the tools are listed twice.

## How it works

```
browser ──https──> traefik ──> wps-<slug> (wordpress:php<ver>-apache)
                                     │
Claude ──bearer──> manager /mcp ── docker.sock ──> mariadb (a database + user per site)
                         └── one-shot wordpress:cli-php<ver> containers for installs, plugins, wp_cli
```

- **firewall** (`firewall.sh`): keeps sites away from the host, your network and each other.
- **manager** (`src/`): TypeScript, stateless streamable-HTTP MCP server. Creates site containers through the Docker socket and only ever touches containers labelled `wp-sandbox.managed=true`.
- **traefik**: routes `<slug>.BASE_DOMAIN` by labels the manager puts on each site, and gets certificates in the TLS modes. It is constrained to this stack's containers, so it can't expose anything else on the host.
- **mariadb**: one server; a database and user per site (`wps_<slug>`). Site metadata (expiry, login) lives in the `wpsandbox` database.
- **Reaper**: every 5 minutes, deletes expired sites and creates that died part-way, and expired uploads.
- `MAX_SITES` (15) caps how many sites exist at once.

### Versions

- PHP picks the site's image (`wordpress:php<ver>-apache`); wp-cli runs in the matching `wordpress:cli-php<ver>`. The default version's images are pulled at startup and the rest in the background. Docker Hub rate-limits anonymous pulls, so a fresh host can take a while to cache them all.
- `wp_version` replaces the image's `wp-admin`/`wp-includes` with that release before installing, so downgrades leave no newer files. In `npm` mode the certificate is requested only after that download succeeds, so a bad version costs no certificate.
- The PHP 7.4 and 8.0 images are no longer rebuilt upstream and carry a frozen WordPress, so on those a missing `wp_version` downloads the latest release.
- A `wp_version` you name stays put: core auto-updates are off for that site. Without one, WordPress updates itself as usual.
- Every downloaded core gets a current CA bundle. Old releases ship the bundle of their day (WordPress 4.7's predates ISRG Root X1), and WordPress uses it for every `wp_remote_*` call, so plugin installs and a plugin's own API calls would fail with cURL error 60.
- wp-cli runs with `memory_limit=512M`; the older wp-cli in the 7.4/8.0 images runs out of the default 128M unzipping a current release.
- Oldest supported pair: WordPress 4.7 on PHP 7.4.

### Plugin uploads

`create_upload` returns a single-use `PUT` URL under `UPLOAD_URL_BASE`, valid for 10 minutes. The server checks the declared size (max 50 MB), the sha256 and the zip signature before keeping the file. Received zips live in the `wp-sandbox-uploads` volume, mounted read-only into wp-cli containers, and stay installable for 24 hours so one build can go to several sites. File contents never pass through the MCP conversation.

### The `list_sites` view

`ui://wp-sandbox/sites.html`, built from `view/` by `scripts/build-view.mjs` (esbuild, everything inlined: MCP App views run in a sandboxed iframe with no network). Data arrives as the tool's `structuredContent`; the refresh button calls `list_sites` back through the host.

## Security

- **The manager holds the Docker socket, which is root on the host.** The bearer token in front of `/mcp` is the boundary: keep it secret, and prefer a dedicated server or VM.
- **Only listed visitors reach a site** ([above](#who-can-open-a-site)). Except in `wildcard` mode (or `npm` with `NPM_CERTIFICATE_ID`), every site name still appears in public certificate logs.
- **Sites are treated as hostile.** The `firewall` service adds iptables rules that keep them off the host, private and VPN addresses, and each other; they can reach the public internet (not port 25), their database and nothing else. The manager won't start until the rules are in place. This needs Docker's iptables firewall backend. `docker compose down` leaves the rules behind, which is harmless; `firewall.sh` says how to remove them.
- One effect: in `proxy` mode, if your proxy runs on the same host, a site can't call its own public URL, so WP-Cron only runs through `wp_cli` (`cron event run --due-now`).
- New sites get a random admin password unless you pass one or set `DEFAULT_ADMIN_PASSWORD`. Keep sites short-lived and never put real data or credentials on them.
- Admin passwords are stored in plain text in the `wpsandbox` database so `get_site` can return them. Don't reuse a real password.
- `wp_cli` passes argv to wp-cli with no shell. wp-cli can still run PHP (`wp eval`), but only inside that site's container and database.
- Upload URLs are single-use and expire; nothing about an upload is reachable from the public sites.

## Updating and building

```bash
git pull && docker compose pull && docker compose up -d
```

Images for amd64 and arm64 are published to `ghcr.io/keenanlk/wp-sandbox`: `latest` is the newest release, `edge` is the main branch. To run your own build, `docker build -t wp-sandbox:local .` and set `WP_SANDBOX_IMAGE=wp-sandbox:local` in `.env`.

**From 0.1.0:** delete your sites first, since old ones are not served any more. Then run `git pull`, set `ALLOWED_VISITORS` in `.env`, and run `docker compose down && docker compose pull && docker compose up -d`. [Why this matters](SECURITY.md#fixed-in-020).

## Configuration

Every setting is documented in [`.env.example`](.env.example).

## Contributing

Issues and pull requests are welcome. This is a side project, so replies may be slow. Report security problems [privately](SECURITY.md).

## License

[MIT](LICENSE)
