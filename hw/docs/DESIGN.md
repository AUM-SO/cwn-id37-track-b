# Design · VoiceOfCustomer (ข้อ 2 · แทร็ก B)

อ้างอิง: `REQUIREMENTS.md` · README การบ้าน หัวข้อ "ระบบที่ต้องสร้าง" · "การวัด Serving" · "รูปแบบล็อก NGINX" · "schema ของ predictions.jsonl" · "ข้อกำหนดของเว็บเพื่อการตรวจ"

ป้ายเครื่อง (`STUDENT_TAG`) ของข้อนี้คือ `hw-37b-01an7l` (nonce แทร็ก B `01an7lyf64w2` · SEED `2152621145`)

## 1. Architecture (Mermaid 1/4)

```mermaid
flowchart LR
  subgraph Local["เครื่องเรา (docker compose)"]
    B[เบราว์เซอร์] -->|HTTP :3430| W[web · Next.js]
    W --> DB[(db · PostgreSQL<br/>items = Outbox)]
    D[Dispatcher<br/>ในโปรเซสของ web] -->|FOR UPDATE SKIP LOCKED| DB
    subgraph Mock["AI_MODE=mock"]
      NM[nginx · least_conn :8080] --> M0[mock-ai-0]
      NM --> M1[mock-ai-1]
    end
  end
  subgraph Rented["เครื่องที่เช่า 1 โหนด × 2 GPU (AI_MODE=gpu)"]
    NG[NGINX least_conn :8080<br/>API key · Failover · log hw] --> G0[GPU 0 · vLLM 8001]
    NG --> G1[GPU 1 · vLLM 8002]
  end
  D -->|POST /v1/chat/completions + Bearer key| NM
  D -.->|AI_BASE_URL ผ่านอินเทอร์เน็ต| NG
```

- Dispatcher เป็นฝ่ายเรียกเสมอ เครื่องที่เช่าไม่เรียกกลับ
- กติกา R1–R4 · G7 คิดที่เว็บ (`web/lib/rules.ts`) ชุดเดียวทั้ง 2 โหมด ฝั่ง GPU ส่งกลับเฉพาะผลของโมเดล (ข้อความ JSON + `logprobs`)
- mock ตอบรูปแบบเดียวกับ vLLM จึงใช้โค้ด Dispatcher และโค้ดคิด `conf_pct` ชุดเดียวทั้ง 2 โหมด
- ข้อความลูกค้าอยู่ใน PostgreSQL และเครื่องที่เช่าเท่านั้น ไม่เขียนลงล็อก (NGINX บันทึกเฉพาะ `$uri` ไม่บันทึก body · vLLM เปิดด้วย `--disable-log-requests`)
- `AI_BASE_URL` และ `AI_API_KEY` อ่านจาก `.env` (โหมดจำลองชี้ `http://nginx:8080`)

## 2. ER (Mermaid 2/4)

```mermaid
erDiagram
  USERS ||--o{ BATCHES : submits
  BATCHES ||--|{ ITEMS : contains
  ITEMS ||--o{ ATTEMPTS : "dispatch tries"
  ITEMS ||--o{ OVERRIDES : "reviewer edits"
  USERS ||--o{ OVERRIDES : makes
  USERS {
    int id PK
    text username UK
    text password_hash
    text role "submitter|reviewer|admin"
    text unit "U1|U2|null"
  }
  BATCHES {
    int id PK
    int user_id FK
    text unit
    bool urgent
    timestamptz created_at
  }
  ITEMS {
    int id PK
    int batch_id FK
    text unit
    bool urgent
    text filename "data-item: ลำดับในชุด เริ่มที่ 1"
    text text "ข้อความลูกค้า"
    text state "QUEUED|PROCESSING|DONE"
    text status "OK|WARN|ALERT|INVALID|ERROR|null"
    text original_status
    int seq "data-seq, null until first pick"
    int attempts "0-3"
    text upstream "X-Upstream"
    text request_id "X-Request-Id"
    jsonb raw
    jsonb answer
    timestamptz received_at
    timestamptz next_try_at
  }
  ATTEMPTS {
    int id PK
    int item_id FK
    int n "1-3"
    int http_status
    text upstream
    text request_id
    text error
    timestamptz t_send
    timestamptz t_recv
  }
  OVERRIDES {
    int id PK
    int item_id FK
    int reviewer_id FK
    text old_status
    text new_status
    text reason
    timestamptz created_at
  }
```

