import { Pool } from "pg";
import type { PoolClient, QueryResultRow } from "pg";

const g = globalThis as unknown as { __sgPool?: Pool };

export const pool: Pool =
  g.__sgPool ??
  (g.__sgPool = new Pool({
    connectionString:
      process.env.DATABASE_URL ?? "postgresql://sitegate:sitegate-local@db:5432/sitegate",
    max: 10,
  }));

pool.on("connect", (c) => {
  c.query("SET timezone = 'Asia/Bangkok'").catch(() => {});
});

export async function query<T extends QueryResultRow = any>(text: string, params?: any[]) {
  return pool.query<T>(text, params);
}

export async function tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const r = await fn(c);
    await c.query("COMMIT");
    return r;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/** ออกเลข seq ถัดไป (ต้องเรียกภายใน tx) */
export async function nextSeq(c: PoolClient): Promise<number> {
  const r = await c.query(
    "UPDATE dispatcher_state SET seq_counter = seq_counter + 1 WHERE id = 1 RETURNING seq_counter"
  );
  return Number(r.rows[0].seq_counter);
}
