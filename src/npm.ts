import { log } from './logger.js';

/**
 * Nginx Proxy Manager API, used for one thing: a proxy host plus a Let's
 * Encrypt certificate per site, and removing both again.
 *
 * Guard rail: every write checks that the host or certificate covers exactly
 * one name and that it is under the sandbox domain. Whatever the NPM user is
 * allowed to see, this code can only change sandbox entries.
 */
export interface NpmConfig {
  url: string;
  email: string;
  password: string;
  /** Sites' parent domain, e.g. sandbox.example.com */
  baseDomain: string;
  /** Where NPM forwards site traffic: the Traefik entrypoint. */
  forwardHost: string;
  forwardPort: number;
  /** An existing *.baseDomain certificate to use for every site instead of one each. */
  certificateId?: number;
}

interface ProxyHost {
  id: number;
  domain_names: string[];
  certificate_id: number;
}

interface Certificate {
  id: number;
  domain_names: string[];
  expires_on?: string;
}

export class NpmError extends Error {}

export class NpmClient {
  private token?: { value: string; expires: number };
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private cfg: NpmConfig) {}

  async probe(): Promise<void> {
    await this.login();
    await this.request('GET', '/api/nginx/proxy-hosts');
    if (this.cfg.certificateId) {
      const cert = await this.request<Certificate>('GET', `/api/nginx/certificates/${this.cfg.certificateId}`);
      if (!cert.domain_names.includes(`*.${this.cfg.baseDomain}`)) {
        throw new NpmError(`NPM_CERTIFICATE_ID ${this.cfg.certificateId} does not cover *.${this.cfg.baseDomain}`);
      }
    }
  }

  /** Proxy host + certificate for one site. Returns ids so they can be removed later. */
  publish(domain: string): Promise<{ hostId: number; certId: number | null }> {
    return this.exclusive(() => this.doPublish(domain));
  }

  private async doPublish(domain: string): Promise<{ hostId: number; certId: number | null }> {
    this.assertOurs([domain]);
    // The host goes in first, without TLS, so NPM is already answering for the
    // name; HTTP-01 itself is served by NPM's own catch-all.
    const existing = (await this.hosts()).find(h => h.domain_names.includes(domain));
    if (existing) throw new NpmError(`NPM already has a proxy host for ${domain} (id ${existing.id})`);

    const host = await this.request<ProxyHost>('POST', '/api/nginx/proxy-hosts', {
      domain_names: [domain],
      forward_scheme: 'http',
      forward_host: this.cfg.forwardHost,
      forward_port: this.cfg.forwardPort,
      access_list_id: 0,
      certificate_id: 0,
      ssl_forced: false,
      caching_enabled: false,
      block_exploits: true,
      allow_websocket_upgrade: false,
      http2_support: false,
      hsts_enabled: false,
      hsts_subdomains: false,
      // Plugin zip uploads through wp-admin.
      advanced_config: 'client_max_body_size 128m;',
      locations: [],
      meta: { letsencrypt_agree: false, dns_challenge: false }
    });

    // Only a certificate made here is recorded, so a shared one is never deleted.
    let certId: number | null = null;
    try {
      if (this.cfg.certificateId) {
        await this.request('PUT', `/api/nginx/proxy-hosts/${host.id}`, {
          certificate_id: this.cfg.certificateId,
          ssl_forced: true,
          http2_support: true
        });
        log.info('npm published', { domain, hostId: host.id, certId: 'shared' });
        return { hostId: host.id, certId: null };
      }
      const cert = await this.request<Certificate>(
        'POST',
        '/api/nginx/certificates',
        // NPM 2.15+ takes no email: it uses the Let's Encrypt account it already has.
        { provider: 'letsencrypt', nice_name: domain, domain_names: [domain], meta: { dns_challenge: false } },
        180_000
      );
      certId = cert.id;
      await this.request('PUT', `/api/nginx/proxy-hosts/${host.id}`, {
        certificate_id: cert.id,
        ssl_forced: true,
        http2_support: true
      });
    } catch (err) {
      await this.doUnpublish(host.id, certId).catch(e => log.error('npm rollback failed', { domain, error: String(e) }));
      throw err;
    }
    log.info('npm published', { domain, hostId: host.id, certId });
    return { hostId: host.id, certId };
  }

  /** Remove a site's proxy host and certificate. Missing ids are fine; foreign ones are refused. */
  unpublish(hostId: number | null, certId: number | null): Promise<void> {
    return this.exclusive(() => this.doUnpublish(hostId, certId));
  }

  private async doUnpublish(hostId: number | null, certId: number | null): Promise<void> {
    if (hostId) {
      const host = await this.request<ProxyHost>('GET', `/api/nginx/proxy-hosts/${hostId}`).catch(notFound);
      if (host) {
        this.assertOurs(host.domain_names);
        await this.request('DELETE', `/api/nginx/proxy-hosts/${hostId}`);
      }
    }
    // A certificate can't be deleted while a host uses it, hence this order.
    if (certId) {
      const cert = await this.request<Certificate>('GET', `/api/nginx/certificates/${certId}`).catch(notFound);
      if (cert) {
        this.assertOurs(cert.domain_names);
        await this.request('DELETE', `/api/nginx/certificates/${certId}`);
      }
    }
  }

  /**
   * One change to NPM at a time. It doesn't lock against itself: certbot refuses
   * to run twice at once, and a host being rewritten fails another's nginx test.
   */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn);
    this.queue = result.catch(() => {});
    return result;
  }

  private assertOurs(names: string[]): void {
    const suffix = `.${this.cfg.baseDomain.toLowerCase()}`;
    const label = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
    const ok =
      names.length === 1 &&
      names[0]!.toLowerCase().endsWith(suffix) &&
      label.test(names[0]!.toLowerCase().slice(0, -suffix.length));
    if (!ok) throw new NpmError(`Refusing to touch NPM entry for ${names.join(', ')}: not a single sandbox name`);
  }

  private hosts(): Promise<ProxyHost[]> {
    return this.request<ProxyHost[]>('GET', '/api/nginx/proxy-hosts');
  }

  private async login(): Promise<string> {
    if (this.token && this.token.expires > Date.now() + 60_000) return this.token.value;
    const res = await fetch(new URL('/api/tokens', this.cfg.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identity: this.cfg.email, secret: this.cfg.password }),
      signal: AbortSignal.timeout(15_000)
    });
    if (!res.ok) throw new NpmError(`NPM login failed: HTTP ${res.status}`);
    const body = (await res.json()) as { token: string; expires: string };
    this.token = { value: body.token, expires: Date.parse(body.expires) || Date.now() + 3_600_000 };
    return body.token;
  }

  private async request<T = unknown>(method: string, path: string, body?: unknown, timeoutMs = 20_000): Promise<T> {
    const token = await this.login();
    const res = await fetch(new URL(path, this.cfg.url), {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = text;
      try {
        msg = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? text;
      } catch {
        /* keep raw text */
      }
      const err = new NpmError(`NPM ${method} ${path}: HTTP ${res.status}: ${msg.slice(0, 500)}`);
      (err as NpmError & { status?: number }).status = res.status;
      throw err;
    }
    return (text ? JSON.parse(text) : undefined) as T;
  }
}

function notFound(err: unknown): undefined {
  if ((err as { status?: number }).status === 404) return undefined;
  throw err;
}
