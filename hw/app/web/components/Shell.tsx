import { visiblePages } from '@/lib/access';
import type { SessionUser } from '@/lib/auth';

const LABEL: Record<string, string> = { '/submit': 'ส่งงาน', '/results': 'ผล', '/report': 'รายงาน', '/telemetry': 'สถานะระบบ' };

export const SHELL_CSS = `
.sg-wrap{font-family:system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif;max-width:1100px;margin:0 auto;padding:16px;color:#1f2933}
.sg-head{display:flex;align-items:center;gap:12px;border-bottom:2px solid #f5b700;padding-bottom:8px;margin-bottom:12px}
.sg-head img{width:40px;height:40px}.sg-head h1{font-size:20px;margin:0}
.sg-nav{margin-left:auto;display:flex;gap:12px;font-size:14px;align-items:center}
.sg-nav a{color:#334e68;text-decoration:none}.sg-nav a[aria-current=page]{font-weight:700;text-decoration:underline}
.sg-meta{font-size:13px;color:#52606d}.sg-error{color:#b91c1c;min-height:1.2em;font-size:14px;margin:8px 0}
.sg-tbl{border-collapse:collapse;width:100%;font-size:14px}.sg-tbl th,.sg-tbl td{border-bottom:1px solid #e4e7eb;padding:4px 8px;text-align:left}
.sg-tbl tr[data-alert=red] td{background:#fee2e2}
.sg-form label{display:block;margin:10px 0 4px;font-size:14px}.sg-form input[type=text],.sg-form input[type=password],.sg-form input[type=date]{padding:6px;font:inherit;width:260px}
.btn{display:inline-block;padding:4px 12px;border:1px solid #334e68;border-radius:4px;color:#fff;background:#334e68;cursor:pointer;font:inherit;text-decoration:none}
`;

export default function Shell({ user, current, title, children }: { user: SessionUser | null; current?: string; title: string; children: React.ReactNode }) {
  const nav = user ? visiblePages(user) : [];
  return (
    <main className="sg-wrap">
      <style dangerouslySetInnerHTML={{ __html: SHELL_CSS }} />
      <header className="sg-head">
        <picture>
          <source srcSet="/logo.svg" type="image/svg+xml" />
          <img src="/logo.svg" alt="VoiceOfCustomer" width={40} height={40} />
        </picture>
        <h1>VoiceOfCustomer · {title}</h1>
        {user && (
          <nav className="sg-nav">
            {nav.map((p) => (
              <a key={p} href={p} aria-current={p === current ? 'page' : undefined}>{LABEL[p] ?? p}</a>
            ))}
            <span>{user.username} ({user.role}{user.unit ? ` · ${user.unit}` : ''})</span>
            <form method="post" action="/api/logout"><button className="btn" type="submit">ออก</button></form>
          </nav>
        )}
      </header>
      {children}
    </main>
  );
}
