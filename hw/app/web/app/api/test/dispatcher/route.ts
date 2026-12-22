import { setPaused } from '@/dispatcher';
import { testApiAllowed } from '@/lib/testApi';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(req: Request) {
  const deny = testApiAllowed(req);
  if (deny) return deny;
  const body = await req.json().catch(() => null);
  if (!body || typeof body.paused !== 'boolean') return Response.json({ error: 'BAD_REQUEST', message: 'ต้องมี {"paused": bool}' }, { status: 400 });
  await setPaused(body.paused);
  return Response.json({ ok: true, paused: body.paused });
}