ตาราง `dispatcher_state` (1 แถว): `paused bool` · `seq_counter int` · `urgent_streak int`

## 3. Sequence (Mermaid 3/4)

```mermaid
sequenceDiagram
  actor S as staff1
  participant W as web
  participant DB as PostgreSQL
  participant D as Dispatcher
  participant N as NGINX
  participant G as upstream
  S->>W: POST /api/batches (text, urgent)
  W->>W: ตรวจ G1 G2 G3
  W->>DB: นับ P (ปกติ QUEUED+PROCESSING) ตรวจ G6
  alt ผิดกติกา
    W-->>S: 400 หรือ 429 + Retry-After (ไม่บันทึกรายการใด)
  else ผ่าน
    W->>DB: INSERT items state=QUEUED (ทรานแซกชันเดียว)
    W-->>S: 201
  end
  loop ทุก 100 ms ขณะไม่ paused
    D->>DB: เลือกรายการถัดไปตาม G4 FOR UPDATE SKIP LOCKED · seq = ++seq_counter (เฉพาะครั้งแรก)
    D->>N: POST /v1/chat/completions · Bearer key · X-Attempt
    N->>G: least_conn
    G-->>N: 200 {choices: message.content + logprobs}
    N-->>D: + X-Request-Id · X-Upstream
    alt 200 และแปลง JSON ได้
      D->>D: conf_pct จาก logprobs ของค่า label
      D->>DB: บันทึก raw answer · status = rules(answer, L) · state=DONE
    else ไม่สำเร็จ · แปลงไม่ได้ · เกิน 60 วินาที
      D->>DB: attempts+1 · ถ้า = 3 → status=ERROR · ไม่เช่นนั้นกลับเป็น QUEUED
    end
  end
  S->>W: GET /results
  W->>DB: อ่านตามสิทธิ์ G12
```

## 4. State (Mermaid 4/4)

```mermaid
stateDiagram-v2
  [*] --> QUEUED: รับชุด
  QUEUED --> PROCESSING: Dispatcher หยิบ
  PROCESSING --> OK: 200 และ R3 มั่นใจ ≥ 50
  PROCESSING --> WARN: 200 และ R1 < 80 · R2 · R3 < 50
  PROCESSING --> ALERT: 200 และ R1 ≥ 80
  PROCESSING --> INVALID: 200 และ R4
  PROCESSING --> QUEUED: ไม่สำเร็จ attempts < 3
  PROCESSING --> ERROR: ไม่สำเร็จ attempts = 3
  OK --> WARN: reviewer แก้ผล (G8)
  WARN --> OK: reviewer แก้ผล
  ALERT --> OK: reviewer แก้ผล
  INVALID --> OK: reviewer แก้ผล
  OK --> [*]
  WARN --> [*]
  ALERT --> [*]
  INVALID --> [*]
  ERROR --> [*]
```

ผู้ตรวจทานแก้ระหว่าง `OK` `WARN` `ALERT` `INVALID` ได้ทุกทิศ (แผนภาพแสดงตัวอย่างบางเส้น) · `original_status` เก็บสถานะจากโมเดลครั้งแรก

## 5. API contract · Dispatcher ↔ NGINX ↔ upstream

| Method · Path | ผู้ตอบ | Auth | หน้าที่ |
|---|---|---|---|
| `GET /lb/health` | NGINX | ไม่ต้อง | 200 `{"status":"ok"}` |
| `GET /health` | upstream | ไม่ต้อง | ความพร้อมของ replica |
| `POST /v1/chat/completions` | upstream ผ่าน NGINX `least_conn` | `Authorization: Bearer <AI_API_KEY>` | แยกข้อความ 1 ข้อความ (รูปแบบ OpenAI ของ vLLM) |

**คำขอ** (JSON · header `X-Attempt: 1|2|3` ให้ mock ใช้ตัดสิน `fail2` เพราะ least_conn อาจส่งไปคนละ container):

```json
{"model": "voc",
 "messages": [{"role": "system", "content": "<system prompt ใน results/train/prompt.md>"},
              {"role": "user", "content": "<ข้อความ>"}],
 "temperature": 0, "max_tokens": 16, "logprobs": true, "top_logprobs": 1, "stream": false}
```

