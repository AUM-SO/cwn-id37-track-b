# REPORT · voc37b

**run:** `voc37b-merged` · `/workspace/.agent-team/voc37b-merged` · โจทย์: สร้างระบบ VoiceOfCustomer (ข้อ 2 · แทร็ก B · ป้ายเครื่อง hw-37b-01an7l) ครบทั้งเว็บ Next.js + PostgreSQL Outbox + Dispatcher + โหมดจำลอง NGINX/mock-ai พอร์ต 3430 และชุด AI: เทรน QLoRA Qwen3-4B-Instruct-2507 (≤ 60 นาที), vLLM 2 GPU (8001 · 8002) หลัง NGINX c1/c2/c3, สคริปต์วัดชุดลับ/loadgen/failover และ Live Training Dashboard

## ตารางบล็อก (แผน vs จริง)

| บล็อก | สกิล | บัญชีแผน | บัญชีจริง | นาทีแผน | นาทีจริง | tokens (ไม่รวม cache read) | ครั้ง | สถานะ | ไฟล์ผล |
|---|---|---|---|---|---|---|---|---|---|
| **B01** | ⚙️ cyolo | cyolo1(ทำ) | yolo1(ทำ) | 2.38 | 0.33 | 22,070 | 1 | ok | ✅ docker-compose.yml |
| B02 | 🖼️ image | cyolo2(ทำ) | yolo2(ทำ) | 0.20 | 0.28 | 19,417 | 1 | ok | ❌ web/public/logo.png |
| B03 | ⚙️ cyolo | cyolo2(ทำ) | yolo1(ทำ) | 2.38 | 0.40 | 19,331 | 1 | ok | ✅ web/db/schema.sql |
| **B04** | 🔍 review | yolo1(ทำ), cyolo1(ตรวจ) | yolo1(ทำ), yolo2(ตรวจ) | 5.60 | 8.33 | 231,817 | 2 | ok | ✅ web/lib/rules.ts |
| B05 | ⚙️ cyolo | cyolo1(ทำ) | yolo2(ทำ) | 2.38 | 0.70 | 31,768 | 1 | ok | ✅ mock-ai/server.py |
| B06 | 🔍 review | yolo1(ทำ), cyolo1(ตรวจ) | yolo1(ทำ), yolo2(ตรวจ) | 5.60 | 3.48 | 151,846 | 2 | ok | ✅ web/dispatcher/index.ts |
| **B07** | 🧠 yolo | yolo2(ทำ) | yolo2(ทำ) | 4.47 | 1.68 | 65,692 | 1 | ok | ✅ web/app/api/batches/route.ts |
| **B08** | 🧠 yolo | yolo2(ทำ) | yolo1(ทำ) | 4.47 | 1.95 | 71,345 | 1 | ok | ✅ web/app/results/page.tsx |
| B09 | 🧠 yolo | yolo2(ทำ) | yolo1(ทำ), yolo2(ทำ) | 8.93 | 0.87 | 314,631 | 2 | ok | ✅ ai/train/train.py |
| B10 | ⚙️ cyolo | cyolo2(ทำ) | yolo1(ทำ) | 5.95 | 7.78 | 159,922 | 1 | ok | ✅ ai/serve/cluster.sh |
| B11 | 🧠 yolo | yolo1(ทำ) | yolo2(ทำ) | 8.93 | 7.67 | 163,102 | 1 | ok | ✅ ai/loadgen/loadgen.py |
| B13 | 🧠 yolo | - | yolo1(ทำ) | - | 8.60 | 204,762 | 1 | ok | ✅ ai/eval/run_eval.py |
| B14 | 🧠 yolo | - | yolo2(ทำ) | - | 12.63 | 281,616 | 1 | ok | ✅ ai/loadgen/summarize.py |
| **B12** | ⚙️ cyolo | cyolo1(ทำ) | yolo2(ทำ) | 5.95 | 23.23 | 212,772 | 1 | ok | ✅ TEST.md |

