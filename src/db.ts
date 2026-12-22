import mysql from 'mysql2/promise';

const META_DB = 'wpsandbox';

export type UploadStatus = 'pending' | 'receiving' | 'ready' | 'failed';

export interface UploadRow {
  id: string;
  /** Secret part of the upload URL. */
  token: string;
  filename: string;
  size: number;
  sha256: string;
  status: UploadStatus;
  created_at: Date;
  url_expires_at: Date;
  /** Row and file are removed after this. Until received it equals url_expires_at. */
  expires_at: Date;
}

export type SiteStatus = 'creating' | 'ready' | 'failed' | 'deleting';

export interface SiteRow {
  slug: string;
  status: SiteStatus;
  title: string;
  url: string;
  admin_user: string;
  admin_email: string;
  admin_password: string;
  note: string | null;
  npm_host_id: number | null;
  npm_cert_id: number | null;
  /** Null only for rows written before versions were recorded. */
  php_version: string | null;
  wp_version: string | null;
  created_at: Date;
  expires_at: Date;
}

/**
 * One shared MariaDB, one database + user per site. Far lighter than a
 * database container per site, and dropping a site is two statements.
 *
 * Identifiers are derived from a validated slug (see slug.ts), never from raw
 * input, so the backtick-quoted names below cannot be injected into.
 */
export class SiteDatabases {
  private pool: mysql.Pool;

  constructor(host: string, rootPassword: string) {
    this.pool = mysql.createPool({
      host,
      user: 'root',
      password: rootPassword,
      connectionLimit: 4,
      waitForConnections: true,
      timezone: 'Z'
    });
  }

  async ping(): Promise<void> {
    await this.pool.query('SELECT 1');
  }

  async create(name: string, password: string): Promise<void> {
    await this.pool.query(`CREATE DATABASE IF NOT EXISTS \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    await this.pool.query(`CREATE USER IF NOT EXISTS ?@'%' IDENTIFIED BY ?`, [name, password]);
    await this.pool.query(`ALTER USER ?@'%' IDENTIFIED BY ?`, [name, password]);
    await this.pool.query(`GRANT ALL PRIVILEGES ON \`${name}\`.* TO ?@'%'`, [name]);
  }

  async drop(name: string): Promise<void> {
    await this.pool.query(`DROP DATABASE IF EXISTS \`${name}\``);
    await this.pool.query(`DROP USER IF EXISTS ?@'%'`, [name]);
  }

  /** Databases that look like ours, for finding leftovers after a crash. */
  async listSiteDatabases(): Promise<string[]> {
    const [rows] = await this.pool.query<mysql.RowDataPacket[]>(`SHOW DATABASES LIKE 'wps\\_%'`);
    return rows.map(r => String(Object.values(r)[0]));
  }

  // ---- metadata -------------------------------------------------------
  // Docker labels cannot change on a running container, and expiry has to,
  // so site state lives here. Its name deliberately does not match 'wps\_%'.

  async migrate(): Promise<void> {
    await this.pool.query(`CREATE DATABASE IF NOT EXISTS \`${META_DB}\``);
    await this.pool.query(`CREATE TABLE IF NOT EXISTS \`${META_DB}\`.sites (
      slug           VARCHAR(32)  NOT NULL PRIMARY KEY,
      status         VARCHAR(16)  NOT NULL,
      title          VARCHAR(200) NOT NULL,
      url            VARCHAR(255) NOT NULL,
      admin_user     VARCHAR(60)  NOT NULL,
      admin_email    VARCHAR(200) NOT NULL,
      admin_password VARCHAR(100) NOT NULL,
      note           TEXT         NULL,
      created_at     DATETIME     NOT NULL,
      expires_at     DATETIME     NOT NULL
    )`);
    await this.pool.query(`ALTER TABLE \`${META_DB}\`.sites
      ADD COLUMN IF NOT EXISTS npm_host_id INT NULL,
      ADD COLUMN IF NOT EXISTS npm_cert_id INT NULL,
      ADD COLUMN IF NOT EXISTS php_version VARCHAR(8) NULL,
      ADD COLUMN IF NOT EXISTS wp_version VARCHAR(32) NULL`);
  }

  async migrateUploads(): Promise<void> {
    await this.pool.query(`CREATE TABLE IF NOT EXISTS \`${META_DB}\`.uploads (
      id             CHAR(16)     NOT NULL PRIMARY KEY,
      token          CHAR(64)     NOT NULL UNIQUE,
      filename       VARCHAR(200) NOT NULL,
      size           BIGINT       NOT NULL,
      sha256         CHAR(64)     NOT NULL,
      status         VARCHAR(16)  NOT NULL,
      created_at     DATETIME     NOT NULL,
      url_expires_at DATETIME     NOT NULL,
      expires_at     DATETIME     NOT NULL
    )`);
  }

