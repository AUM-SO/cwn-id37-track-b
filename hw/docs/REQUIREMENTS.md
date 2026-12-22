# Requirements · SiteGate (ข้อ 7 · แทร็ก A)

อ้างอิง: `USER-STORIES.md` · โจทย์กลาง (README การบ้าน) หัวข้อ "กติกากลาง" · `problems/07_sitegate.md` หัวข้อ 4–8

## 1. Functional Requirements (FR)

| รหัส | ความต้องการ |
|---|---|
| FR-01 | ผู้ใช้เข้าสู่ระบบด้วยชื่อผู้ใช้และรหัสผ่าน ระบบผูกบทบาทและหน่วยงานกับเซสชัน · รหัสผิดแสดง `login-error` |
| FR-02 | ผู้ส่งงานอัปโหลดภาพ JPG/PNG หลายไฟล์เป็น 1 ชุด ผ่าน `submit-files` และติ๊ก `submit-urgent` ได้ |
| FR-03 | ระบบตรวจทั้งชุดก่อนบันทึก (G1 · G2 · G3 · G6) · ชุดที่ผิดถูกปฏิเสธทั้งชุดพร้อมข้อความใน `submit-error` และไม่บันทึกรายการใด |
| FR-04 | ชุดที่รับถูกบันทึกเป็น 1 แถวต่อ 1 ภาพ สถานะ `QUEUED` ในตาราง Outbox ของ PostgreSQL |
| FR-05 | Dispatcher หยิบรายการด้วย `FOR UPDATE SKIP LOCKED` ตามลำดับ G4 ส่ง HTTP ไป NGINX พร้อม `Authorization: Bearer <AI_API_KEY>` และ `X-Request-Id` แล้วบันทึกผล `raw` · `X-Upstream` · `X-Request-Id` |
| FR-06 | เว็บแปลงผลของโมเดล (`answer` = จำนวน P · NH · NM · NV) เป็นสถานะตาม R1–R4 และ G7 ด้วยโค้ดชุดเดียวทั้งโหมดจำลองและโหมด GPU |
| FR-07 | Dispatcher ลองซ้ำตาม G5 และตั้ง `ERROR` เมื่อครบ 3 ครั้ง |
| FR-08 | หน้า `/results` แสดงทุกรายการที่ผู้ใช้มีสิทธิ์เห็นในหน้าเดียว รายการใหม่อยู่บน พร้อมแอตทริบิวต์ `data-*` ตาม DESIGN หัวข้อ 7 |
| FR-09 | ผู้ตรวจทานแก้สถานะของรายการผ่านกล่องโต้ตอบ (`override-*`) ตาม G8 และเก็บประวัติการแก้ |
| FR-10 | หน้า `/report` แสดงรายงานรายวันต่อหน่วยงานตาม G9 · G10 และดาวน์โหลด CSV ตาม G11 |
| FR-11 | หน้า `/telemetry` แสดงจำนวนรายการปกติที่ค้าง (`telemetry-pending`) และสถานะของแต่ละ upstream (`upstream-row`) |
| FR-12 | ทุกหน้ามี `build-stamp` แสดง `STUDENT_TAG` · `AI_MODE` · commit สั้น · เวลา UTC (โหมด GPU เพิ่ม instance id) |
| FR-13 | API ทดสอบ `POST /api/test/reset` และ `POST /api/test/dispatcher` เปิดเมื่อ `ENABLE_TEST_API=1` และต้องมี `X-Test-Key` |
| FR-14 | `GET /api/health` ตอบ 200 `{"status":"ok"}` |
| FR-15 | โหมดจำลอง: `mock-ai-0` และ `mock-ai-1` ตอบจากชื่อไฟล์ `p<P>_nh<NH>_nm<NM>_nv<NV>` (ต่อท้ายได้) · ชื่อแบบอื่น = `p3_nh0_nm0_nv0` · `poison` ตอบ 500 ทุกครั้ง · `fail2` ตอบ 500 สองครั้งแรก |
| FR-16 | โหมด GPU: YOLO11s ที่เทรนเองตอบผ่าน NGINX `least_conn` บน 2 GPU · `answer` นับกรอบที่ `conf` ≥ `conf_threshold` ของ 4 คลาส |
| FR-17 | `BUG_MODE=1` ทำให้กติกาผิด 3 ข้อที่ค่าขอบ ตาม `BUGS-SECRET.md` · `BUG_MODE=0` ถูกทั้งหมด |

## 2. Business Rules (BR) · ครบ 16 ข้อ

