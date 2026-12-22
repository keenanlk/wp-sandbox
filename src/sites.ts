import Docker from 'dockerode';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import tar from 'tar-stream';
import { cliImage, siteImage, traefikTls, type Config } from './config.js';
import { SiteDatabases, type SiteRow } from './db.js';
import { log } from './logger.js';
import type { NpmClient } from './npm.js';
import { CLI_UPLOAD_MOUNT, type UploadStore } from './uploads.js';
import { containerName, dbName, isValidSlug, randomPassword, randomSlug } from './slug.js';

/** Every container this service creates carries this label; nothing without it is ever touched. */
const MANAGED_LABEL = 'wp-sandbox.managed';
const SLUG_LABEL = 'wp-sandbox.slug';

export { SiteError } from './errors.js';
import { SiteError } from './errors.js';

const SYSTEM_CA_BUNDLE = '/etc/ssl/certs/ca-certificates.crt';
/** PHP versions whose official wordpress image is no longer rebuilt. */
const FROZEN_IMAGE_PHP = new Set(['7.4', '8.0']);

/** "latest", "nightly", or a release such as 6.4, 6.4.3, 6.8-beta1, 6.8-RC2. */
export const WP_VERSION_RE = /^(latest|nightly|\d+\.\d+(\.\d+)?(-(beta|RC)\d+)?)$/;

export interface CreateSiteInput {
  slug?: string;
  title?: string;
  adminUser?: string;
  adminEmail?: string;
  adminPassword?: string;
  ttlHours?: number;
  /** wordpress.org slugs, URLs to plugin zips, or "upload:<id>". Installed and activated in order. */
  plugins?: string[];
  debug?: boolean;
  environmentType?: EnvironmentType;
  note?: string;
  /** WordPress release to install; omitted or "latest" keeps what the image ships. */
  wpVersion?: string;
  phpVersion?: string;
}

export interface PluginResult {
  plugin: string;
  ok: boolean;
  output: string;
}

export interface SiteView {
  slug: string;
  status: string;
  running: boolean;
  url: string;
  admin_url: string;
  admin_user: string;
  admin_email: string;
  admin_password: string;
  title: string;
  php_version: string | null;
  wp_version: string | null;
  note: string | null;
  created_at: string;
  expires_at: string;
}

export interface CliResult {
  exitCode: number;
  output: string;
}

export const ENVIRONMENT_TYPES = ['local', 'development', 'staging', 'production'] as const;
export type EnvironmentType = (typeof ENVIRONMENT_TYPES)[number];

export class SiteManager {
  private docker = new Docker({ socketPath: '/var/run/docker.sock' });

  constructor(
    private config: Config,
    private db: SiteDatabases,
    private uploads: UploadStore,
    private npm?: NpmClient
  ) {}

  async probe(): Promise<void> {
    await this.docker.ping();
    await this.db.ping();
    await this.db.migrate();
    const net = this.docker.getNetwork(this.config.SITE_NETWORK);
    await net.inspect().catch(() => {
      throw new Error(`Docker network "${this.config.SITE_NETWORK}" not found. Is the compose stack up?`);
    });
    const php = this.config.DEFAULT_PHP_VERSION;
    await this.ensureImage(siteImage(php));
    await this.ensureImage(cliImage(php));
    await this.npm?.probe();
    // The other PHP versions are pulled in the background so the first site on
    // one of them doesn't wait for a download; create() pulls if this hasn't finished.
    void (async () => {
      for (const v of this.config.PHP_VERSIONS.filter(v => v !== php)) {
        try {
          await this.ensureImage(siteImage(v));
          await this.ensureImage(cliImage(v));
        } catch (err) {
          log.warn('background image pull failed', { php: v, error: err instanceof Error ? err.message : String(err) });
        }
      }
    })();
  }

  siteUrl(slug: string): string {
    return `${this.config.PUBLIC_SCHEME}://${slug}.${this.config.BASE_DOMAIN}`;
  }

  // ---- create -----------------------------------------------------------

