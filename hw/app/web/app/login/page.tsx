import Shell from '@/components/Shell';

export const dynamic = 'force-dynamic';

export default async function LoginPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const err = sp.error;
  const msg = err === 'forbidden' ? 'บัญชีนี้ไม่มีสิทธิ์เข้าหน้านี้' : err ? 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง' : '';
  return (
    <Shell user={null} title="เข้าสู่ระบบ">
      <form className="sg-form" method="post" action="/api/login">
        <label htmlFor="u">ชื่อผู้ใช้</label>
        <input id="u" name="username" type="text" autoComplete="username" data-testid="login-username" />
        <label htmlFor="p">รหัสผ่าน</label>
        <input id="p" name="password" type="password" autoComplete="current-password" data-testid="login-password" />
        <div className="sg-error" role="alert" data-testid="login-error">{msg}</div>
        <button className="btn" type="submit" data-testid="login-submit">เข้าสู่ระบบ</button>
      </form>
    </Shell>
  );
}
