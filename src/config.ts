import { z } from 'zod';

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(8080),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),

  /** Static bearer for /mcp. Generate with: openssl rand -hex 32 */
  MCP_TOKEN: z.string().min(32, 'MCP_TOKEN must be at least 32 characters'),

  /** Sites are served at https://<slug>.<BASE_DOMAIN>. */
  BASE_DOMAIN: z.string().min(3),
  /**
   * How sites reach the internet:
   * - direct:   Traefik owns :80/:443 and gets a Let's Encrypt cert per site (HTTP-01).
   * - wildcard: Traefik owns :443 with one *.BASE_DOMAIN cert (DNS-01).
   * - proxy:    Traefik speaks plain http; your own reverse proxy terminates TLS.
   * - npm:      like proxy, and the manager adds a host + cert per site in Nginx Proxy Manager.
   * Unset: npm when NPM_* credentials are present, else proxy.
   */
  INGRESS: z.enum(['direct', 'wildcard', 'proxy', 'npm']).optional(),
  /** Scheme the outside world uses, in proxy/npm modes. direct and wildcard are always https. */
  PUBLIC_SCHEME: z.enum(['http', 'https']).default('https'),

  /** Docker network shared by Traefik, MariaDB and every site. */
  SITE_NETWORK: z.string().default('wp-sandbox'),
  /**
   * PHP versions a site may run on. Each needs wordpress:php<v>-apache and
   * wordpress:cli-php<v> on Docker Hub; the default's images are pulled at
   * startup, the rest in the background.
   */
  PHP_VERSIONS: z
    .string()
    .default('7.4,8.0,8.1,8.2,8.3,8.4,8.5')
    .transform(s => s.split(',').map(v => v.trim()).filter(Boolean)),
  DEFAULT_PHP_VERSION: z.string().default('8.3'),

  DB_HOST: z.string().default('mariadb'),
  DB_ROOT_PASSWORD: z.string().min(16),

  DEFAULT_TTL_HOURS: z.coerce.number().positive().default(72),
  MAX_TTL_HOURS: z.coerce.number().positive().default(24 * 30),
  MAX_SITES: z.coerce.number().int().positive().default(15),
  /** Default admin email for new sites when the caller gives none. Default admin@BASE_DOMAIN. */
  DEFAULT_ADMIN_EMAIL: z.string().email().optional(),
  /**
   * Admin password for new sites when the caller gives none. Unset = a random
   * one per site, which is the safe choice: sites are public and their names
   * show up in certificate transparency logs within minutes.
   */
  DEFAULT_ADMIN_PASSWORD: z.string().min(8).optional(),

  /**
   * Nginx Proxy Manager API. When set, each site gets its own proxy host and
   * Let's Encrypt certificate. Unset = sites are reachable only by sending
   * the Host header to Traefik directly (local testing).
   */
  NPM_URL: z.string().url().optional(),
  NPM_EMAIL: z.string().optional(),
  NPM_PASSWORD: z.string().optional(),
  /** Where NPM should forward site traffic: Traefik's published address (host and port). */
  NPM_FORWARD_HOST: z.string().optional(),
  NPM_FORWARD_PORT: z.coerce.number().int().positive().default(80),

  /**
   * Plugin uploads. create_upload hands out a one-time PUT URL on UPLOAD_URL_BASE:
   * the manager's address as the MCP client's machine sees it. Default in direct
   * and wildcard modes: https://BASE_DOMAIN, where Traefik publishes the manager.
   * Required in proxy/npm modes. Files land in UPLOAD_DIR, which is the named
   * volume UPLOAD_VOLUME, mounted read-only at /uploads in every wp-cli container.
   */
  UPLOAD_URL_BASE: z.string().url().optional(),
  UPLOAD_DIR: z.string().default('/data/uploads'),
  UPLOAD_VOLUME: z.string().default('wp-sandbox-uploads'),
  MAX_UPLOAD_MB: z.coerce.number().positive().default(50),
  /** How long an upload URL can be used. */
  UPLOAD_URL_MINUTES: z.coerce.number().positive().default(10),
  /** How long a received zip stays installable, so one build can go to several sites. */
  UPLOAD_TTL_HOURS: z.coerce.number().positive().default(24),

  REAP_INTERVAL_SECONDS: z.coerce.number().int().positive().default(300)
});

type Parsed = z.infer<typeof schema>;
export type Ingress = NonNullable<Parsed['INGRESS']>;

/** Parsed settings with the derived defaults filled in. */
export type Config = Omit<Parsed, 'INGRESS' | 'UPLOAD_URL_BASE' | 'DEFAULT_ADMIN_EMAIL'> & {
  INGRESS: Ingress;
  UPLOAD_URL_BASE: string;
  DEFAULT_ADMIN_EMAIL: string;
};

/** Ingress modes where Traefik terminates TLS itself. */
export function traefikTls(ingress: Ingress): boolean {
  return ingress === 'direct' || ingress === 'wildcard';
}

export function siteImage(php: string): string {
  return `wordpress:php${php}-apache`;
}

export function cliImage(php: string): string {
  return `wordpress:cli-php${php}`;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map(i => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid configuration:\n${lines.join('\n')}`);
  }
  const d = parsed.data;
  const problems: string[] = [];
  if (!d.PHP_VERSIONS.includes(d.DEFAULT_PHP_VERSION)) {
    problems.push(`DEFAULT_PHP_VERSION ${d.DEFAULT_PHP_VERSION} is not in PHP_VERSIONS`);
  }
  const hasNpm = Boolean(d.NPM_URL && d.NPM_EMAIL && d.NPM_PASSWORD);
  const ingress: Ingress = d.INGRESS ?? (hasNpm ? 'npm' : 'proxy');
  if (ingress === 'npm' && !hasNpm) problems.push('INGRESS=npm needs NPM_URL, NPM_EMAIL and NPM_PASSWORD');
  if (ingress === 'npm' && !d.NPM_FORWARD_HOST) problems.push("INGRESS=npm needs NPM_FORWARD_HOST: Traefik's address as NPM reaches it");
  const tls = traefikTls(ingress);
  const uploadBase = d.UPLOAD_URL_BASE ?? (tls ? `https://${d.BASE_DOMAIN}` : undefined);
  if (!uploadBase) {
    problems.push(`UPLOAD_URL_BASE is required with INGRESS=${ingress}: the manager's URL as the MCP client sees it, e.g. http://10.0.0.5:8102`);
  }
  if (problems.length) throw new Error(`Invalid configuration:\n${problems.map(p => `  ${p}`).join('\n')}`);
  return {
    ...d,
    INGRESS: ingress,
    PUBLIC_SCHEME: tls ? 'https' : d.PUBLIC_SCHEME,
    UPLOAD_URL_BASE: uploadBase!,
    DEFAULT_ADMIN_EMAIL: d.DEFAULT_ADMIN_EMAIL ?? `admin@${d.BASE_DOMAIN}`
  };
}