  async create(input: CreateSiteInput): Promise<{ site: SiteView; plugins: PluginResult[] }> {
    const slug = input.slug ?? randomSlug();
    if (!isValidSlug(slug)) {
      throw new SiteError(`Invalid slug "${slug}": use 1-30 lowercase letters, digits and hyphens, not starting or ending with a hyphen.`);
    }
    if ((await this.db.countSites()) >= this.config.MAX_SITES) {
      throw new SiteError(`Site limit reached (${this.config.MAX_SITES}). Delete a site first.`);
    }

    const php = input.phpVersion ?? this.config.DEFAULT_PHP_VERSION;
    if (!this.config.PHP_VERSIONS.includes(php)) {
      throw new SiteError(`PHP ${php} is not offered. Choose one of: ${this.config.PHP_VERSIONS.join(', ')}.`);
    }
    // Other images ship the current release, so "latest" means "keep the image's
    // copy". The PHP 7.4/8.0 images are no longer rebuilt and carry a frozen
    // WordPress, so there "latest" has to be downloaded.
    const frozenImage = FROZEN_IMAGE_PHP.has(php);
    const wpVersion =
      input.wpVersion && input.wpVersion !== 'latest' ? input.wpVersion : frozenImage ? 'latest' : undefined;
    if (wpVersion && !WP_VERSION_RE.test(wpVersion)) {
      throw new SiteError(`Invalid wp_version "${wpVersion}": use "latest", "nightly", or a release like 6.4, 6.4.3 or 6.8-RC1.`);
    }

    // Resolve uploads up front: a missing one should fail before anything is built.
    const pluginSources: { label: string; source: string }[] = [];
    for (const p of input.plugins ?? []) {
      if (p.startsWith('upload:')) {
        const { path, upload } = await this.uploads.cliPath(p.slice('upload:'.length));
        pluginSources.push({ label: `${p} (${upload.filename}, sha256 ${upload.sha256.slice(0, 12)})`, source: path });
      } else {
        pluginSources.push({ label: p, source: p });
      }
    }

    const ttl = this.clampTtl(input.ttlHours);
    const now = new Date();
    const url = this.siteUrl(slug);
    const row: SiteRow = {
      slug,
      status: 'creating',
      title: input.title ?? `Sandbox ${slug}`,
      url,
      admin_user: input.adminUser ?? 'admin',
      admin_email: input.adminEmail ?? this.config.DEFAULT_ADMIN_EMAIL,
      admin_password: input.adminPassword ?? this.config.DEFAULT_ADMIN_PASSWORD ?? randomPassword(),
      note: input.note ?? null,
      npm_host_id: null,
      npm_cert_id: null,
      php_version: php,
      wp_version: null,
      created_at: now,
      expires_at: new Date(now.getTime() + ttl * 3_600_000)
    };

    try {
      await this.db.insertSite(row);
    } catch (err) {
      if ((err as { code?: string }).code === 'ER_DUP_ENTRY') throw new SiteError(`A site named "${slug}" already exists.`);
      throw err;
    }

    log.info('creating site', { slug, ttlHours: ttl, php, wpVersion: wpVersion ?? 'image' });
    let publishing: Promise<void> | undefined;
    try {
      const dbPassword = randomPassword(24);
      await this.db.create(dbName(slug), dbPassword);
      const env = this.siteEnv(slug, dbPassword, {
        debug: input.debug ?? false,
        environmentType: input.environmentType ?? 'staging',
        // Asking for a release means testing that release; left alone, WordPress
        // updates itself to the current one within minutes.
        pinCore: Boolean(input.wpVersion && input.wpVersion !== 'latest')
      });

      await this.ensureImage(siteImage(php));
      await this.ensureImage(cliImage(php));
      const container = await this.docker.createContainer({
        name: containerName(slug),
        Image: siteImage(php),
        Env: env,
        Labels: this.labels(slug),
        HostConfig: {
          ...this.siteNetworking(slug),
          RestartPolicy: { Name: 'unless-stopped' },
          // A test site has no business eating the box.
          Memory: 512 * 1024 * 1024,
          NanoCpus: 1_000_000_000
        }
      });
      await container.start();

      await this.waitForCoreFiles(slug);
      if (wpVersion) await this.replaceCore(slug, php, env, wpVersion);

      // The certificate (10-30s of Let's Encrypt round trips) doesn't depend on
      // WordPress being installed, so it runs alongside the install. It starts
      // only after the release download, so a bad wp_version costs no
      // certificate against the weekly Let's Encrypt limit.
      publishing = this.publish(slug);
      publishing.catch(() => {}); // awaited below; don't let it go unhandled meanwhile

      await this.cliOrThrow(slug, php, env, [
        'core', 'install',
        `--url=${url}`,
        `--title=${row.title}`,
        `--admin_user=${row.admin_user}`,
        `--admin_password=${row.admin_password}`,
        `--admin_email=${row.admin_email}`,
        '--skip-email'
      ]);
      // Pretty permalinks, which most plugins assume.
      await this.cliOrThrow(slug, php, env, ['rewrite', 'structure', '/%postname%/']);
      const installed = (await this.cliOrThrow(slug, php, env, ['core', 'version'])).output.split('\n').pop()!.trim();
      await this.db.setWpVersion(slug, installed);

      const plugins: PluginResult[] = [];
      for (const { label, source } of pluginSources) {
        const r = await this.cli(slug, php, env, ['plugin', 'install', source, '--activate']);
        plugins.push({ plugin: label, ok: r.exitCode === 0, output: tail(r.output) });
        if (source.startsWith(`${CLI_UPLOAD_MOUNT}/`)) log.info('upload installed', { slug, plugin: label, ok: r.exitCode === 0 });
      }

      await publishing;
      await this.db.setStatus(slug, 'ready');
      log.info('site ready', { slug, url });
      return { site: await this.view({ ...row, status: 'ready', wp_version: installed }), plugins };
    } catch (err) {
      log.error('site create failed; rolling back', { slug, error: err instanceof Error ? err.message : String(err) });
      // Let an in-flight certificate request finish first, or its proxy host
      // would land after the rollback and be orphaned.
      await publishing?.catch(() => {});
      await this.destroy(slug).catch(e => log.error('rollback failed', { slug, error: String(e) }));
      throw err;
    }
  }

