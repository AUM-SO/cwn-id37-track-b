import { destroySession, SESSION_COOKIE } from '@/lib/auth';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(req: Request) {
  const m = (req.headers.get('cookie') ?? '').match(new RegExp(`(?:^|; )${SESSION_COOKIE}=([^;]+)`));
  if (m) await destroySession(m[1]);
  return new Response(null, { status: 303, headers: { Location: '/login', 'Set-Cookie': `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax` } });
}