  async setNpm(slug: string, hostId: number, certId: number | null): Promise<void> {
    await this.pool.query(`UPDATE \`${META_DB}\`.sites SET npm_host_id = ?, npm_cert_id = ? WHERE slug = ?`, [hostId, certId, slug]);
  }

  async setWpVersion(slug: string, version: string): Promise<void> {
    await this.pool.query(`UPDATE \`${META_DB}\`.sites SET wp_version = ? WHERE slug = ?`, [version, slug]);
  }

  /** Inserting the row is the lock: a second create for the same slug fails on the primary key. */
  async insertSite(row: SiteRow): Promise<void> {
    await this.pool.query(`INSERT INTO \`${META_DB}\`.sites SET ?`, [row]);
  }

  async setStatus(slug: string, status: SiteStatus): Promise<void> {
    await this.pool.query(`UPDATE \`${META_DB}\`.sites SET status = ? WHERE slug = ?`, [status, slug]);
  }

  async setExpiry(slug: string, expiresAt: Date): Promise<boolean> {
    const [res] = await this.pool.query<mysql.ResultSetHeader>(
      `UPDATE \`${META_DB}\`.sites SET expires_at = ? WHERE slug = ?`,
      [expiresAt, slug]
    );
    return res.affectedRows > 0;
  }

  async deleteSite(slug: string): Promise<void> {
    await this.pool.query(`DELETE FROM \`${META_DB}\`.sites WHERE slug = ?`, [slug]);
  }

  async getSite(slug: string): Promise<SiteRow | undefined> {
    const [rows] = await this.pool.query<mysql.RowDataPacket[]>(`SELECT * FROM \`${META_DB}\`.sites WHERE slug = ?`, [slug]);
    return rows[0] as SiteRow | undefined;
  }

  async listSites(): Promise<SiteRow[]> {
    const [rows] = await this.pool.query<mysql.RowDataPacket[]>(`SELECT * FROM \`${META_DB}\`.sites ORDER BY created_at`);
    return rows as SiteRow[];
  }

  async countSites(): Promise<number> {
    const [rows] = await this.pool.query<mysql.RowDataPacket[]>(`SELECT COUNT(*) AS n FROM \`${META_DB}\`.sites`);
    return Number(rows[0]?.n ?? 0);
  }

  /** Expired sites, plus creates that died part-way (status stuck on 'creating'). */
  async listReapable(now: Date, staleCreateBefore: Date): Promise<string[]> {
    const [rows] = await this.pool.query<mysql.RowDataPacket[]>(
      `SELECT slug FROM \`${META_DB}\`.sites WHERE expires_at < ? OR (status = 'creating' AND created_at < ?)`,
      [now, staleCreateBefore]
    );
    return rows.map(r => String(r.slug));
  }

  // ---- uploads --------------------------------------------------------

  async insertUpload(u: UploadRow): Promise<void> {
    await this.pool.query(`INSERT INTO \`${META_DB}\`.uploads SET ?`, [u]);
  }

  /** Claims a pending upload for receiving. Only one caller can win, which makes the URL single-use. */
  async claimUpload(token: string, now: Date): Promise<UploadRow | undefined> {
    const [res] = await this.pool.query<mysql.ResultSetHeader>(
      `UPDATE \`${META_DB}\`.uploads SET status = 'receiving' WHERE token = ? AND status = 'pending' AND url_expires_at > ?`,
      [token, now]
    );
    if (res.affectedRows !== 1) return undefined;
    const [rows] = await this.pool.query<mysql.RowDataPacket[]>(`SELECT * FROM \`${META_DB}\`.uploads WHERE token = ?`, [token]);
    return rows[0] as UploadRow | undefined;
  }

  async finishUpload(id: string, status: UploadStatus, expiresAt: Date): Promise<void> {
    await this.pool.query(`UPDATE \`${META_DB}\`.uploads SET status = ?, expires_at = ? WHERE id = ?`, [status, expiresAt, id]);
  }

  async getUpload(id: string): Promise<UploadRow | undefined> {
    const [rows] = await this.pool.query<mysql.RowDataPacket[]>(`SELECT * FROM \`${META_DB}\`.uploads WHERE id = ?`, [id]);
    return rows[0] as UploadRow | undefined;
  }

  async listUploads(): Promise<UploadRow[]> {
    const [rows] = await this.pool.query<mysql.RowDataPacket[]>(`SELECT * FROM \`${META_DB}\`.uploads ORDER BY created_at`);
    return rows as UploadRow[];
  }

  async expiredUploads(now: Date): Promise<string[]> {
    const [rows] = await this.pool.query<mysql.RowDataPacket[]>(
      `SELECT id FROM \`${META_DB}\`.uploads WHERE expires_at < ?`,
      [now]
    );
    return rows.map(r => String(r.id));
  }

  async deleteUpload(id: string): Promise<void> {
    await this.pool.query(`DELETE FROM \`${META_DB}\`.uploads WHERE id = ?`, [id]);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
