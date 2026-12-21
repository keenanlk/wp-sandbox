import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { chmod, readdir, rename, rm, open } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import type { Config } from './config.js';
import type { SiteDatabases, UploadRow } from './db.js';
import { log } from './logger.js';
import { SiteError } from './errors.js';

/** Where the uploads volume appears inside wp-cli containers. */
export const CLI_UPLOAD_MOUNT = '/uploads';

const SHA_RE = /^[a-f0-9]{64}$/;
const ID_RE = /^[a-f0-9]{16}$/;
const TOKEN_RE = /^[a-f0-9]{64}$/;
const FILENAME_RE = /^[A-Za-z0-9._-]{1,200}$/;
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

export interface UploadTicket {
  upload_id: string;
  upload_url: string;
  expires_at: string;
  command: string;
}

export interface UploadView {
  upload_id: string;
  filename: string;
  size: number;
  sha256: string;
  status: string;
  expires_at: string;
}

/** Thrown while receiving; carries the HTTP status to answer with. */
export class UploadRejected extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
  }
}

/**
 * Plugin zips get to the server without passing through the model: create()
 * hands out a single-use PUT URL, the client sends the file straight from
 * disk, and receive() checks size, sha256 and zip signature before keeping it.
 */
export class UploadStore {
  constructor(
    private config: Config,
    private db: SiteDatabases
  ) {}

  async probe(): Promise<void> {
    await this.db.migrateUploads();
    // Fails at startup, not on the first upload, if the volume isn't writable.
    const probe = join(this.config.UPLOAD_DIR, '.write-test');
    await (await open(probe, 'w')).close();
    await rm(probe);
  }

  async create(input: { filename: string; size: number; sha256: string }): Promise<UploadTicket> {
    const sha256 = input.sha256.toLowerCase();
    if (!FILENAME_RE.test(input.filename)) throw new SiteError('filename: letters, digits, dots, dashes and underscores only.');
    if (!SHA_RE.test(sha256)) throw new SiteError('sha256 must be 64 hex characters.');
    const max = this.config.MAX_UPLOAD_MB * 1024 * 1024;
    if (!Number.isInteger(input.size) || input.size <= 0) throw new SiteError('size must be a positive whole number of bytes.');
    if (input.size > max) throw new SiteError(`File is larger than the ${this.config.MAX_UPLOAD_MB} MB upload limit.`);

    const now = new Date();
    const urlExpires = new Date(now.getTime() + this.config.UPLOAD_URL_MINUTES * 60_000);
    const row: UploadRow = {
      id: randomBytes(8).toString('hex'),
      token: randomBytes(32).toString('hex'),
      filename: input.filename,
      size: input.size,
      sha256,
      status: 'pending',
      created_at: now,
      url_expires_at: urlExpires,
      expires_at: urlExpires
    };
    await this.db.insertUpload(row);
    const url = `${this.config.UPLOAD_URL_BASE.replace(/\/$/, '')}/uploads/${row.token}`;
    log.info('upload created', { id: row.id, filename: row.filename, size: row.size, sha256 });
    return {
      upload_id: row.id,
      upload_url: url,
      expires_at: urlExpires.toISOString(),
      command: `curl -fsS -T ${shellQuote(input.filename)} '${url}'`
    };
  }

