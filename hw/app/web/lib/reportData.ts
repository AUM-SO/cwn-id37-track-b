import { query } from './db';
import { buildReport, REPORT_ITEMS_SQL, REPORT_UNITS_SQL } from './report';

export async function loadReport(date: string) {
  const [items, units] = await Promise.all([query(REPORT_ITEMS_SQL, [date]), query(REPORT_UNITS_SQL)]);
  return buildReport(date, items.rows, units.rows.map((r: any) => r.unit));
}