ค่าทศนิยมหรือร้อยละเทียบด้วยจำนวนเต็ม · จำนวนตัวอักษรนับ Unicode code point หลังตัดช่องว่างหัวท้าย

### 2.1 กติกากลาง G1–G12

| รหัส | กติกา | ค่าขอบ 3 จุด |
|---|---|---|
| BR-G1 | ชุดละ 1–30 รายการ | 29 → รับ · 30 → รับ · 31 → ปฏิเสธทั้งชุด (และ 0 → ปฏิเสธ) |
| BR-G2 | ภาพ JPG/PNG ไม่เกิน 5 MB (5 × 1024 × 1024 ไบต์) · ผิดรายการเดียวปฏิเสธทั้งชุด | 5,242,879 → รับ · 5,242,880 → รับ · 5,242,881 → ปฏิเสธ |
| BR-G3 | ชุดด่วนมีได้ไม่เกิน 5 รายการ | 4 → รับ · 5 → รับ · 6 → ปฏิเสธทั้งชุด |
| BR-G4 | หยิบด่วนก่อนปกติ · มีปกติรอ → ด่วนติดกันได้ไม่เกิน 4 · ในกลุ่มเดียวกันเรียงตามเวลารับ · วัดจาก `data-seq` | ด่วนติดกัน 3 → ถัดไปด่วนได้ · 4 → ถัดไปต้องปกติ · ไม่มีปกติรอ → ด่วนติดกันได้ไม่จำกัด |
| BR-G5 | ส่งรวมไม่เกิน 3 ครั้ง (ไม่สำเร็จ = HTTP ≠ 200 หรือเกิน 60 วินาที) · ครบ 3 → `ERROR` | ล้ม 1 แล้วสำเร็จ → ผลปกติ · ล้ม 2 แล้วสำเร็จ → ผลปกติ `data-attempts=3` · ล้ม 3 → `ERROR` |
| BR-G6 | P = รายการปกติ `QUEUED` + `PROCESSING` · ชุดปกติขนาด n รับเมื่อ P + n ≤ 200 · เกิน → 429 + `Retry-After` = max(60, ⌈(P + n − 200) ÷ 8⌉ × 60) · ชุดด่วนไม่ถูกนับ | 199 → รับ · 200 → รับ · 201 → 429 `Retry-After: 60` |
| BR-G7 | หลายเงื่อนไขใช้สถานะสำคัญสุด `INVALID` > `ALERT` > `WARN` > `OK` | `p16_nh1_nm0_nv0` → `INVALID` · `p5_nh0_nm1_nv3` → `ALERT` · `p5_nh0_nm1_nv0` → `WARN` |
| BR-G8 | แก้ผลได้เฉพาะผู้ตรวจทาน · เหตุผล ≥ 10 ตัวอักษร · เก็บสถานะเดิม ผู้แก้ เวลา | 9 → ปฏิเสธ · 10 → รับ · 11 → รับ |
| BR-G9 | อัตราปกติ = OK ÷ (OK + WARN + ALERT) × 100 ปัดครึ่งขึ้น 1 ตำแหน่ง · สถานะหลังแก้ · ไม่นับ `INVALID` `ERROR` · ตัวหาร 0 → `NA` · วันตาม Asia/Bangkok | OK 8/9 → 88.9 · OK 9/10 → 90.0 · ตัวหาร 0 → `NA` |
| BR-G10 | อัตราปกติ < 90.0 → แดง | 89.9 → แดง · 90.0 → ไม่แดง · 90.1 → ไม่แดง |
| BR-G11 | CSV คอลัมน์ `date,unit,total,ok,warn,alert,invalid,error,ok_rate` | — (ไม่มีตัวเลขขอบ) |
| BR-G12 | ผู้ส่งงาน: ส่งและดูของหน่วยงานตัวเอง · ผู้ตรวจทาน: ดูทุกหน่วยงาน แก้ผล ดูรายงาน · ผู้ดูแลระบบ: `/telemetry` อย่างเดียว | — (ไม่มีตัวเลขขอบ) |

### 2.2 กติกาเฉพาะ SiteGate R1–R4

