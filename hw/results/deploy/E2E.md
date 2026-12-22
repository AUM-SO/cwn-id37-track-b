# E2E (C1) · VoiceOfCustomer บน GPU จริง

**เวลา:** 2026-12-22 08:12 UTC (ช่วง `serve`) · เว็บบนเครื่องเรา `AI_MODE=gpu` (`docker-compose.gpu.yml`) · Dispatcher → SSH tunnel → NGINX `least_conn` :8080 บนเครื่องที่เช่า (instance `67277271` · ป้าย `hw-37b-01an7l`) → vLLM 2 replica (GPU 0 พอร์ต 8001 · GPU 1 พอร์ต 8002) · โมเดล `voc` (Qwen3-4B-Instruct-2507 + adapter ที่เทรนเอง)

**build-stamp ที่หน้าเว็บ:** `hw-37b-01an7l · gpu · a987178 · 2026-12-22T08:12:10Z · 67277271` · GIF: [`evidence/gif/gpu-e2e.gif`](../../evidence/gif/gpu-e2e.gif) (ส่ง 10 รายการ → ผลสุดท้าย → build-stamp → หน้า `/telemetry` ที่ upstream ทั้ง 2 กลุ่ม `up`)

**รายการ:** 10 รายการแรกของ `ORDER` ของชุดวัดผลลับ (เรียงตาม `sha256("01an7lyf64w2:" + id)`) ส่งผ่านหน้า `/submit` ของ `staff1` เป็น 1 ชุด ข้อความไม่ได้ออกนอกเครื่องเรากับเครื่องที่เช่า (ไม่มีบริการ AI ภายนอก) · `data-item` = ลำดับในชุด = ลำดับใน `ORDER`

| ลำดับใน ORDER | id | data-seq | request_id | x_upstream | กลุ่ม GPU | label · conf_pct | สถานะ | พบใน nginx_access.log |
|---|---|---|---|---|---|---|---|---|
| 1 | 5be92fa6 | 6 | `0da0de8f4e838dff8615ebb426db4985` | 127.0.0.1:8001 | GPU 0 | pos · 99 | OK | พบ (200) |
| 2 | fd073135 | 8 | `d1c16d8ddc9d10873ea507568b65db5e` | 127.0.0.1:8002 | GPU 1 | neu · 98 | OK | พบ (200) |
| 3 | 2231cc82 | 9 | `d2b9a9d6a4667c83e1ebe3f687f20223` | 127.0.0.1:8001 | GPU 0 | neu · 79 | OK | พบ (200) |
| 4 | 715f5124 | 10 | `20b881af343d0e4258aa4c547a0ee765` | 127.0.0.1:8002 | GPU 1 | neu · 54 | OK | พบ (200) |
| 5 | 8cc1679a | 1 | `13af232c2655aef3e32f00bc224a9a95` | 127.0.0.1:8002 | GPU 1 | pos · 97 | OK | พบ (200) |
| 6 | 0d036939 | 2 | `02d66b828a08a6bdf84588f60d67e775` | 127.0.0.1:8001 | GPU 0 | pos · 59 | OK | พบ (200) |
| 7 | 159e3a68 | 3 | `f38d53db6f6ba8e25a65cdf35ce4835a` | 127.0.0.1:8001 | GPU 0 | neu · 99 | OK | พบ (200) |
| 8 | 41f67232 | 4 | `c7ead157ad352bace3d34d671106aedd` | 127.0.0.1:8002 | GPU 1 | pos · 99 | OK | พบ (200) |
| 9 | b846ca20 | 5 | `2af0c3c267addeb7ab9cc45abdd2bc68` | 127.0.0.1:8002 | GPU 1 | neu · 99 | OK | พบ (200) |
| 10 | 21315fd3 | 7 | `8d2e6b591193d3da9fb1e33bc51a7a72` | 127.0.0.1:8002 | GPU 1 | q · 86 | WARN | พบ (200) |
GPU 0 = 4 รายการ · GPU 1 = 6 รายการ · ทุก `request_id` พบใน `results/serving/nginx_access.log` และที่อยู่ upstream ตรงกับ `data-upstream` (K7) · หน้า `/telemetry` ท้ายฉาก: `127.0.0.1:8001` `up` จำนวนคำตอบ 4 · `127.0.0.1:8002` `up` จำนวนคำตอบ 6

หมายเหตุ: ฉากนี้ถ่ายซ้ำหลายรอบก่อนรอบที่รายงาน (รอบแรกล้มเพราะบัญชีทดสอบไม่ถูก seed ในโหมด GPU เว็บ seed เฉพาะโหมดจำลอง จึงเปิดเว็บโหมดจำลองหนึ่งครั้งเพื่อให้ได้บัญชีแล้วสลับเป็นโหมด GPU · รอบถัดมาแก้ให้ `build-stamp` แสดงเวลา UTC ปัจจุบันทุกคำขอและเลื่อนจอให้เห็น stamp) ทุกรอบผ่านเครื่องเดียวกันและอยู่ใน `nginx_access.log`