  // ---- read -------------------------------------------------------------

  async list(): Promise<SiteView[]> {
    const rows = await this.db.listSites();
    return Promise.all(rows.map(r => this.view(r)));
  }

  async get(slug: string): Promise<SiteView> {
    const row = await this.db.getSite(slug);
    if (!row) throw new SiteError(`No site named "${slug}".`);
    return this.view(row);
  }

  // ---- update -----------------------------------------------------------

  async extend(slug: string, hours: number): Promise<SiteView> {
    const row = await this.db.getSite(slug);
    if (!row) throw new SiteError(`No site named "${slug}".`);
    const expiresAt = new Date(Date.now() + this.clampTtl(hours) * 3_600_000);
    await this.db.setExpiry(slug, expiresAt);
    return this.view({ ...row, expires_at: expiresAt });
  }

  /** Run wp-cli against a site. Args are passed as an argv array, never through a shell. */
  async wp(slug: string, args: string[]): Promise<CliResult> {
    const row = await this.db.getSite(slug);
    if (!row || row.status !== 'ready') throw new SiteError(`No ready site named "${slug}".`);
    const info = await this.docker.getContainer(containerName(slug)).inspect();
    // wp-cli must run on the site's PHP, or it can install code the site can't load.
    return this.cli(slug, row.php_version ?? this.config.DEFAULT_PHP_VERSION, info.Config.Env ?? [], args);
  }

  /**
   * Install an uploaded plugin zip on a running site. force (default) replaces
   * an installed copy, which is the rebuild-upload-reinstall loop.
   */
  async installUpload(slug: string, uploadId: string, opts: { activate?: boolean; force?: boolean }): Promise<CliResult & { upload: { upload_id: string; filename: string; sha256: string } }> {
    const { path, upload } = await this.uploads.cliPath(uploadId);
    const args = ['plugin', 'install', path];
    if (opts.force ?? true) args.push('--force');
    if (opts.activate ?? true) args.push('--activate');
    const r = await this.wp(slug, args);
    log.info('upload installed', { slug, upload: upload.id, filename: upload.filename, sha256: upload.sha256, ok: r.exitCode === 0 });
    return { ...r, upload: { upload_id: upload.id, filename: upload.filename, sha256: upload.sha256 } };
  }

  // ---- delete -----------------------------------------------------------

  async delete(slug: string): Promise<void> {
    const row = await this.db.getSite(slug);
    if (!row) throw new SiteError(`No site named "${slug}".`);
    await this.destroy(slug);
  }