- tokens รวมของบล็อก **1,950,091** = ผลรวมจาก ledger ของ run (17 การเรียก) **1,950,091** ✅ ตรงกัน
- การเรียกที่ไม่ใช่บล็อก (ตรวจความพร้อม ฯลฯ): 0 ครั้ง · 0 tokens (ไม่นับในตาราง)
- เวลารวม: แผน 22.9 นาที · จริง 110.6 นาที
- บล็อกเสร็จ 14/14

## ภาพ

![Gantt จริง](gantt-actual.png)

![แผน vs จริง](compare.png)

## ความต่างระหว่างแผนกับของจริง

- B01: แผน cyolo1(ทำ) → จริง yolo1(ทำ)
- B02: แผน cyolo2(ทำ) → จริง yolo2(ทำ)
- B03: แผน cyolo2(ทำ) → จริง yolo1(ทำ)
- B04: แผน yolo1(ทำ), cyolo1(ตรวจ) → จริง yolo1(ทำ), yolo2(ตรวจ)
- B05: แผน cyolo1(ทำ) → จริง yolo2(ทำ)
- B06: แผน yolo1(ทำ), cyolo1(ตรวจ) → จริง yolo1(ทำ), yolo2(ตรวจ)
- B08: แผน yolo2(ทำ) → จริง yolo1(ทำ)
- B09: แผน yolo2(ทำ) → จริง yolo1(ทำ), yolo2(ทำ)
- B10: แผน cyolo2(ทำ) → จริง yolo1(ทำ)
- B11: แผน yolo1(ทำ) → จริง yolo2(ทำ)
- B12: แผน cyolo1(ทำ) → จริง yolo2(ทำ)
- (export ส่งเป็นฝั่ง yolo/cyolo ไม่ผูกบัญชี เพื่อให้ failover ของ agent-team ทำงาน → agent-team เลือกบัญชีในฝั่งเองตามโหลด/โควตา ดู references/run.md)
- event worker_stop:  → โควตา 80% ≥ เกณฑ์ 80%
- event worker_stop:  → โควตา 84% ≥ เกณฑ์ 80%
- event worker_switch: B12 yolo2→ บัญชี yolo2 หยุดรับงาน: โควตา 84% ≥ เกณฑ์ 80%

## ตัวปรับเวลา k (calib.json)

`/workspace/plans/calib.json`: {"cyolo": 0.5408, "image": 0.0378, "review": 0.326, "yolo": 0.1622}

k = นาทีจริง ÷ นาทีแผน (ก่อนคูณ k) แยกตามสกิล · `plan` ครั้งถัดไปคูณเวลาแต่ละบล็อกด้วย k ของสกิลนั้น

## สรุปความคลาดจากแผน (เขียนเพิ่มหลังรัน)

**บล็อกที่คลาดจากแผนมากที่สุด: B12** (รวมระบบ · smoke test) แผน 5.95 นาที จริง 23.23 นาที (ราว 4 เท่า) เพราะ B12 ไม่ได้แค่รวมระบบ แต่ต้อง build จริง รัน smoke test 104 ข้อ 2 รอบ รัน `BUG_MODE=1` แล้วแก้ไฟล์ที่บล็อกก่อนหน้าทำไม่ครบ (หน้า `/submit` ที่ B08 ไม่ได้แก้ เพราะช่อง "ไฟล์ผล" ของ B08 ระบุไว้ไฟล์เดียว) บล็อกอื่นเร็วกว่าแผนเพราะตัวปรับเวลา k ของ `yolo` ตั้งต้น 1.0 แต่งานจริงเร็วกว่ามาก (k ใหม่ yolo 0.16)

