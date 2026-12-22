import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import type { Request, Response } from 'express';
import { traefikTls, type Config } from './config.js';
import { log } from './logger.js';

const REFRESH_MS = 60_000;

/** "::ffff:1.2.3.4" is how a dual-stack socket reports 1.2.3.4. */
function normalize(ip: string): string {
  const s = ip.trim();
  return s.toLowerCase().startsWith('::ffff:') && isIP(s.slice(7)) === 4 ? s.slice(7) : s;
}

/**
 * Who may open sandbox sites. Traefik asks before every request (forwardAuth),
 * so nothing reaches WordPress from an address that isn't listed.
 */
export class VisitorAccess {
  private readonly open: boolean;
  private readonly fixed = new BlockList();
  private readonly hostnames: string[] = [];
  /** Current addresses per hostname. A failed lookup keeps the last good answer. */
  private readonly resolved = new Map<string, Set<string>>();

  constructor(
    private readonly config: Config,
    /** The address of a site's own container, for WordPress calling itself (wp-cron). */
    private readonly siteAddress: (host: string) => Promise<string | undefined>
  ) {
    this.open = config.ALLOWED_VISITORS.includes('*');
    for (const entry of config.ALLOWED_VISITORS) {
      if (entry === '*') continue;
      const [addr, prefix] = entry.split('/') as [string, string | undefined];
      const family = isIP(addr);
      if (!family) this.hostnames.push(entry);
      else if (prefix === undefined) this.fixed.addAddress(addr, family === 4 ? 'ipv4' : 'ipv6');
      else this.fixed.addSubnet(addr, Number(prefix), family === 4 ? 'ipv4' : 'ipv6');
    }
  }

  async start(): Promise<void> {
    if (this.open) log.warn('ALLOWED_VISITORS=*: sites are open to the whole internet. Old WordPress versions get taken over within minutes.');
    else if (!this.config.ALLOWED_VISITORS.length) log.warn('ALLOWED_VISITORS is empty: nobody can open sandbox sites. List your addresses in .env.');
    await this.refresh();
    if (this.hostnames.length) setInterval(() => void this.refresh(), REFRESH_MS).unref();
  }

  private async refresh(): Promise<void> {
    await Promise.all(
      this.hostnames.map(async name => {
        try {
          const found = await lookup(name, { all: true });
          this.resolved.set(name, new Set(found.map(a => normalize(a.address))));
        } catch (err) {
          log.warn('allowed visitor hostname did not resolve', { name, error: err instanceof Error ? err.message : String(err) });
        }
      })
    );
  }

  /**
   * The visitor's address. Traefik appends the address it saw to
   * X-Forwarded-For; behind a proxy, the entry before that is the one the proxy
   * added. Anything further left came from the visitor and can be forged.
   */
  clientIp(forwardedFor: string | undefined): string | undefined {
    const chain = (forwardedFor ?? '').split(',').map(normalize).filter(Boolean);
    const ip = chain[chain.length - 1 - this.config.TRUSTED_PROXY_HOPS];
    return ip && isIP(ip) ? ip : undefined;
  }

  allows(ip: string): boolean {
    if (this.fixed.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4')) return true;
    for (const set of this.resolved.values()) if (set.has(ip)) return true;
    return false;
  }

  handler = async (req: Request, res: Response): Promise<void> => {
    if (this.open) return void res.status(204).end();
    const ip = this.clientIp(req.get('x-forwarded-for'));
    if (ip && this.allows(ip)) return void res.status(204).end();
    // With TLS on Traefik a site reaches its own URL directly, from its own container address.
    if (ip && traefikTls(this.config.INGRESS) && ip === (await this.siteAddress(req.get('x-forwarded-host') ?? ''))) {
      return void res.status(204).end();
    }
    log.debug('visitor refused', { ip, host: req.get('x-forwarded-host') });
    res
      .status(403)
      .type('text/plain')
      .send(`This is a private test site. Your address (${ip ?? 'unknown'}) is not on its list.\n\nIf the server is yours, add the address to ALLOWED_VISITORS in wp-sandbox's .env and run: docker compose up -d\n`);
  };
}