- `model`: `voc` = adapter ที่เทรน (`--lora-modules voc=<path>`) · `base` = โมเดลตั้งต้น (`--served-model-name base`) ใช้วัด Baseline โดยไม่ปิดเปิด replica · เว็บอ่านจาก `AI_MODEL` ค่าเริ่มต้น `voc`
- system prompt มีที่เดียวต่อภาษา (`web/lib/prompt.ts` และ `ai/common/prompt.py`) และมี unit test เทียบว่าตรงกันทุกไบต์
- ข้อความยาวเกิน 500 ตัวอักษรตัดเหลือ 500 ตัวแรก (เฉพาะตอนเทรนและวัด เว็บปฏิเสธตาม G2)

**คำตอบ 200** (เฉพาะช่องที่ใช้):

```json
{"id": "chatcmpl-...", "model": "voc",
 "choices": [{"index": 0, "finish_reason": "stop",
   "message": {"role": "assistant", "content": "{\"label\": \"neg\"}"},
   "logprobs": {"content": [{"token": "{\"", "logprob": -0.0001, "top_logprobs": []},
                            {"token": "label", "logprob": -0.0001, "top_logprobs": []},
                            {"token": "\":", "logprob": -0.0001, "top_logprobs": []},
                            {"token": " \"", "logprob": -0.0001, "top_logprobs": []},
                            {"token": "neg", "logprob": -0.0726, "top_logprobs": []},
                            {"token": "\"}", "logprob": -0.0001, "top_logprobs": []}]}}],
 "usage": {"prompt_tokens": 120, "completion_tokens": 7, "total_tokens": 127}}
```

**วิธีคิด `raw` และ `answer`** (TypeScript ใน `web/lib/answer.ts` และ Python ใน `ai/common/answer.py` ใช้ขั้นตอนเดียวกัน ทดสอบด้วย `ai/common/answer_cases.json` ชุดเดียว):

1. `text` = `choices[0].message.content` · แปลงเป็น JSON 1 ก้อน และ `label` ต้องเป็น string · ไม่ได้ → `answer = null` → นับเป็นไม่สำเร็จตาม G5
2. ต่อ `token` ทุกตัวเป็นข้อความเดียว หาช่วงตัวอักษรของค่า `label` (ไม่รวมเครื่องหมายคำพูด) · `raw.logprobs` = token ที่ทับช่วงนั้นตามลำดับ
3. `conf` = exp(ผลรวม `logprob` ของ token ในข้อ 2) · `conf_pct` = ⌊conf × 100⌋ จำกัดในช่วง 0–100 · ไม่มี token ที่ทับช่วง → `answer = null`
4. `answer` = `{"label": ค่าตัวพิมพ์เล็กตัดช่องว่างหัวท้าย, "conf_pct": จำนวนเต็ม}` · `raw` = `{"text", "logprobs": [{"token","logprob"}], "completion_tokens"}`

ห้ามให้โมเดลพิมพ์ตัวเลขความมั่นใจเอง · ข้อผิดพลาด: 401 key ผิด (NGINX ตรวจก่อนในโหมด GPU · mock ตรวจเอง) · 400 คำขอผิดรูป · 500 mock `poison` `fail2` · 502 503 504 upstream ล้ม

**NGINX (ทั้ง 2 โหมด):**

```nginx
upstream ai { least_conn;
  server 127.0.0.1:8001 max_fails=1 fail_timeout=30s;   # GPU 0
  server 127.0.0.1:8002 max_fails=1 fail_timeout=30s;   # GPU 1
}
log_format hw '$request_id|$msec|$upstream_addr|$upstream_response_time|$request_time|$status|$request_method|$uri|hw-37b-01an7l';
proxy_buffering off;                                     # SSE ของ loadgen
proxy_next_upstream error timeout non_idempotent;
client_max_body_size 32m;
add_header X-Request-Id $request_id always;
add_header X-Upstream   $upstream_addr always;
```

API key อยู่ในไฟล์ `include` แยกที่ไม่ commit · โหมดจำลองใช้ `mock-ai-0:8001` และ `mock-ai-1:8002` กับ `fail_timeout=10s`

## 6. Outbox และ Dispatcher (G3 · G4 · G5 · G6)

