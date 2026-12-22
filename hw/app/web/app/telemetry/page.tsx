import { redirect } from 'next/navigation';
import { getSessionUser } from '@/lib/auth';
import { pageAccess } from '@/lib/access';
import { getTelemetry } from '@/dispatcher';
import Shell from '@/components/Shell';

export const dynamic = 'force-dynamic';

export default async function TelemetryPage() {
  const user = await getSessionUser();
  const a = pageAccess(user, '/telemetry');
  if (!user || a === 'login') redirect('/login');
  if (a !== 'allow') redirect('/login?error=forbidden');
  const t = await getTelemetry();
  return (
    <Shell user={user} current="/telemetry" title="สถานะระบบ">
      <meta httpEquiv="refresh" content="3" />
      <p>
        รายการปกติที่ค้าง (QUEUED + PROCESSING): <b data-testid="telemetry-pending" data-count={t.pendingNormal}>{t.pendingNormal}</b>
        {' '}· ด่วนที่ค้าง {t.pendingUrgent} · dispatcher {t.paused ? 'หยุดชั่วคราว' : 'ทำงาน'}
      </p>
      <table className="sg-tbl">
        <thead><tr><th>upstream</th><th>สถานะ</th><th>จำนวนที่ตอบ</th></tr></thead>
        <tbody>
          {t.upstreams.map((u) => (
            <tr key={u.upstream} data-testid="upstream-row" data-upstream={u.upstream} data-state={u.state} data-count={u.count}>
              <td>{u.upstream}</td><td>{u.state}</td><td>{u.count}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Shell>
  );
}
