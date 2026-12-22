import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pool } from "../lib/db";

export async function migrate() {
  const sql = readFileSync(join(process.cwd(), "db", "schema.sql"), "utf8");
  const c = await pool.connect();
  try {
    await c.query("SELECT pg_advisory_lock(370001)");
    await c.query(sql);
  } finally {
    await c.query("SELECT pg_advisory_unlock(370001)").catch(() => {});
    c.release();
  }
}

if (require.main === module) {
  migrate()
    .then(() => { console.log("migrate ok"); return pool.end(); })
    .catch((e) => { console.error(e); process.exit(1); });
}