- **G3:** `POST /api/batches` ตรวจ `urgent && n > 5` → 400 ก่อนบันทึก · ค่าเพดานอ่านจาก `rules.ts` จุดเดียว
- **G1 · G2:** `POST /api/batches` รับ JSON `{"text": "<ทั้งกล่อง>", "urgent": bool}` แยกบรรทัดด้วย `\n` หรือ `\r\n` · ขึ้นบรรทัดใหม่ท้ายสุด 1 ครั้งไม่นับเป็นรายการ · บรรทัดว่างอื่นปฏิเสธทั้งชุด · นับ L เป็น code point หลังตัดส่วนนำจำลองและช่องว่างหัวท้าย
- **G6:** ในทรานแซกชันเดียวกับ INSERT: `SELECT count(*) FROM items WHERE NOT urgent AND state IN ('QUEUED','PROCESSING') FOR UPDATE` (ล็อกตารางด้วย advisory lock เพื่อกันสองชุดผ่านพร้อมกัน) · ถ้า `P + n > 200` → 429 และ `Retry-After = max(60, ceil((P + n − 200) / 8) × 60)` · ชุดด่วนข้ามการตรวจนี้ · ข้อความใน `submit-error` บอกจำนวนนาทีที่ควรรอ
- **G4:** Dispatcher อ่าน `urgent_streak` · ถ้ามีปกติรอและ `urgent_streak = 4` → หยิบปกติที่ `received_at` เก่าสุด · ไม่เช่นนั้นหยิบด่วนเก่าสุดก่อน ถ้าไม่มีหยิบปกติ · หยิบด่วน → `urgent_streak + 1` · หยิบปกติ → 0 · `seq` ได้ค่าจาก `seq_counter + 1` เฉพาะการหยิบครั้งแรกของรายการ · ทำงานทีละรายการต่อ worker แต่ส่งพร้อมกันได้ 8 คำขอ (ลำดับการหยิบยังเรียงตามกฎ)
- **G5:** แต่ละครั้งที่ส่งบันทึกแถวใน `attempts` · HTTP ≠ 200 · เกิน 60 วินาที · หรือคำตอบแปลงไม่ได้ → `attempts + 1` · < 3 กลับเป็น `QUEUED` (ลำดับเดิม) · = 3 → `ERROR` ไม่ส่งครั้งที่ 4
- **Telemetry:** `upstream-row` สร้างจาก `attempts` ล่าสุดต่อ `upstream` · `data-state=down` เมื่อคำขอล่าสุดไป upstream นั้นล้ม หรือไม่มีคำตอบจากมันใน 30 วินาทีล่าสุดขณะที่อีกตัวมี

## 7. ข้อกำหนดของเว็บเพื่อการตรวจ (ครบ 5 ส่วน)

### 7.1 การเปิดระบบ

```bash
cd hw/app
cp .env.example .env
docker compose up -d --build
```

`GET http://127.0.0.1:3430/api/health` → 200 `{"status":"ok"}` ภายใน 600 วินาที · `.env.example`: `AI_MODE=mock` · `ENABLE_TEST_API=1` · `TEST_KEY=hw-test-key` · `BUG_MODE=0` · `MOCK_DELAY_MS=200` · `STUDENT_TAG=hw-37b-01an7l` · service: `web` `db` `nginx` `mock-ai-0` `mock-ai-1` · ล็อก NGINX ที่ `hw/app/logs/nginx_access.log` · ชุด 30 รายการเสร็จใน 60 วินาที

### 7.2 บัญชีทดสอบ

รหัสผ่าน `Hw-test-pass` ทุกบัญชี (seed เฉพาะโหมดจำลอง): `staff1` ผู้ส่งงาน `U1` · `staff2` ผู้ส่งงาน `U2` · `reviewer1` ผู้ตรวจทาน ทุกหน่วยงาน · `admin1` ผู้ดูแลระบบ

### 7.3 ตัวประมวลผลจำลองและ API ทดสอบ

- mock ตอบรูปแบบหัวข้อ 5 จากส่วนนำ `[[<label>:<conf_pct>]]` และช่องว่าง 1 ตัวที่ตามมา (`<label>` เป็นอักขระใดก็ได้ยกเว้น `]` และ `:`) · ไม่มีส่วนนำ = `neu` 90 · logprob ของค่า `label` = ln((conf_pct + 0.5) ÷ 100) เพื่อให้ปัดลงแล้วได้ค่าเดิม (100 → 0) · หน่วง `MOCK_DELAY_MS` · ข้อความมี `poison` → 500 ทุกครั้ง · `fail2` → 500 เมื่อ `X-Attempt` ≤ 2
- `POST /api/test/reset` และ `POST /api/test/dispatcher {"paused": bool}` ต้องมี `X-Test-Key: hw-test-key` และเปิดเมื่อ `ENABLE_TEST_API=1`