| รหัส | กติกา | ค่าขอบ 3 จุด (จากตารางค่าขอบของโจทย์) |
|---|---|---|
| BR-R1 | NH ≥ 1 → `ALERT` | `p5_nh0_nm0_nv0` → `OK` · `p5_nh1_nm0_nv0` → `ALERT` · `p5_nh2_nm0_nv0` → `ALERT` |
| BR-R2 | NM = 1 → `WARN` · NM ≥ 2 → `ALERT` | เส้น NM = 1: `nm0` → `OK` · `nm1` → `WARN` · `nm2` → `ALERT` · เส้น NM = 2: `nm1` → `WARN` · `nm2` → `ALERT` · `nm3` → `ALERT` (P = 5 ทุกกรณี) |
| BR-R3 | NV ≥ 1 และ NV × 100 ≤ 50 × P → `WARN` · NV ≥ 1 และ NV × 100 > 50 × P → `ALERT` | `p4_nh0_nm0_nv1` (25%) → `WARN` · `p4_nh0_nm0_nv2` (50%) → `WARN` · `p4_nh0_nm0_nv3` (75%) → `ALERT` |
| BR-R4 | P = 0 หรือ P ≥ 16 → `INVALID` | เส้น P = 1: `p0` → `INVALID` · `p1` → `OK` · `p2` → `OK` · เส้น P = 16: `p15` → `OK` · `p16` → `INVALID` · `p17` → `INVALID` |

ไม่เข้ากติกาใด → `OK` · เกณฑ์สีแดงของรายงานข้อนี้ 90.0

## 3. Non-Functional Requirements (NFR)

| รหัส | ความต้องการ | ค่าที่วัด |
|---|---|---|
| NFR-01 | ความเร็ว (SLO) | p95 ของ `latency_ms` ของคำขอที่สำเร็จ ≤ **500 ms** ทุกระดับโหลดที่นับว่าผ่าน |
| NFR-02 | ความผิดพลาด (SLO) | error rate < **1%** ของคำขอทั้งหมดในแต่ละระดับโหลด |
| NFR-03 | คุณภาพโมเดล | `f1_no_hardhat` บนชุดวัดผลลับ 82 ภาพ ≥ **0.800** |
| NFR-04 | ดีกว่า Baseline | `f1_no_hardhat` ของโมเดลที่เทรน − ของ `baseline.pt` (จบ epoch 3) ≥ **0.050** |
| NFR-05 | ความพร้อมเมื่อ GPU ล่ม | ทดสอบ Failover: error ในช่วง [40, 90) วินาที = 0 · โหมดจำลอง: หยุด `mock-ai-1` แล้ว 20 รายการไม่เป็น `ERROR` |
| NFR-06 | เปิดระบบได้ | `cp .env.example .env && docker compose up -d --build` แล้ว `/api/health` ตอบ 200 ภายใน **600 วินาที** |
| NFR-07 | ความเร็วโหมดจำลอง | ชุด 30 รายการได้สถานะสุดท้ายครบภายใน **60 วินาที** |
| NFR-08 | ความปลอดภัย | ทุกคำขอไป NGINX ต้องมี API key · ไม่มี key · token · `.env` ใน repository ทุก branch |
| NFR-09 | เวลาเทรน | ช่วง `train` ≤ **60 นาที** · ≥ 10 epoch · seed ตามสูตรจาก nonce |

## 4. ตาราง User Story → Requirement

| User Story | ลำดับ | Requirement |
|---|---|---|
| US-01 | Must | FR-01 · BR-G12 |
| US-02 | Must | FR-02 · FR-03 · BR-G1 |
| US-03 | Must | FR-03 · BR-G2 |
| US-04 | Must | FR-02 · FR-03 · BR-G3 |
| US-05 | Must | FR-05 · BR-G4 |
| US-06 | Must | FR-06 · BR-R1 |
| US-07 | Must | FR-06 · BR-R2 |
| US-08 | Must | FR-06 · BR-R3 |
| US-09 | Must | FR-06 · BR-R4 |
| US-10 | Must | FR-06 · BR-G7 |
| US-11 | Must | FR-08 · BR-G12 |
| US-12 | Must | FR-09 · BR-G8 |
| US-13 | Must | FR-10 · BR-G9 |
| US-14 | Must | FR-10 · BR-G10 |
| US-15 | Should | FR-10 · BR-G11 |
| US-16 | Must | FR-03 · BR-G6 · FR-11 |
| US-17 | Should | FR-07 · BR-G5 |
| US-18 | Must | FR-11 · FR-12 · BR-G12 |
| US-19 | Should | FR-16 · NFR-05 |
| US-20 | Must | NFR-01 · NFR-02 · NFR-07 |
| US-21 | Must | FR-16 · NFR-03 · NFR-04 · NFR-09 |
| US-22 | Could | FR-08 |