  /** Remove everything a site owns. Idempotent, so it doubles as rollback and reaper. */
  private async destroy(slug: string): Promise<void> {
    await this.db.setStatus(slug, 'deleting').catch(() => {});
    const container = this.docker.getContainer(containerName(slug));
    try {
      const info = await container.inspect();
      if (info.Config.Labels?.[MANAGED_LABEL] !== 'true') {
        throw new SiteError(`Container ${containerName(slug)} is not managed by wp-sandbox; refusing to remove it.`);
      }
      // v: true also removes the anonymous /var/www/html volume.
      await container.remove({ force: true, v: true });
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode !== 404) throw err;
    }
    const row = await this.db.getSite(slug);
    if (this.npm && row && (row.npm_host_id || row.npm_cert_id)) {
      await this.npm.unpublish(row.npm_host_id, row.npm_cert_id);
    }
    await this.db.drop(dbName(slug));
    await this.db.deleteSite(slug);
    log.info('site deleted', { slug });
  }

  async reap(): Promise<string[]> {
    const now = new Date();
    const slugs = await this.db.listReapable(now, new Date(now.getTime() - 15 * 60_000));
    const reaped: string[] = [];
    for (const slug of slugs) {
      try {
        await this.destroy(slug);
        reaped.push(slug);
      } catch (err) {
        log.error('reap failed', { slug, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return reaped;
  }

  // ---- internals --------------------------------------------------------

  private async publish(slug: string): Promise<void> {
    if (!this.npm) return;
    const { hostId, certId } = await this.npm.publish(`${slug}.${this.config.BASE_DOMAIN}`);
    // Recorded straight away, so a later failure's rollback can remove them.
    await this.db.setNpm(slug, hostId, certId);
  }

  private clampTtl(hours: number | undefined): number {
    const h = hours ?? this.config.DEFAULT_TTL_HOURS;
    if (!(h > 0)) throw new SiteError('ttl_hours must be positive.');
    return Math.min(h, this.config.MAX_TTL_HOURS);
  }

  /** Shared by the site and its wp-cli runs. */
  private siteNetworking(slug: string): { NetworkMode: string; Dns: string[]; ExtraHosts?: string[] } {
    return {
      NetworkMode: this.config.SITE_NETWORK,
      Dns: this.config.SITE_DNS,
      // The host is off limits to sites, so with TLS on Traefik a site finds its
      // own URL (wp-cron) at Traefik directly instead of at the public address.
      ...(traefikTls(this.config.INGRESS) ? { ExtraHosts: [`${slug}.${this.config.BASE_DOMAIN}:${this.config.TRAEFIK_IP}`] } : {})
    };
  }

  /** Whether an address belongs to the site served at a hostname: its container, or a wp-cli run for it. */
  async isOwnAddress(host: string, ip: string): Promise<boolean> {
    const suffix = `.${this.config.BASE_DOMAIN}`;
    const slug = host.endsWith(suffix) ? host.slice(0, -suffix.length) : '';
    if (!/^[a-z0-9-]+$/.test(slug)) return false;
    const own = await this.docker.listContainers({ filters: { label: [`${MANAGED_LABEL}=true`, `${SLUG_LABEL}=${slug}`] } });
    return own.some(c => c.NetworkSettings?.Networks?.[this.config.SITE_NETWORK]?.IPAddress === ip);
  }

  private labels(slug: string): Record<string, string> {
    const router = `wps-${slug}`;
    return {
      [MANAGED_LABEL]: 'true',
      [SLUG_LABEL]: slug,
      // Traefik only serves containers with this label. Sites from 0.1.0 lack it
      // and have no visitor check, so they stop being served after an upgrade.
      'wp-sandbox.ingress': 'true',
      'traefik.enable': 'true',
      'traefik.docker.network': this.config.SITE_NETWORK,
      [`traefik.http.routers.${router}.rule`]: `Host(\`${slug}.${this.config.BASE_DOMAIN}\`)`,
      [`traefik.http.routers.${router}.middlewares`]: `${router}-access`,
      [`traefik.http.middlewares.${router}-access.forwardauth.address`]: this.config.ACCESS_CHECK_URL,
      // Only a proxy in front of Traefik gives X-Forwarded-For meaning.
      [`traefik.http.middlewares.${router}-access.forwardauth.trustForwardHeader`]: String(!traefikTls(this.config.INGRESS)),
      [`traefik.http.services.${router}.loadbalancer.server.port`]: '80',
      ...traefikRouterTls(router, this.config)
    };
  }

  private siteEnv(
    slug: string,
    dbPassword: string,
    opts: { debug: boolean; environmentType: EnvironmentType; pinCore: boolean }
  ): string[] {
    const url = this.siteUrl(slug);
    // The official wp-config-docker.php already honours X-Forwarded-Proto,
    // so only the canonical URL needs pinning here.
    const extra = [
      `define('WP_HOME', '${url}');`,
      `define('WP_SITEURL', '${url}');`,
      `define('WP_ENVIRONMENT_TYPE', '${opts.environmentType}');`,
      `define('DISALLOW_FILE_EDIT', false);`,
      ...(opts.pinCore ? [`define('WP_AUTO_UPDATE_CORE', false);`] : [])
    ].join('\n');
    return [
      `WORDPRESS_DB_HOST=${this.config.DB_HOST}`,
      `WORDPRESS_DB_NAME=${dbName(slug)}`,
      `WORDPRESS_DB_USER=${dbName(slug)}`,
      `WORDPRESS_DB_PASSWORD=${dbPassword}`,
      `WORDPRESS_DEBUG=${opts.debug ? '1' : ''}`,
      `WORDPRESS_CONFIG_EXTRA=${extra}`
    ];
  }

  private async view(row: SiteRow): Promise<SiteView> {
    let running = false;
    try {
      const info = await this.docker.getContainer(containerName(row.slug)).inspect();
      running = info.State.Running;
    } catch {
      running = false;
    }
    return {
      slug: row.slug,
      status: row.status,
      running,
      url: row.url,
      admin_url: `${row.url}/wp-admin/`,
      admin_user: row.admin_user,
      admin_email: row.admin_email,
      admin_password: row.admin_password,
      title: row.title,
      php_version: row.php_version,
      wp_version: row.wp_version,
      note: row.note,
      created_at: new Date(row.created_at).toISOString(),
      expires_at: new Date(row.expires_at).toISOString()
    };
  }

  /** The image copies WordPress into the volume on first start; wp-cli has nothing to work on until it has. */
  private async waitForCoreFiles(slug: string, timeoutMs = 90_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if ((await this.execInSite(slug, ['test', '-f', '/var/www/html/wp-config.php'])) === 0) return;
      await sleep(1000);
    }
    throw new Error(`WordPress files did not appear in ${containerName(slug)} within ${timeoutMs / 1000}s`);
  }

  /**
   * Swap the image's WordPress for another release before installing. The old
   * wp-admin and wp-includes go first so a downgrade leaves no newer files
   * behind; wp-content is overwritten in place, which keeps the release's own
   * default theme. wp-config.php is not part of the download and survives.
   */
  private async replaceCore(slug: string, php: string, env: string[], version: string): Promise<void> {
    await this.execInSite(slug, ['rm', '-rf', '/var/www/html/wp-admin', '/var/www/html/wp-includes']);
    const r = await this.cli(slug, php, env, ['core', 'download', `--version=${version}`, '--force']);
    if (r.exitCode !== 0) {
      throw new SiteError(`WordPress ${version} could not be downloaded from wordpress.org: ${tail(r.output, 400)}`);
    }
    await this.refreshCaBundle(slug);
  }

  /**
   * Older releases ship the CA bundle current at release time, and WordPress
   * uses that bundle (not the system one) for every wp_remote_* call. WP 4.7's
   * 2016 bundle predates ISRG Root X1, so plugin installs and a plugin's own
   * API calls fail with "cURL error 60" depending on the OpenSSL build. Swap in
   * the manager's current Mozilla bundle; a missing source just keeps the
   * release's own.
   */
  private async refreshCaBundle(slug: string): Promise<void> {
    let bundle: Buffer;
    try {
      bundle = readFileSync(SYSTEM_CA_BUNDLE);
    } catch (err) {
      log.warn('no system CA bundle; keeping the release bundle', { slug, error: String(err) });
      return;
    }
    const pack = tar.pack();
    pack.entry({ name: 'ca-bundle.crt', mode: 0o644, uid: 33, gid: 33 }, bundle);
    pack.finalize();
    await this.docker.getContainer(containerName(slug)).putArchive(pack, { path: '/var/www/html/wp-includes/certificates' });
  }

  private async execInSite(slug: string, cmd: string[]): Promise<number> {
    const exec = await this.docker.getContainer(containerName(slug)).exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true });
    const stream = await exec.start({});
    stream.resume();
    await new Promise(r => stream.on('end', r));
    const { ExitCode } = await exec.inspect();
    return ExitCode ?? -1;
  }

  private async cliOrThrow(slug: string, php: string, env: string[], args: string[]): Promise<CliResult> {
    const r = await this.cli(slug, php, env, args);
    if (r.exitCode !== 0) throw new Error(`wp ${args[0]} ${args[1] ?? ''} failed (exit ${r.exitCode}): ${tail(r.output)}`);
    return r;
  }

  /**
   * One-shot wp-cli container sharing the site's files and network. Runs as
   * 33:33 (www-data in the Debian-based site image) because the cli image is
   * Alpine, where www-data is 82, and would otherwise write files the site
   * cannot modify.
   */
  private async cli(slug: string, php: string, env: string[], args: string[], timeoutMs = 180_000): Promise<CliResult> {
    const container = await this.docker.createContainer({
      Image: cliImage(php),
      // The cli images keep PHP's 128M default, which older wp-cli (2.7 on PHP
      // 7.4, 2.9 on 8.0) exhausts unzipping a current release. 512M is only a ceiling.
      Cmd: ['php', '-d', 'memory_limit=512M', '/usr/local/bin/wp', ...args],
      // uid 33 has no home in the cli image, so point the cache somewhere writable.
      Env: [...env, 'WP_CLI_CACHE_DIR=/tmp/wp-cli-cache'],
      User: '33:33',
      WorkingDir: '/var/www/html',
      Labels: { [MANAGED_LABEL]: 'true', [SLUG_LABEL]: slug, 'wp-sandbox.role': 'cli' },
      HostConfig: {
        ...this.siteNetworking(slug),
        VolumesFrom: [containerName(slug)],
        // Uploaded plugin zips, read-only, for `wp plugin install /uploads/<id>.zip`.
        Binds: [`${this.config.UPLOAD_VOLUME}:${CLI_UPLOAD_MOUNT}:ro`],
        AutoRemove: false
      }
    });
    try {
      const out = new PassThrough();
      const chunks: Buffer[] = [];
      out.on('data', (c: Buffer) => chunks.push(c));
      const stream = await container.attach({ stream: true, stdout: true, stderr: true });
      container.modem.demuxStream(stream, out, out);
      await container.start();
      const result = (await Promise.race([
        container.wait(),
        sleep(timeoutMs).then(() => {
          throw new Error(`wp ${args.join(' ')} timed out after ${timeoutMs / 1000}s`);
        })
      ])) as { StatusCode: number };
      return { exitCode: result.StatusCode, output: Buffer.concat(chunks).toString('utf8').trim() };
    } finally {
      await container.remove({ force: true }).catch(() => {});
    }
  }

  private async ensureImage(image: string): Promise<void> {
    try {
      await this.docker.getImage(image).inspect();
      return;
    } catch {
      /* pull below */
    }
    log.info('pulling image', { image });
    const stream = await this.docker.pull(image);
    await new Promise<void>((resolve, reject) =>
      this.docker.modem.followProgress(stream, err => (err ? reject(err) : resolve()))
    );
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

function tail(s: string, max = 1500): string {
  return s.length > max ? `…${s.slice(-max)}` : s;
}

/**
 * Entrypoint and TLS labels for a router, by ingress mode. Shared shape with the
 * manager's own labels in compose.direct.yaml / compose.wildcard.yaml: resolver
 * "le", entrypoint "websecure".
 */
export function traefikRouterTls(router: string, config: Pick<Config, 'INGRESS' | 'BASE_DOMAIN'>): Record<string, string> {
  if (!traefikTls(config.INGRESS)) return { [`traefik.http.routers.${router}.entrypoints`]: 'web' };
  const labels: Record<string, string> = {
    [`traefik.http.routers.${router}.entrypoints`]: 'websecure',
    [`traefik.http.routers.${router}.tls.certresolver`]: 'le'
  };
  if (config.INGRESS === 'wildcard') {
    // Every router names the same wildcard, so Traefik requests it once and shares it.
    labels[`traefik.http.routers.${router}.tls.domains[0].main`] = config.BASE_DOMAIN;
    labels[`traefik.http.routers.${router}.tls.domains[0].sans`] = `*.${config.BASE_DOMAIN}`;
  }
  return labels;
}