  /** Stream a PUT body to disk, verifying it on the way. */
  async receive(token: string, body: Readable, contentLength: number | undefined): Promise<UploadView> {
    if (!TOKEN_RE.test(token)) throw new UploadRejected(404, 'Unknown or expired upload URL.');
    const row = await this.db.claimUpload(token, new Date());
    if (!row) throw new UploadRejected(404, 'Unknown, expired or already used upload URL. Call create_upload again.');

    const part = join(this.config.UPLOAD_DIR, `${row.id}.zip.part`);
    const final = this.filePath(row.id);
    const fail = async (status: number, message: string): Promise<never> => {
      body.resume(); // drain whatever is left so the client sees our answer
      await rm(part, { force: true });
      await this.db.finishUpload(row.id, 'failed', new Date(Date.now() + 60 * 60_000));
      log.warn('upload rejected', { id: row.id, reason: message });
      throw new UploadRejected(status, message);
    };

    if (contentLength !== undefined && contentLength !== row.size) {
      return fail(400, `Body is ${contentLength} bytes but create_upload declared ${row.size}.`);
    }

    const hash = createHash('sha256');
    let received = 0;
    let head = Buffer.alloc(0);
    const out = createWriteStream(part, { mode: 0o644 });
    try {
      for await (const chunk of body as AsyncIterable<Buffer>) {
        received += chunk.length;
        if (received > row.size) {
          out.destroy();
          return fail(413, `Body is larger than the declared ${row.size} bytes.`);
        }
        if (head.length < 4) head = Buffer.concat([head, chunk.subarray(0, 4 - head.length)]);
        hash.update(chunk);
        if (!out.write(chunk)) await new Promise<void>(r => out.once('drain', () => r()));
      }
      await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
    } catch (err) {
      out.destroy();
      if (err instanceof UploadRejected) throw err;
      return fail(400, `Upload interrupted: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (received !== row.size) return fail(400, `Received ${received} bytes but create_upload declared ${row.size}.`);
    const digest = hash.digest('hex');
    if (digest !== row.sha256) return fail(400, `sha256 mismatch: received ${digest}.`);
    if (!head.equals(ZIP_MAGIC)) return fail(415, 'Not a zip file.');

    await rename(part, final);
    await chmod(final, 0o644); // wp-cli reads it as uid 33
    const expires = new Date(Date.now() + this.config.UPLOAD_TTL_HOURS * 3_600_000);
    await this.db.finishUpload(row.id, 'ready', expires);
    log.info('upload received', { id: row.id, filename: row.filename, size: received, sha256: digest });
    return this.view({ ...row, status: 'ready', expires_at: expires });
  }

  /** The zip's path inside a wp-cli container, or a SiteError saying why it can't be used. */
  async cliPath(id: string): Promise<{ path: string; upload: UploadRow }> {
    if (!ID_RE.test(id)) throw new SiteError(`Invalid upload id "${id}".`);
    const row = await this.db.getUpload(id);
    if (!row || new Date(row.expires_at) < new Date()) throw new SiteError(`No upload "${id}" (it may have expired).`);
    if (row.status === 'pending') throw new SiteError(`Upload ${id} has not been received yet: PUT the file to its upload_url first.`);
    if (row.status !== 'ready') throw new SiteError(`Upload ${id} failed (${row.status}). Create a new upload.`);
    return { path: `${CLI_UPLOAD_MOUNT}/${id}.zip`, upload: row };
  }

  async list(): Promise<UploadView[]> {
    return (await this.db.listUploads()).map(r => this.view(r));
  }

  /** Expired rows and their files, plus any file with no row (crash mid-upload). */
  async reap(): Promise<string[]> {
    const removed: string[] = [];
    for (const id of await this.db.expiredUploads(new Date())) {
      await rm(this.filePath(id), { force: true });
      await rm(join(this.config.UPLOAD_DIR, `${id}.zip.part`), { force: true });
      await this.db.deleteUpload(id);
      removed.push(id);
    }
    const known = new Set((await this.db.listUploads()).map(r => r.id));
    for (const f of await readdir(this.config.UPLOAD_DIR)) {
      const id = f.split('.')[0]!;
      if (ID_RE.test(id) && !known.has(id)) await rm(join(this.config.UPLOAD_DIR, f), { force: true });
    }
    return removed;
  }

  private filePath(id: string): string {
    return join(this.config.UPLOAD_DIR, `${id}.zip`);
  }

  private view(r: UploadRow): UploadView {
    return {
      upload_id: r.id,
      filename: r.filename,
      size: Number(r.size),
      sha256: r.sha256,
      status: r.status,
      expires_at: new Date(r.expires_at).toISOString()
    };
  }
}

function shellQuote(s: string): string {
  return /^[A-Za-z0-9._-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}
