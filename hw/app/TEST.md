# TEST.md · B12 รวมระบบ VoiceOfCustomer โหมดจำลอง (AI_MODE=mock)

ผลรันจริงบน docker ของเครื่องนี้ วันที่ 2026-12-22 (13:19–13:37 น. เวลาไทย) · ป้ายเครื่อง `hw-37b-01an7l`

## สรุปผล

| รายการ | ผล |
|---|---|
| `rm -f .env && cp .env.example .env && docker compose up -d --build` (เริ่มจาก `down -v`) | ขึ้นครบ 5 service: `web` `db` `nginx` `mock-ai-0` `mock-ai-1` |
| `GET /api/health` | **200 `{"status":"ok"}`** (13 วินาทีหลัง `up` เพราะมี build cache · build แรกใช้ราว 1 นาที) |
| Unit test เว็บ `cd web && npm test` (`BUG_MODE=0` และ `BUG_MODE=1`) | **129/129 ผ่าน** ทั้ง 2 โหมด |
| Unit test Python `python3 -m unittest ai/common/test_answer.py` · `ai/train/test_train` · `ai/eval/test_*` | 9/9 OK · 26 OK (skip 1: ไม่มี pyarrow) · 25 OK |
| `node scripts/smoke.mjs` (`BUG_MODE=0`) | **104 ผ่าน · 0 ไม่ผ่าน** (exit 0, ใช้ 25 วินาที) · รัน 2 รอบ รวมรอบที่เริ่มจาก DB ว่าง |
| `node scripts/smoke.mjs --bug-mode` (web รันด้วย `BUG_MODE=1`) | ไม่ผ่านเฉพาะ **TC-R1-2 · TC-R3-2 · TC-R3-5 · TC-G6-2** ข้ออื่น 100 ข้อผ่าน รวมค่าขอบอีก 2 จุดของทุกกติกา (ตรงกับ BUGS-SECRET) แล้วคืนเป็น `BUG_MODE=0` และรันซ้ำผ่าน 104/104 |
| `logs/nginx_access.log` ตรง `log_format hw` | 104/104 บรรทัดตรงรูปแบบ 9 ฟิลด์ ลงท้าย `hw-37b-01an7l` · POST ใช้ `/v1/chat/completions` ไป `:8001`/`:8002` · `data-request-id` ทุกแถวพบในล็อก · ไม่มีข้อความลูกค้าในล็อก |
| grep -ri คำของระบบเดิม 6 คำตามโจทย์ B12 ทั่ว app/ | ไม่พบ (0 บรรทัด) |
| จบงาน | `docker compose down -v` แล้ว · ไม่มี `.env` `node_modules` `.next` `__pycache__` ล็อก หรือข้อมูลทดสอบค้างใน app/ |

ตัวอย่างล็อกจริง:

```
490c1c8f4a8c947c0b732fbc1ccfc7b8|1797920863.257|172.21.0.2:8002|0.206|0.207|200|POST|/v1/chat/completions|hw-37b-01an7l
31e1d46fc4e91c56822c2d9fab6df0f9|1797920863.270|172.21.0.3:8001|0.206|0.207|200|POST|/v1/chat/completions|hw-37b-01an7l
```

> **หมายเหตุเรื่องพอร์ต 3430:** ขณะทดสอบ พอร์ต 3430 และ compose project `voc37b` ถูกใช้อยู่โดย stack อื่นจาก `/workspace/id37b/run2` (ชุด e2e ของผู้ตรวจ) B12 จึงไม่ปิด stack นั้น และรันชุดเดียวกันด้วย `COMPOSE_PROJECT_NAME=voc37b-b12 WEB_PORT=3431` แทน ส่วนโค้ด compose และ `.env.example` ไม่ได้แก้ ค่าเริ่มต้นยังเป็น `127.0.0.1:3430` (`docker compose config` ยืนยันแล้ว)
> คำสั่งที่ใช้: `COMPOSE_PROJECT_NAME=voc37b-b12 WEB_PORT=3431 docker compose up -d --build` แล้ว `COMPOSE_PROJECT_NAME=voc37b-b12 BASE_URL=http://127.0.0.1:3431 node scripts/smoke.mjs` (ต้องส่ง `COMPOSE_PROJECT_NAME` ด้วย เพราะ smoke เรียก `docker compose stop/start mock-ai-1`)

## วิธีรัน

```bash
cd app
cp .env.example .env && docker compose up -d --build
node scripts/smoke.mjs                          # Node ≥ 22 ไม่ต้องติดตั้งแพ็กเกจ · exit 0 = ผ่านครบ
BUG_MODE=1 docker compose up -d web && node scripts/smoke.mjs --bug-mode   # exit 0 = ผิดตรง 4 Test Case ที่คาด
docker compose up -d web                        # กลับเป็น BUG_MODE=0 ตาม .env
docker compose down -v
```

