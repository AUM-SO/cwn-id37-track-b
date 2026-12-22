import { getRequestUser } from '@/lib/auth';
import { decide, denyResponse } from '@/lib/access';
import { csvFilename, reportDateOrToday, toCsv } from '@/lib/report';
import { loadReport } from '@/lib/reportData';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(req: Request & { cookies?: any }) {
  const cookie = req.headers.get('cookie') ?? '';
  const m = cookie.match(/(?:^|; )sg_session=([^;]+)/);
  const user = await getRequestUser({ cookies: { get: (n: string) => (n === 'sg_session' && m ? { value: m[1] } : undefined) } });
  const d = decide(user, 'report.export');
  if (!d.ok) return denyResponse(d.status);
  const url = new URL(req.url);
  const date = reportDateOrToday(url.searchParams.get('date'));
  const lines = await loadReport(date);
  if (url.searchParams.get('format') === 'csv') {
    return new Response(toCsv(lines), {
      headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${csvFilename(date)}"`, 'Cache-Control': 'no-store' },
    });
  }
  return Response.json({ date, lines });
}
