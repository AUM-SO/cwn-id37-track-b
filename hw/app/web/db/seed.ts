import { pool } from "../lib/db";
import { hashPassword } from "../lib/auth";
import { migrate } from "./migrate";

const PASSWORD = "Hw-test-pass";
const USERS = [
  { username: "staff1", role: "staff", site: "U1" },
  { username: "staff2", role: "staff", site: "U2" },
  { username: "reviewer1", role: "reviewer", site: null },
  { username: "admin1", role: "admin", site: null },
];

export async function seed() {
  await migrate();
  for (const u of USERS) {
    // รันซ้ำได้: ไม่ทับรหัสผ่านเดิม แต่ซิงก์ role/site
    await pool.query(
      `INSERT INTO users (username, password_hash, role, site_code) VALUES ($1,$2,$3,$4)
       ON CONFLICT (username) DO UPDATE SET role = EXCLUDED.role, site_code = EXCLUDED.site_code`,
      [u.username, hashPassword(PASSWORD), u.role, u.site]
    );
  }
}

if (require.main === module) {
  seed()
    .then(() => { console.log("seed ok"); return pool.end(); })
    .catch((e) => { console.error(e); process.exit(1); });
}
