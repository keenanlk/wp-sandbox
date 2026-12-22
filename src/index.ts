import express, { type NextFunction, type Request, type Response } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { VisitorAccess } from './access.js';
import { loadConfig, type Config } from './config.js';
import { SiteDatabases } from './db.js';
import { log, setLogLevel } from './logger.js';
import { createMcpServer, SERVER_INFO } from './mcp.js';
import { NpmClient } from './npm.js';
import { SiteManager } from './sites.js';
import { UploadRejected, UploadStore } from './uploads.js';

function die(message: string): never {
  process.stderr.write(`\n${message}\n\n`);
  process.exit(1);
}

function bearer(token: string) {
  const expected = Buffer.from(`Bearer ${token}`);
  return (req: Request, res: Response, next: NextFunction): void => {
    const got = Buffer.from(req.headers.authorization ?? '');
    if (got.length === expected.length && timingSafeEqual(got, expected)) return next();
    res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'unauthorized' });
  };
}

async function waitForDb(db: SiteDatabases): Promise<void> {
  // MariaDB takes a few seconds on first boot; compose healthchecks cover the
  // normal case, this covers a manual restart of the database alone.
  for (let i = 0; i < 30; i++) {
    try {
      await db.ping();
      return;
    } catch {
      await new Promise(r => setTimeout(r, 2000));
    }
  }
  await db.ping();
}

async function main(): Promise<void> {
  let config: Config;
  try {
    config = loadConfig();
  } catch (err) {
    die(err instanceof Error ? err.message : String(err));
  }
  setLogLevel(config.LOG_LEVEL);

  const db = new SiteDatabases(config.DB_HOST, config.DB_ROOT_PASSWORD);
  const npm =
    config.INGRESS === 'npm' && config.NPM_URL && config.NPM_EMAIL && config.NPM_PASSWORD && config.NPM_FORWARD_HOST
      ? new NpmClient({
          url: config.NPM_URL,
          email: config.NPM_EMAIL,
          password: config.NPM_PASSWORD,
          baseDomain: config.BASE_DOMAIN,
          forwardHost: config.NPM_FORWARD_HOST,
          forwardPort: config.NPM_FORWARD_PORT,
          certificateId: config.NPM_CERTIFICATE_ID
        })
      : undefined;
  log.info('ingress', { mode: config.INGRESS, uploadUrlBase: config.UPLOAD_URL_BASE });
  const uploads = new UploadStore(config, db);
  const sites = new SiteManager(config, db, uploads, npm);
  try {
    await waitForDb(db);
    await sites.probe();
    await uploads.probe();
  } catch (err) {
    die(`Startup check failed.\n  ${err instanceof Error ? err.message : String(err)}`);
  }

  const access = new VisitorAccess(config, (host, ip) => sites.isOwnAddress(host, ip));
  await access.start();

  const app = express();
  app.disable('x-powered-by');

  app.get('/health', async (_req, res) => {
    try {
      await db.ping();
      res.json({ status: 'ok', server: SERVER_INFO.name, version: SERVER_INFO.version });
    } catch {
      res.status(503).json({ status: 'degraded', reason: 'database unreachable' });
    }
  });

  // Traefik asks here before passing any request to a site.
  app.all('/internal/access', access.handler);

  // One-time plugin upload URLs from create_upload. The 64-hex token in the
  // path is the credential; it is single-use and expires in minutes. Only
  // reachable on the tailnet, like /mcp.
  app.put('/uploads/:token', async (req, res) => {
    const len = req.headers['content-length'];
    try {
      const view = await uploads.receive(String(req.params.token), req, len === undefined ? undefined : Number(len));
      res.status(201).json(view);
    } catch (err) {
      if (err instanceof UploadRejected) {
        res.status(err.status).json({ error: err.message });
      } else {
        log.error('upload failed', { error: err instanceof Error ? err.message : String(err) });
        res.status(500).json({ error: 'upload failed' });
      }
    }
  });

  // Stateless: a server and transport per request, as in arr-mcp.
  const mcp = express.Router();
  mcp.use(bearer(config.MCP_TOKEN));
  mcp.use(express.json({ limit: '1mb' }));
  mcp.all('/', async (req, res) => {
    const server = createMcpServer(sites, uploads);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      log.error('mcp request failed', { error: err instanceof Error ? (err.stack ?? err.message) : String(err) });
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
      }
    }
  });
  app.use('/mcp', mcp);
  // Malformed JSON bodies: answer as JSON-RPC instead of Express's HTML page and stack trace.
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if ((err as { type?: string }).type === 'entity.parse.failed') {
      res.status(400).json({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });
      return;
    }
    next(err);
  });
  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  const httpServer = app.listen(config.PORT, () => {
    log.info('wp-sandbox listening', { port: config.PORT, baseDomain: config.BASE_DOMAIN });
  });

  const reapTimer = setInterval(() => {
    sites
      .reap()
      .then(reaped => reaped.length && log.info('reaped expired sites', { reaped }))
      .catch(err => log.error('reaper failed', { error: err instanceof Error ? err.message : String(err) }));
    uploads
      .reap()
      .then(removed => removed.length && log.info('reaped expired uploads', { removed }))
      .catch(err => log.error('upload reaper failed', { error: err instanceof Error ? err.message : String(err) }));
  }, config.REAP_INTERVAL_SECONDS * 1000);
  reapTimer.unref();

  const shutdown = (signal: string): void => {
    log.info('shutting down', { signal });
    clearInterval(reapTimer);
    setTimeout(() => process.exit(1), 10_000).unref();
    httpServer.close(() => {
      db.close().finally(() => process.exit(0));
    });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch(err => die(`wp-sandbox failed to start.\n  ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`));