### 7.4 หน้าเว็บ · data-testid · แอตทริบิวต์

| หน้า | เส้นทาง | data-testid |
|---|---|---|
| เข้าสู่ระบบ | `/login` | `login-username` `login-password` `login-submit` `login-error` |
| ส่งงาน | `/submit` | `submit-text` (textarea 1 บรรทัดต่อ 1 ข้อความ) `submit-urgent` `submit-send` `submit-error` |
| ผล | `/results` | `result-row` + ปุ่ม `override-open` (เฉพาะ reviewer) |
| แก้ผล | กล่องโต้ตอบ | `override-status` `override-reason` `override-submit` `override-error` |
| รายงาน | `/report` | `report-date` `report-row` `report-export-csv` |
| สถานะระบบ | `/telemetry` | `telemetry-pending` `upstream-row` |
| ทุกหน้า | — | `build-stamp` (`STUDENT_TAG` · `AI_MODE` · commit สั้น · เวลา UTC · โหมด GPU เพิ่ม instance id) |

`result-row`: `data-item` `data-unit` `data-urgent` `data-status` `data-original-status` `data-seq` `data-attempts` `data-upstream` `data-request-id` · `report-row`: `data-unit` `data-ok-rate` `data-alert` (`red`/`none`) `data-total` `data-n-ok` `data-n-warn` `data-n-alert` `data-n-invalid` `data-n-error` · `upstream-row`: `data-upstream` `data-state` `data-count`
`data-item` = ลำดับของข้อความในชุด เริ่มที่ 1 · `/results` ไม่แบ่งหน้า (≥ 300 แถว) ใหม่อยู่บน (`?sort=priority` เรียง `ALERT` → `WARN` → ที่เหลือ เป็นมุมมองเสริม) · `/report` เปิดเป็นวันนี้ตาม Asia/Bangkok · คำขอที่ถูกปฏิเสธแสดงข้อความและไม่บันทึกรายการใด · ไม่มีสิทธิ์ → กลับ `/login` หรือ 403

### 7.5 สิ่งที่ชุดทดสอบของผู้สอนตรวจ (V1–V17)

ออกแบบให้รองรับทุกข้อ: V1 เปิดระบบ/ล็อกอิน · V2–V5 ค่าขอบ R1–R4 (ตาราง BR-R1…R4) · V6 G7 · V7 G1 G2 · V8 G3 · V9 G4 ผ่าน `/api/test/dispatcher` · V10 G5 ผ่าน `fail2` `poison` · V11 G6 · V12 G8 · V13 G9–G11 · V14 G12 · V15 upstream 2 ตัวมี `data-count` > 0 · V16 หยุด `mock-ai-1` แล้วงานยังจบ (NGINX `proxy_next_upstream` + G5) · V17 `BUG_MODE=1` ผิด 3 กติกาตาม `BUGS-SECRET.md`

## 8. โครงโค้ดเป้าหมายใต้ `hw/app/`

โครงเว็บตั้งต้นมาจากระบบ SiteGate ของแทร็ก A (ผู้สอบคนเดียวกัน) ที่ผ่านการทดสอบแล้ว ทีม AI ของแทร็ก B ปรับเป็น VoiceOfCustomer

```text
docker-compose.yml (project name voc37b) · .env.example · logs/
web/      Next.js (app/ · lib/rules.ts · lib/answer.ts · lib/prompt.ts · dispatcher/ · db/ · tests/)
nginx/    nginx.mock.conf · nginx.gpu.conf (c3) · nginx_c1.conf · nginx_c2.conf
mock-ai/  server.py (FastAPI · รูปแบบ vLLM · stream ได้) · Dockerfile
dashboard/ Live Training Dashboard (1280×720 · 4 ช่อง) + capture.js (Playwright ทุก 20 วินาที)
ai/common/  prompt.py · answer.py · answer_cases.json · nonce.py
ai/train/   prepare_data.py · train.py (QLoRA · train-log.csv · val-log.csv) · eval_val.py
ai/serve/   cluster.sh (vLLM c1 c2 c3 · kill-gpu1)
ai/eval/    run_eval.py (ORDER · 4 คำขอพร้อมกัน · base แล้ว voc) · score.py
ai/loadgen/ loadgen.py (SSE · ขั้น 1–512 · กติกาหยุด) · summarize.py · failover.py
```
