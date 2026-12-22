/**
 * Daily report per unit — G9 (ok rate), G10 (red below 60.0), G11 (CSV).
 *
 * Counts use the status after reviewer overrides (items.status). Items still waiting for a
 * result are not counted. The day is the Asia/Bangkok calendar day of `received_at`.
 * Rate/red maths live in rules.ts; this module only aggregates and formats.
 */
import { CSV_COLUMNS, REPORT_TIMEZONE, formatOkRate, isFinalStatus, isRed, type FinalStatus } from './rules';

export interface ReportLine {
  date: string;
  unit: string;
  total: number;
  ok: number;
  warn: number;
  alert: number;
  invalid: number;
  error: number;
  /** "66.7" · "60.0" · "NA" */
  okRate: string;
  /** G10 → data-alert="red" | "none" */
  red: boolean;
}

/** One counted item: its unit and its current (post-override) status. */
export interface ReportItem {
  unit: string | null;
  status: string | null;
}

/** Calendar date (YYYY-MM-DD) of `d` in Asia/Bangkok. */
export function bangkokDate(d: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: REPORT_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

export function isIsoDate(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** `?date=` value or today in Bangkok. */
export function reportDateOrToday(v: unknown, now: Date = new Date()): string {
  return isIsoDate(v) ? v : bangkokDate(now);
}

function emptyCounts() {
  return { total: 0, ok: 0, warn: 0, alert: 0, invalid: 0, error: 0 };
}

const FIELD: Record<FinalStatus, 'ok' | 'warn' | 'alert' | 'invalid' | 'error'> = {
  OK: 'ok',
  WARN: 'warn',
  ALERT: 'alert',
  INVALID: 'invalid',
  ERROR: 'error',
};

/**
 * Aggregate items of one day into one line per unit (sorted by unit).
 * `units` lists units that must appear even with no items (rate NA).
 */
export function buildReport(date: string, items: readonly ReportItem[], units: readonly string[] = []): ReportLine[] {
  const by = new Map<string, ReturnType<typeof emptyCounts>>();
  for (const u of units) by.set(u, emptyCounts());
  for (const it of items) {
    if (!it.unit) continue;
    const s = typeof it.status === 'string' ? it.status.toUpperCase() : null;
    if (!isFinalStatus(s)) continue;
    let c = by.get(it.unit);
    if (!c) by.set(it.unit, (c = emptyCounts()));
    c.total++;
    c[FIELD[s]]++;
  }
  return [...by.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([unit, c]) => ({
      date,
      unit,
      ...c,
      okRate: formatOkRate(c.ok, c.warn, c.alert),
      red: isRed(c.ok, c.warn, c.alert),
    }));
}

/**
 * SQL for one Bangkok day: unit of the submitting user + current status.
 * Usage: `query(REPORT_ITEMS_SQL, [date])` then `buildReport(date, rows, units)`.
 */
export const REPORT_ITEMS_SQL = `
  SELECT u.site_code AS unit, i.status
    FROM items i JOIN users u ON u.id = i.user_id
   WHERE (i.received_at AT TIME ZONE '${REPORT_TIMEZONE}')::date = $1::date`;

/** Units that always get a row (staff units). */
export const REPORT_UNITS_SQL = `SELECT DISTINCT site_code AS unit FROM users WHERE site_code IS NOT NULL ORDER BY 1`;

function csvCell(v: string | number): string {
  const s = String(v);
  // Quote when needed; neutralise spreadsheet formulas in text cells.
  const safe = typeof v === 'string' && /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** G11: `date,unit,total,ok,warn,alert,invalid,error,ok_rate` (CRLF-free, trailing newline). */
export function toCsv(lines: readonly ReportLine[]): string {
  const rows = [CSV_COLUMNS.join(',')];
  for (const l of lines) {
    rows.push(
      [l.date, l.unit, l.total, l.ok, l.warn, l.alert, l.invalid, l.error, l.okRate].map(csvCell).join(','),
    );
  }
  return rows.join('\n') + '\n';
}

export function csvFilename(date: string): string {
  return `voc-report-${date}.csv`;
}
