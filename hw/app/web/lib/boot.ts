// migrate + seed (โหมดจำลอง) ตอนเปิดเซิร์ฟเวอร์ — รันซ้ำได้
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pool } from './db';
import { hashPassword } from './auth';

const USERS = [
  { username: 'staff1', role: 'staff', site: 'U1' },
  { username: 'staff2', role: 'staff', site: 'U2' },
  { username: 'reviewer1', role: 'reviewer', site: null },
  { username: 'admin1', role: 'admin', site: null },
];

export async function boot(): Promise<void> {
  const sql = readFileSync(join(process.cwd(), 'db', 'schema.sql'), 'utf8');
  for (let i = 0; ; i++) {
    try {
      const c = await pool.connect();
      try {
        await c.query('SELECT pg_advisory_lock(370001)');
        await c.query(sql);
        if ((process.env.AI_MODE ?? 'mock') === 'mock') {
          for (const u of USERS) {
            await c.query(
              `INSERT INTO users (username, password_hash, role, site_code) VALUES ($1,$2,$3,$4)
               ON CONFLICT (username) DO UPDATE SET role = EXCLUDED.role, site_code = EXCLUDED.site_code`,
              [u.username, hashPassword('Hw-test-pass'), u.role, u.site],
            );
          }
        }
      } finally {
        await c.query('SELECT pg_advisory_unlock(370001)').catch(() => {});
        c.release();
      }
      return;
    } catch (e) {
      if (i >= 60) throw e;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}
