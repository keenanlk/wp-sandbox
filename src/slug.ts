import { randomBytes } from 'node:crypto';

/** DNS label safe, short enough to leave room for prefixes in container and DB names (MariaDB user names cap at 80, DB names at 64). */
export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/;

export function isValidSlug(slug: string): boolean {
  return SLUG_RE.test(slug);
}

export function randomSlug(): string {
  return `wp-${randomBytes(3).toString('hex')}`;
}

export function containerName(slug: string): string {
  return `wps-${slug}`;
}

/** Database and DB user share one name. Hyphens become underscores so it needs no quoting outside backticks. */
export function dbName(slug: string): string {
  return `wps_${slug.replace(/-/g, '_')}`;
}

/** URL-safe, no ambiguous characters, ~119 bits. */
export function randomPassword(length = 20): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(length);
  let out = '';
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}