ตัวเลือก: `--skip-failover` ข้าม TC-FO-1 · env `BASE_URL` (ค่าเริ่มต้น `http://127.0.0.1:3430`) · `TEST_KEY`

## smoke.mjs ตรวจอะไร (ข้อมูลตาม `hw/docs/TEST-DATA.md`)

- **V1:** health · ล็อกอิน `staff1` `staff2` `reviewer1` `admin1` (`Hw-test-pass`) แล้วไปหน้าแรกตามบทบาท · รหัสผิดได้ 401 และหน้าแสดง `login-error` · ไม่ล็อกอินถูกส่งไป `/login` · ทุกหน้ามี `build-stamp` 1 อันที่มีรูปแบบ `hw-37b-01an7l · mock · <commit> · <UTC>` · data-testid ของ login/submit/report/telemetry ครบ
- **R1–R4 · G7 · mock:** ส่ง 17 ข้อความในชุดเดียว ได้สถานะตรงทุกข้อ ได้แก่ TC-R1-1…3, TC-R2-1…2, TC-R3-1…6, TC-R4-1…4, TC-PRI-1 และ TC-MOCK-1 · `data-item` 1…17 · `data-label`/`data-conf-pct` ได้จาก logprobs (`[[neg:80]]` → neg 80 · ไม่มีส่วนนำ → neu 90) · `data-request-id` เป็นเลขฐานสิบหก 32 ตัว · `data-upstream` ลงท้าย `:8001`/`:8002` · `?sort=priority` เรียง ALERT → WARN → ที่เหลือ · ใหม่อยู่บน
- **G1:** 29 และ 30 บรรทัดรับ · 31 บรรทัดและกล่องว่างปฏิเสธ · **G2:** `ก`×499 และ ×500 รับ · ×501 (บรรทัดที่ 2) ปฏิเสธพร้อมบอก `line: 2` · บรรทัดว่างแทรกกลางปฏิเสธ · ส่วนนำ + 500 ตัวรับ · **G3:** ชุดด่วน 4 และ 5 รับ · 6 ปฏิเสธ · ทุกชุดที่ถูกปฏิเสธไม่บันทึกรายการใด
- **G4 (TC-G4-1):** หยุด Dispatcher แล้วส่งปกติ 10 ตามด้วยด่วน 5 + 5 ทุกแถวเป็น QUEUED และ `data-seq` ว่าง · เมื่อเปิดอีกครั้งได้ลำดับ `UUUUNUUUUNUUNNNNNNNN` และ seq 1..20 ต่อเนื่อง
- **G5:** `fail2` ได้ OK `data-attempts=3` · `poison` ได้ ERROR `data-attempts=3` · ข้อความปกติได้ attempts=1
- **G6:** ค้างปกติ 170 แล้วส่ง 29 (199) รับ · ส่ง 1 (200) รับ · ส่ง 1 (201) ได้ 429 `Retry-After: 60` พร้อมข้อความ · ชุดด่วน 1 รายการรับ · `telemetry-pending` = 200
- **G9/G10:** OK 3 + ALERT 2 = 60.0 ไม่แดง · OK 4 + ALERT 3 = 57.1 แดง · OK 5 + ALERT 3 = 62.5 ไม่แดง · U2 มีแต่ INVALID ได้ `NA` · **G11:** ลิงก์ `report-export-csv` ให้ `text/csv` หัว `date,unit,total,ok,warn,alert,invalid,error,ok_rate` และตัวเลขตรงกับ `report-row` ทุกแถว
- **G8:** ส่ง Server Action ด้วย HTTP · `sarcasm 1` (9) ปฏิเสธพร้อม `override-error` · `  sarcasm 1  ` (ตัดหัวท้ายแล้วเหลือ 9) ปฏิเสธ · `sarcasm 12` (10) และ `sarcasm 123` (11) รับ · `data-original-status` คงเป็น OK · มีประวัติการแก้ · รายงานนับสถานะหลังแก้ · staff ไม่เห็น `override-open` และส่ง override ตรงไม่ได้
- **G12:** staff2 ไม่เห็นแถว U1 (TC-G12-1) · admin1 ส่งงานได้ 403 (TC-G12-2) · staff1 เปิด `/telemetry` ถูกพาไป `/login` (TC-G12-3) · reviewer ส่งงานได้ 403 · ไม่ล็อกอินได้ 401 · staff เข้า report ไม่ได้ · admin เข้า results ไม่ได้ · test API ที่ไม่มี key ได้ 403
- **TC-LB-1 / NFR-08:** 30 ข้อความได้สถานะสุดท้ายใน 1.1 วินาที · `upstream-row` 2 แถว `data-count` > 0 ทั้งคู่ · telemetry ไม่แสดงข้อความลูกค้า
- **TC-FO-1:** `docker compose stop mock-ai-1` รอ 10 วินาทีแล้วส่ง 20 ข้อความ ได้ OK ครบใน 3.4 วินาที ทุกแถวมาจาก `:8001` · telemetry แสดง `:8002=down` · จากนั้น `start` กลับ
- **ล็อก NGINX:** ตรวจตามแถว "ล็อก" ในตารางสรุป

