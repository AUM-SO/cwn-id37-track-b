import { redirect } from 'next/navigation';
import { getSessionUser } from '@/lib/auth';
import { pageAccess } from '@/lib/access';
import { reportDateOrToday } from '@/lib/report';
import { loadReport } from '@/lib/reportData';
import Shell from '@/components/Shell';

export const dynamic = 'force-dynamic';

export default async function ReportPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await getSessionUser();
  const a = pageAccess(user, '/report');
  if (!user || a === 'login') redirect('/login');
  if (a !== 'allow') redirect('/login?error=forbidden');
  const sp = await searchParams;
  const date = reportDateOrToday(Array.isArray(sp.date) ? sp.date[0] : sp.date);
  const lines = await loadReport(date);
  return (
    <Shell user={user} current="/report" title="รายงานรายวัน">
      <form className="sg-form" method="get" action="/report">
        <label htmlFor="d">วันที่ (Asia/Bangkok)</label>
        <input id="d" type="date" name="date" defaultValue={date} data-testid="report-date" />{' '}
        <button className="btn" type="submit">แสดง</button>{' '}
        <a className="btn" href={`/api/report?date=${date}&format=csv`} data-testid="report-export-csv">ส่งออก CSV</a>
      </form>
      <table className="sg-tbl">
        <thead><tr><th>หน่วยงาน</th><th>ทั้งหมด</th><th>OK</th><th>WARN</th><th>ALERT</th><th>INVALID</th><th>ERROR</th><th>อัตราปกติ %</th></tr></thead>
        <tbody>
          {lines.map((l) => (
            <tr key={l.unit} data-testid="report-row" data-unit={l.unit} data-ok-rate={l.okRate} data-alert={l.red ? 'red' : 'none'}
              data-total={l.total} data-n-ok={l.ok} data-n-warn={l.warn} data-n-alert={l.alert} data-n-invalid={l.invalid} data-n-error={l.error}>
              <td>{l.unit}</td><td>{l.total}</td><td>{l.ok}</td><td>{l.warn}</td><td>{l.alert}</td><td>{l.invalid}</td><td>{l.error}</td>
              <td style={l.red ? { color: '#b91c1c', fontWeight: 700 } : undefined}>{l.okRate}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Shell>
  );
}
