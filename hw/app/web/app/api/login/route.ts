import { authenticate, createSession, SESSION_COOKIE, sessionCookieOptions } from '@/lib/auth';
import { homePath } from '@/lib/access';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(req: Request) {
  const ct = req.headers.get('content-type') ?? '';
  let username: unknown, password: unknown;
  const isJson = ct.includes('application/json');
  try {
    if (isJson) ({ username, password } = await req.json());
    else {
      const f = await req.formData();
      username = f.get('username');
      password = f.get('password');
    }
  } catch {
    /* fallthrough: invalid */
  }
  const user = await authenticate(username, password);
  if (!user) {
    if (isJson) return Response.json({ error: 'INVALID_CREDENTIALS', message: 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง' }, { status: 401 });
    return new Response(null, { status: 303, headers: { Location: '/login?error=1' } });
  }
  const token = await createSession(user.id);
  const o = sessionCookieOptions();
  const cookie = `${SESSION_COOKIE}=${token}; Path=${o.path ?? '/'}; Max-Age=${o.maxAge}; HttpOnly; SameSite=Lax`;
  const home = homePath(user.role);
  if (isJson) return Response.json({ ok: true, user, home }, { headers: { 'Set-Cookie': cookie } });
  return new Response(null, { status: 303, headers: { Location: home, 'Set-Cookie': cookie } });
}
