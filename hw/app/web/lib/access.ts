/**
 * Authorization — G12 (single place for "who may do what").
 *
 *   staff    (ผู้ส่งงาน)   : submit batches; see results of their own unit only
 *   reviewer (ผู้ตรวจทาน) : see results of every unit; override results; see/export the report
 *   admin    (ผู้ดูแลระบบ) : /telemetry only
 *
 * Not logged in → 401 (pages: redirect /login) · wrong role → 403 · item of another unit → 404.
 * Pure module (type-only import of auth) so it can be unit-tested without DB/Next.
 */
import type { Role, SessionUser } from './auth';

export type Action =
  | 'batch.submit'
  | 'results.view'
  | 'item.override'
  | 'report.view'
  | 'report.export'
  | 'telemetry.view';

const ALLOWED: Readonly<Record<Action, readonly Role[]>> = {
  'batch.submit': ['staff'],
  'results.view': ['staff', 'reviewer'],
  'item.override': ['reviewer'],
  'report.view': ['reviewer'],
  'report.export': ['reviewer'],
  'telemetry.view': ['admin'],
};

/** Roles that see every unit for an action; everyone else is limited to their own unit. */
const ALL_UNITS: readonly Role[] = ['reviewer', 'admin'];

export type Decision = { ok: true } | { ok: false; status: 401 | 403 | 404 };

const ALLOW: Decision = { ok: true };

/**
 * @param unit unit of the targeted resource (e.g. the item's unit); omit for list/page access
 *             (lists must then be filtered with `unitScope`/`unitCondition`).
 */
export function decide(user: SessionUser | null | undefined, action: Action, unit?: string | null): Decision {
  if (!user) return { ok: false, status: 401 };
  const roles = ALLOWED[action];
  if (!roles || !roles.includes(user.role)) return { ok: false, status: 403 };
  if (unit === undefined || unit === null) return ALLOW;
  if (ALL_UNITS.includes(user.role)) return ALLOW;
  return user.unit !== null && user.unit === unit ? ALLOW : { ok: false, status: 404 };
}

export function can(user: SessionUser | null | undefined, action: Action, unit?: string | null): boolean {
  return decide(user, action, unit).ok;
}

/** Unit filter for queries: own unit for staff, null (= all units) for roles that see everything. */
export function unitScope(user: SessionUser): string | null {
  if (ALL_UNITS.includes(user.role)) return null;
  if (!user.unit) throw new Error('user without unit');
  return user.unit;
}

/**
 * SQL fragment that keeps staff inside their unit: appends the unit to `params` and returns
 * ` AND <column> = $n`, or '' for roles that see every unit.
 */
export function unitCondition(user: SessionUser, column: string, params: unknown[]): string {
  if (!/^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/.test(column)) throw new Error('bad column name');
  const scope = unitScope(user);
  if (scope === null) return '';
  params.push(scope);
  return ` AND ${column} = $${params.length}`;
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

export const PAGE_ACTIONS: Readonly<Record<string, Action>> = {
  '/submit': 'batch.submit',
  '/results': 'results.view',
  '/report': 'report.view',
  '/telemetry': 'telemetry.view',
};

export const PUBLIC_PAGES: readonly string[] = ['/login'];

export type PageDecision ='allow' | 'login' | 'forbidden';

/** Page guard: not logged in → 'login' (redirect /login) · wrong role → 'forbidden' (403). */
export function pageAccess(user: SessionUser | null | undefined, path: string): PageDecision {
  const base = '/' + (path.split(/[?#]/)[0].split('/')[1] ?? '');
  if (PUBLIC_PAGES.includes(base)) return 'allow';
  const action = PAGE_ACTIONS[base];
  if (!action) return user ? 'allow' : 'login';
  const d = decide(user, action);
  if (d.ok) return 'allow';
  return d.status === 401 ? 'login' : 'forbidden';
}

/** Landing page after login. */
export function homePath(role: Role): string {
  if (role === 'staff') return '/submit';
  if (role === 'reviewer') return '/results';
  return '/telemetry';
}

/** Navigation entries the user may open. */
export function visiblePages(user: SessionUser | null | undefined): string[] {
  return Object.keys(PAGE_ACTIONS).filter((p) => pageAccess(user, p) === 'allow');
}

export const DENY_MESSAGES: Readonly<Record<401 | 403 | 404, { error: string; message: string }>> = {
  401: { error: 'UNAUTHORIZED', message: 'กรุณาเข้าสู่ระบบ' },
  403: { error: 'FORBIDDEN', message: 'บัญชีนี้ไม่มีสิทธิ์ทำรายการนี้' },
  404: { error: 'NOT_FOUND', message: 'ไม่พบข้อมูล' },
};

/** JSON response for a denied API call (uses the web Response API, works in Route Handlers). */
export function denyResponse(status: 401 | 403 | 404): Response {
  return new Response(JSON.stringify(DENY_MESSAGES[status]), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}
