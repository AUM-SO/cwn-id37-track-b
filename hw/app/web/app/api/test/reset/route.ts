import { rm } from 'node:fs/promises';
import path from 'node:path';
import { tx } from '@/lib/db';
import { resetDispatcherState, setPaused } from '@/dispatcher';
import { testApiAllowed } from '@/lib/testApi';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(req: Request) {
  const deny = testApiAllowed(req);
  if (deny) return deny;
  // Take locks in the Dispatcher's order (dispatcher_state row, then items, then attempts) so a reset
  // while items are in flight waits for them instead of deadlocking; retry if Postgres still picks us.
  for (let attempt = 1; ; attempt++) {
    try {
      await tx(async (c) => {
        await c.query('SELECT 1 FROM dispatcher_state WHERE id = 1 FOR UPDATE');
        await c.query('LOCK TABLE items, attempts, overrides, batches IN ACCESS EXCLUSIVE MODE');
        await c.query('TRUNCATE overrides, attempts, items, batches RESTART IDENTITY CASCADE');
        await c.query('UPDATE dispatcher_state SET paused = FALSE, urgent_streak = 0, seq_counter = 0 WHERE id = 1');
      });
      break;
    } catch (e) {
      if ((e as { code?: string }).code !== '40P01' || attempt >= 5) throw e;
      await new Promise((r) => setTimeout(r, 100 * attempt));
    }
  }
  await resetDispatcherState();
  await setPaused(false);
  await rm(process.env.UPLOAD_DIR || path.join(process.cwd(), 'data', 'uploads'), { recursive: true, force: true }).catch(() => {});
  return Response.json({ ok: true });
}