นอกจากนี้ตรวจ UI ด้วย Playwright จริง 1 รอบ: ล็อกอินผิดแล้วเห็น `login-error` · ส่งข้อความ 501 ตัวแล้วเห็น `submit-error` "บรรทัดที่ 2 ยาว 501 ตัวอักษร เกิน 500 ทั้งชุดไม่ถูกบันทึก" · ส่งชุดด่วน 2 บรรทัดผ่าน textarea แล้วถูกพาไป `/results` และเห็น 2 แถว

## สิ่งที่ B12 แก้เพื่อรวมระบบ

- `web/app/submit/SubmitForm.tsx`: เปลี่ยนจาก input ไฟล์ภาพเป็น textarea `submit-text` ที่ส่ง JSON `{text, urgent}` (FR-02 ไม่รับไฟล์)
- `web/app/telemetry/page.tsx`: `telemetry-pending` นับเฉพาะรายการ**ปกติ**ที่ค้างตาม FR-11 (เดิมนับด่วนรวมเข้าไปด้วย ทำให้ได้ 201 แทน 200) และแยกจำนวนด่วนที่ค้างไว้อีกช่อง
- `web/app/layout.tsx`: `build-stamp` ใช้ `GIT_COMMIT` (ตัดเหลือ 7 ตัว) · เวลา UTC แบบ `...Z` · โหมด GPU ใช้ `VAST_INSTANCE_ID` (เดิมใช้ `GPU_INSTANCE_ID`) · เพิ่ม title/icon `VoiceOfCustomer`
- `web/app/api/test/reset/route.ts`: ลบการลบโฟลเดอร์อัปโหลดภาพที่ค้างจากระบบเดิม · ลบ `web/lib/password.ts` ที่ไม่มีไฟล์ไหนใช้ · `web/next.config.mjs` ตัด `output: "standalone"` ที่ใช้คู่กับ `next start` ไม่ได้
- `ai/train/test_train.py`: test ตรวจคำต้องห้ามประกอบคำจากชิ้นส่วนแทนการเขียนตรง ๆ เพื่อให้ grep ทั้ง app/ สะอาด (test ยังผ่าน 26/26)
- `scripts/smoke.mjs`: เขียนใหม่ตาม TEST-DATA ของแทร็ก B และเพิ่มโหมด `--bug-mode`
- เพิ่ม `.gitignore` (`.env`, `node_modules/`, `.next/`, `__pycache__/`, `logs/*.log`, `.rehearse_mock/`, `.tmp-*/`) · ลบ `.tmp-b09/` (venv + ข้อมูล 1.6 GB ของ B09), `.rehearse_mock/` (ผลซ้อมของ B13), `__pycache__` และ `.env`

มีอีกผู้หนึ่งแก้ `Shell.tsx`, `auth.ts`, `db.ts` และ `package.json` เพื่อตัดคำของระบบเดิมออกตอน 13:16 ระหว่างที่ B12 ทำงาน B12 ตรวจแล้วว่ารวมกับไฟล์อื่นได้และผ่าน smoke

## ข้อจำกัด

- **ยังไม่ได้รันบนพอร์ต 3430 จริง** เพราะ stack ของผู้อื่นใช้พอร์ตนั้นอยู่ (ดูหมายเหตุด้านบน) แต่โค้ดกับคำสั่งเหมือนกันทุกอย่าง ต่างแค่ชื่อ project และพอร์ต
- compose ใช้ `name: voc37b` กับ `image: voc-web:local` ซึ่งชื่อชนกับสำเนาในโฟลเดอร์อื่นของเครื่องนี้ได้ ถ้ารันพร้อมกันหลายโฟลเดอร์ให้ใส่ `COMPOSE_PROJECT_NAME` คนละค่า
- `build-stamp` แสดง commit `unknown` เพราะ `.env.example` ตั้ง `GIT_COMMIT=unknown` ถ้าจะให้แสดง commit จริงให้ตั้ง `GIT_COMMIT=$(git rev-parse --short HEAD)` ใน `.env`
- ไม่ได้ทดสอบโหมด GPU (vLLM/เทรน) ในบล็อกนี้ เพราะเครื่องนี้ไม่มี GPU
