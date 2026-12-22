/**
 * Login and sessions (FR-01 · G12).
 *
 * Schema (web/db/schema.sql): users(id, username, password_hash, role 'staff'|'reviewer'|'admin', site_code)
 * and sessions(token, user_id, expires_at). `sessions.token` stores SHA-256(hex) of the cookie value,
 * never the raw token.
 *
 * Password hash format (node:crypto scrypt, no extra dependency):
 *   scrypt$<N>$<r>$<p>$<salt base64url>$<hash base64url>
 * Use `hashPassword()` (or `node -e` with the same parameters) when seeding users.
 *
 * DB and Next.js modules are imported lazily so the pure helpers can be unit-tested without them.
 */
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export type Role = 'staff' | 'reviewer' | 'admin';
export const ROLES: readonly Role[] = ['staff', 'reviewer', 'admin'];

export interface SessionUser {
  id: number;
  username: string;
  role: Role;
  /** U1 / U2 for staff; null for reviewer/admin. */
  unit: string | null;
}

export const SESSION_COOKIE = 'sg_session';
export const SESSION_TTL_SECONDS = 12 * 60 * 60;

export function sessionCookieOptions(maxAge: number = SESSION_TTL_SECONDS) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    // The app is served over plain http on 127.0.0.1:3430; enable with COOKIE_SECURE=1 behind TLS.
    secure: process.env.COOKIE_SECURE === '1',
    path: '/',
    maxAge,
  };
}

// ---------------------------------------------------------------------------
// Passwords
// ---------------------------------------------------------------------------

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;

export function hashPassword(password: string, salt: Buffer = randomBytes(16)): string {
  const key = scryptSync(password, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return ['scrypt', SCRYPT_N, SCRYPT_R, SCRYPT_P, salt.toString('base64url'), key.toString('base64url')].join('$');
}

/** Constant-time check of a password against a stored `scrypt$…` hash. Unknown formats → false. */
export function verifyPassword(password: string, stored: string | null | undefined): boolean {
  const parts = typeof stored === 'string' ? stored.split('$') : [];
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    // Burn similar time so unknown users and wrong passwords look alike.
    scryptSync(password, 'sitegate-dummy-salt', SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
    return false;
  }
  const [, n, r, p, saltB64, hashB64] = parts;
  const N = Number(n);
  const R = Number(r);
  const P = Number(p);
  if (![N, R, P].every((x) => Number.isSafeInteger(x) && x > 0) || N > 1 << 20) return false;
  let expected: Buffer;
  try {
    expected = Buffer.from(hashB64, 'base64url');
    if (expected.length < 16) return false;
    const actual = scryptSync(password, Buffer.from(saltB64, 'base64url'), expected.length, {
      N,
      r: R,
      p: P,
      maxmem: 256 * N * R + 1024 * 1024,
    });
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Session tokens
// ---------------------------------------------------------------------------

export function newSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function validTokenShape(t: unknown): t is string {
  return typeof t === 'string' && t.length >= 32 && t.length <= 128 && /^[A-Za-z0-9_-]+$/.test(t);
}

export function isRole(v: unknown): v is Role {
  return typeof v === 'string' && (ROLES as readonly string[]).includes(v);
}

type UserRow = { id: number; username: string; role: string; site_code: string | null };

function toSessionUser(row: UserRow | undefined): SessionUser | null {
  if (!row || !isRole(row.role)) return null;
  return { id: Number(row.id), username: row.username, role: row.role, unit: row.site_code ?? null };
}

async function db() {
  return import('./db');
}

// ---------------------------------------------------------------------------
// DB-backed operations
// ---------------------------------------------------------------------------

/** Username + password → user, or null (same answer for unknown user and wrong password). */
export async function authenticate(username: unknown, password: unknown): Promise<SessionUser | null> {
  if (typeof username !== 'string' || typeof password !== 'string') return null;
  const name = username.trim();
  if (!name || name.length > 64 || !password || password.length > 256) {
    verifyPassword('x', null);
    return null;
  }
  const { query } = await db();
  const r = await query<UserRow & { password_hash: string }>(
    'SELECT id, username, role, site_code, password_hash FROM users WHERE username = $1',
    [name],
  );
  const row = r.rows[0];
  const ok = verifyPassword(password, row?.password_hash ?? null);
  return ok ? toSessionUser(row) : null;
}

/** Create a session and return the raw cookie token (only its hash is stored). */
export async function createSession(userId: number): Promise<string> {
  const { query } = await db();
  const token = newSessionToken();
  await query('DELETE FROM sessions WHERE expires_at < now()');
  await query(
    `INSERT INTO sessions (token, user_id, expires_at) VALUES ($1, $2, now() + make_interval(secs => $3))`,
    [hashToken(token), userId, SESSION_TTL_SECONDS],
  );
  return token;
}

export async function userFromToken(token: unknown): Promise<SessionUser | null> {
  if (!validTokenShape(token)) return null;
  const { query } = await db();
  const r = await query<UserRow>(
    `SELECT u.id, u.username, u.role, u.site_code
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token = $1 AND s.expires_at > now()`,
    [hashToken(token)],
  );
  return toSessionUser(r.rows[0]);
}

export async function destroySession(token: unknown): Promise<void> {
  if (!validTokenShape(token)) return;
  const { query } = await db();
  await query('DELETE FROM sessions WHERE token = $1', [hashToken(token)]);
}

/** Minimal shape shared by NextRequest and anything with a cookie jar. */
export interface CookieSource {
  cookies: { get(name: string): { value: string } | undefined };
}

/** Session user of a Route Handler / middleware request. */
export async function getRequestUser(req: CookieSource): Promise<SessionUser | null> {
  return userFromToken(req.cookies.get(SESSION_COOKIE)?.value);
}

/** Session user inside a Server Component / Server Action (next/headers). */
export async function getSessionUser(): Promise<SessionUser | null> {
  const { cookies } = await import('next/headers');
  const jar = await cookies();
  return userFromToken(jar.get(SESSION_COOKIE)?.value);
}
