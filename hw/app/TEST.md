# TEST.md · B12 รวมระบบ โหมดจำลอง (AI_MODE=mock)

ผลรันจริงเมื่อ 2026-12-22 · `cp .env.example .env && docker compose up -d --build` (รอบแรก build ~7.5 นาที ส่วนใหญ่คือ `npm install`)

## ผลสรุป

| รายการ | ผล |
|---|---|
| `GET http://127.0.0.1:3430/api/health` | 200 `{"status":"ok"}` ผ่าน |
| Unit test (`cd web && npm test` = `node --import ./tests/ts-resolve.mjs --test tests/*.test.ts dispatcher/index.ts`) | 84/84 ผ่าน |
| Smoke test (`node scripts/smoke.mjs`, ต้องใช้ Node ≥ 22 และ compose รันอยู่) | **73 ผ่าน · 0 ไม่ผ่าน** |
| log NGINX `logs/nginx_access.log` ตรง `log_format hw` | ผ่าน (ทุกบรรทัด 9 ฟิลด์ลงท้าย `hw-37a-qc99yz`) |

## Smoke test ครอบคลุม

- **V1** ล็อกอิน `staff1` `staff2` `reviewer1` `admin1` (รหัส `Hw-test-pass`) · รหัสผิด 401 · ไม่ล็อกอินถูกส่งไป `/login` · ทุกหน้ามี `build-stamp` เพียง 1 อัน
- **R1–R4 ค่าขอบ + G7** 16 ชื่อไฟล์: NH 0/1 · NM 1/2 · NV ที่ 50% (WARN) / >50% (ALERT) · P 0/1/15/16 · ผสมกติกา (INVALID > ALERT > WARN) ได้สถานะตรงทุกตัว
- **G1** 0 / 31 ไฟล์ → 400, 30 → 201 · **G2** `.txt`, ไบต์ไม่ใช่ภาพ, 5,242,881 → 400, 5,242,880 → 201 · **G3** ด่วน 6 → 400, 5 → 201 · ชุดที่ถูกปฏิเสธไม่บันทึกรายการใด
- **G4** ด่วน 6 + ปกติ 10 ขณะ dispatcher paused แล้วปล่อย: ลำดับหยิบ `UUUUNUUNNNNNNNNN`, `data-seq` 1..16 ต่อเนื่อง
- **G5** `fail2` → OK attempts=3 · `poison` → ERROR attempts=3 · ปกติ attempts=1
- **G6** รับ 200 รายการแรก, รายการที่ 201 → 429 `Retry-After: 60`, ชุดด่วนผ่านได้
- **G8** เหตุผล 9 ตัว ไม่รับ · 10 ตัว และ 11+ ตัว รับ · `original-status` คงเดิม · staff ไม่เห็นปุ่ม `override-open`
- **G9–G11** CSV หัว `date,unit,total,ok,warn,alert,invalid,error,ok_rate` · U1 = 16,4,4,5,3,0,30.8 · U2 ไม่มีงาน = NA · `data-alert=red/none`
- **G12** staff เห็นเฉพาะหน่วยตัวเอง · reviewer เห็นทุกหน่วย · staff/admin/reviewer เปิดหน้าหรือ API ที่ไม่มีสิทธิ์ถูกปฏิเสธ (403/redirect) · ไม่ล็อกอิน 401 · test API ไม่มี key 403
- **30 รายการเสร็จใน 60 วินาที**: ใช้ 1.8 วินาที · **V15** `upstream-row` 2 แถว `data-count` > 0 ทั้งคู่
- **V16** `docker compose stop mock-ai-1` แล้วส่ง 12 รายการ: เสร็จครบเป็น OK ใน 3.7 วินาที (NGINX `proxy_next_upstream`) · telemetry แสดง `172.19.0.4:8201` เป็น `down` (แล้ว start กลับ)

## สิ่งที่ B12 แก้/เพิ่มเพื่อรวมระบบ (บล็อกก่อนหน้ายังไม่มี)

- เพิ่ม `web/instrumentation.ts` (migrate + seed 4 บัญชีตอนบูต แล้ว `startDispatcher()`) และ `web/lib/boot.ts`
- เพิ่ม `/login` + `/api/login` + `/api/logout`, `/submit`, `/report` + `/api/report` (CSV), `/telemetry`, `/api/test/reset`, `/api/test/dispatcher` (ต้อง `X-Test-Key`), `components/Shell.tsx`, `lib/reportData.ts`, `lib/testApi.ts`, หน้า `/` redirect ตามบทบาท
- `web/app/layout.tsx`: `build-stamp` เพิ่ม commit สั้น (`BUILD_COMMIT`, ค่าเริ่มต้น `nogit`) และเวลา UTC (`BUILD_TIME`, ค่าเริ่มต้น = เวลาเริ่มโปรเซส) · GPU เพิ่ม `GPU_INSTANCE_ID`
- `web/db/seed.ts`: ใช้ `hashPassword` จาก `lib/auth` (เดิมใช้ `lib/password.ts` คนละรูปแบบกับ `verifyPassword` ล็อกอินไม่ผ่าน)
- `web/app/api/batches/route.ts`: `items.seq` ตอน INSERT ใช้ค่าติดลบที่ไม่ซ้ำ ไม่ใช้ `nextSeq` แล้ว (เดิมกิน `seq_counter` ทำให้ seq เริ่มที่ 17 แทน 1)
- `web/lib/db.ts`: `import type` สำหรับ `PoolClient`/`QueryResultRow` · `web/package.json`: เพิ่มสคริปต์ `test` · เพิ่ม `web/.dockerignore`
- เพิ่ม `scripts/smoke.mjs`

## ข้อจำกัดที่ยังเหลือ

- `web/public/logo.png` ยังไม่มี (หน้าใช้ `<picture>` ถอยไป `logo.svg`)
- `next start` เตือนว่า `output: "standalone"` ไม่ทำงานคู่กัน (ใช้งานได้ปกติ)
- ไม่ได้ทดสอบ `BUG_MODE=1` (V17) และโหมด GPU ในบล็อกนี้ · G8 ทดสอบผ่าน Server Action ด้วย HTTP ไม่ผ่านเบราว์เซอร์จริง
- `nginx.mock.conf` ไม่มี `zone` ใน upstream ถ้า `worker_processes auto` หลายตัว least_conn แยกนับ (รอบนี้ V15 ผ่าน)