**เวลารวมจริง 110.6 นาที เทียบแผน 22.9 นาที** ไม่ได้มาจากความช้าของบล็อก แต่มาจาก **การหยุดรอโควตา**: ที่ 12:00 บัญชี `yolo1` และ `yolo2` ถึงเกณฑ์ 80% ทีมหยุดรับงานใหม่ B09 ล้มเพราะ yolo1 ชน 100% (ข้อความ "You've hit your 5-hour limit · resets 12:40pm") B12 ถูกบล็อก · หลังโควตารีเซ็ต (12:40) ผมสั่ง `team.py run --resume` ได้งาน B09 (เสร็จใน 0.87 นาทีเพราะส่วนใหญ่เขียนไว้แล้วก่อนล้ม · tokens ของครั้งที่ล้มรวมอยู่ในคอลัมน์ tokens) และ B12 ต่อ

**บล็อกที่เพิ่มระหว่างทาง (B13 · B14):** B11 (สคริปต์วัดชุดลับ · loadgen · failover · dashboard) ถูกเขียนให้ส่งไฟล์ผลไฟล์เดียว (`ai/loadgen/loadgen.py`) ตัวบล็อกจึงทำเฉพาะไฟล์นั้น ทั้งที่เกณฑ์เสร็จมีไฟล์อื่นอีก 10 ไฟล์ ซึ่งยังเป็นของแทร็ก A (YOLO · ภาพ · `/v1/detect`) จึงแยกงานที่เหลือเป็น **B13** (`run_eval.py` · `score.py` · `rehearse_mock.sh`) และ **B14** (`summarize.py` · `failover.py` · `run_load_failover.sh` · dashboard) รัน 1 รอบต่างหาก (`voc37b-b2-20261222-131423`) แล้วรวม `state.json` กับ `ledger.jsonl` ของ 2 รอบเป็นไฟล์เดียวใน `agent-team/` (ไฟล์ดิบของแต่ละรอบอยู่ใน `agent-team/runs/`) · `blocks.json` จึงมี 14 บล็อก ส่วน `dag.png` และ `gantt-plan.png` เป็นแผนตอนวางครั้งแรก 12 บล็อก (B13 · B14 จึงไม่มีนาทีตามแผน)

**บัญชีต่างจากแผนทุกบล็อกที่เป็น cyolo / image / review** เพราะไม่มีบัญชี Codex ที่ใช้ได้ (แผนสร้างด้วยโควตาสมมติที่มี cyolo1 · cyolo2) ตอนรันจริงแปลงกราฟเป็น Claude อย่างเดียวด้วย `claude_only.py`: `cyolo` → `yolo` · `image` (B02) → Claude เขียนโลโก้เป็น SVG (`web/public/logo.svg` แทน `logo.png` จึงขึ้น ❌ ในตาราง) · `review` (B04 · B06) ผู้ทำ `yolo1` ผู้ตรวจ `yolo2` (ค่ายเดียวกัน)

**งานที่ทำนอกทีม:** Claude Code session หลักแก้ชื่อที่หลงเหลือของแทร็ก A ใน `web/components/Shell.tsx` · `web/package.json` · `web/lib/db.ts` · `web/lib/auth.ts` ก่อน B12 ทำ (B12 ตรวจซ้ำด้วย grep) · เพิ่ม `AI_API_KEY` ให้ container mock ใน `docker-compose.yml` · แก้ `mock-ai/server.py` ให้อ่านส่วนนำ `[[label:conf]]` ตามรูปแบบเดียวกับเว็บ · แก้ `nginx` ให้เขียนล็อกเฉพาะคำขอที่ถึง upstream · ใส่หมายเหตุ `B11-REQUIRED` ในไฟล์ที่ B14 ต้องแก้ (บั๊กที่พบตอนทำแทร็ก A: ภาพ timelapse ห่างเกิน 20 ± 5 วินาที และ `stopped_upstreams` บันทึกพอร์ตไม่ครบ) · นอกนั้นโค้ดใน `app/` มาจากทีมตามรอบข้างบน
