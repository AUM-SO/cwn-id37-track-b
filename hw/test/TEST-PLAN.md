# Test Plan · VoiceOfCustomer (ข้อ 2 · แทร็ก B)

อ้างอิง: `hw/docs/REQUIREMENTS.md` · `hw/docs/TEST-DATA.md` · `problems/02_voice_of_customer.md` หัวข้อ 9

## 1. ขอบเขต

- **ทดสอบ:** เว็บโหมดจำลอง (`AI_MODE=mock`) ทั้งหมดผ่านเบราว์เซอร์ด้วย Playwright (`test/e2e/voc.spec.js`) · API `/api/test/*` ใช้เตรียมสถานะเท่านั้น
- **ไม่ทดสอบในแผนนี้:** คุณภาพโมเดลและความจุบน GPU (วัดในระยะ M และ C ด้วยสคริปต์ ดู `results/`)
- **สภาพแวดล้อม:** `cd hw/app && cp .env.example .env && docker compose up -d --build` · Chromium · `baseURL=http://127.0.0.1:3430` · 1 worker · ไม่ retry
- **ก่อนทุก Test Case:** `POST /api/test/reset` (header `X-Test-Key: hw-test-key`) · ทุกข้อเตรียมข้อมูลเอง ไม่พึ่งผลของข้ออื่น · หยุดหรือเปิด Dispatcher ด้วย `POST /api/test/dispatcher`
- **หลักฐาน:** ทุก Test Case มี GIF ที่ `hw/evidence/gif/TC-*.gif`

## 2. Test Case

"ส่ง" = ล็อกอิน `staff1` วางข้อความใน `submit-text` แล้วกด `submit-send` · "สถานะ" = `data-status` ของ `result-row` หลังได้สถานะสุดท้าย

### 2.1 Test Case ขั้นต่ำของโจทย์ (17 ข้อ)

| รหัส | ขั้นตอน | ผลที่คาดหวัง | อ้าง |
|---|---|---|---|
| TC-R1-1 | ส่ง `[[neg:79]] ส่งช้า` | `WARN` | BR-R1 |
| TC-R1-2 | ส่ง `[[neg:80]] ส่งช้า` | `ALERT` | BR-R1 |
| TC-R1-3 | ส่ง `[[neg:81]] ส่งช้า` | `ALERT` | BR-R1 |
| TC-R2-1 | ส่ง `[[q:10]] มีสีดำไหม` | `WARN` | BR-R2 |
| TC-R2-2 | ส่ง `[[q:99]] มีสีดำไหม` | `WARN` | BR-R2 |
| TC-R3-1 | ส่ง `[[pos:49]] ใช้ได้` | `WARN` | BR-R3 |
| TC-R3-2 | ส่ง `[[pos:50]] ใช้ได้` | `OK` | BR-R3 |
| TC-R3-3 | ส่ง `[[pos:51]] ใช้ได้` | `OK` | BR-R3 |
| TC-R3-4 | ส่ง `[[neu:49]] ใช้ได้` | `WARN` | BR-R3 |
| TC-R3-5 | ส่ง `[[neu:50]] ใช้ได้` | `OK` | BR-R3 |
| TC-R3-6 | ส่ง `[[neu:51]] ใช้ได้` | `OK` | BR-R3 |
| TC-R4-1 | ส่ง `ดี` | `INVALID` | BR-R4 |
| TC-R4-2 | ส่ง `ดีๆ` | `OK` | BR-R4 |
| TC-R4-3 | ส่ง `ดีนะ` | `OK` | BR-R4 |
| TC-R4-4 | ส่ง `[[xx:90]] ส่งช้า` | `INVALID` | BR-R4 |
| TC-PRI-1 | ส่ง `[[neg:95]] แย` | `INVALID` | BR-G7 |
| TC-MOCK-1 | ส่ง `สินค้าถึงแล้ว` | `OK` | FR-15 |

### 2.2 กติกากลางและหน้าที่ของระบบ (50 ข้อ)

| รหัส | ขั้นตอน | ผลที่คาดหวัง | อ้าง |
|---|---|---|---|
| TC-AUTH-1 | ล็อกอินครบ 4 บัญชีด้วย `Hw-test-pass` | เข้าได้ทุกบัญชี เห็น `build-stamp` | FR-01 · BR-G12 |
| TC-AUTH-2 | ล็อกอิน `staff1` รหัสผิด | เห็น `login-error` อยู่ที่ `/login` | FR-01 |
| TC-HEALTH-1 | `GET /api/health` | 200 `{"status":"ok"}` | FR-14 |
| TC-G1-1 | ส่งชุดปกติ 29 ข้อความ | รับ 29 แถว | BR-G1 |
| TC-G1-2 | ส่งชุดปกติ 30 ข้อความ | รับ 30 แถว ได้สถานะสุดท้ายครบใน 60 วินาที | BR-G1 · FR-04 · NFR-08 |
| TC-G1-3 | ส่งชุดปกติ 31 ข้อความ | 400 · `submit-error` · ไม่มีแถวใหม่ | BR-G1 |
| TC-G1-4 | กดส่งโดยกล่องข้อความว่าง | `submit-error` · ไม่มีแถวใหม่ | BR-G1 |
| TC-G2-1 | ส่ง `ก` 499 ตัว | รับ | BR-G2 |
| TC-G2-2 | ส่ง `ก` 500 ตัว | รับ | BR-G2 |
| TC-G2-3 | ส่ง 2 บรรทัด บรรทัดที่ 2 ยาว 501 ตัว | 400 · ไม่มีแถวใหม่ทั้งชุด | BR-G2 · FR-03 |
| TC-G2-4 | ส่ง 3 บรรทัด บรรทัดกลางว่าง | 400 · ไม่มีแถวใหม่ทั้งชุด | BR-G2 · FR-03 |
| TC-G2-5 | ส่ง `[[neg:85]] ` ตามด้วย `ก` 500 ตัว | รับ และได้ `ALERT` (ส่วนนำไม่นับ) | BR-G2 |
| TC-G3-1 | ส่งชุดด่วน 4 ข้อความ | รับ · `data-urgent="true"` | BR-G3 |
| TC-G3-2 | ส่งชุดด่วน 5 ข้อความ | รับ · `data-urgent="true"` | BR-G3 |
| TC-G3-3 | ส่งชุดด่วน 6 ข้อความ | 400 · ไม่มีแถวใหม่ | BR-G3 |
| TC-G4-1 | หยุด Dispatcher → ปกติ 10 → ด่วน 5 + 5 → เปิด | `data-seq` 1–20 · ไม่มีด่วนติดกันเกิน 4 ขณะมีปกติรอ · ด่วนทุกรายการมาก่อนปกติรายการที่ 3 | BR-G4 · FR-05 |
| TC-G5-1 | ส่ง `[[neu:90]] fail2 ลองซ้ำ` | `OK` · `data-attempts="3"` | BR-G5 · FR-07 |
| TC-G5-2 | ส่ง `poison` 1 ข้อความและปกติ 1 ข้อความในชุดเดียว | `ERROR` attempts 3 · อีกข้อความ `OK` attempts 1 | BR-G5 · FR-07 |
| TC-G6-1 | หยุด Dispatcher · ค้าง 170 แล้วส่ง 29 (199) | รับ | BR-G6 |
| TC-G6-2 | ค้าง 170 แล้วส่ง 30 (200) | รับ | BR-G6 |
| TC-G6-3 | ค้าง 171 แล้วส่ง 30 (201) | 429 · `Retry-After: 60` · `submit-error` | BR-G6 |
| TC-G6-4 | ค้างครบ 200 แล้วส่งด่วน 1 | รับ | BR-G6 |
| TC-G6-5 | หยุด Dispatcher · ค้างปกติ 170 และด่วน 5 แล้วส่งปกติ 30 (เว็บที่นับด่วนใน P จะได้ 205) | รับ (201) | BR-G6 |
| TC-G6-6 | ค้างปกติ 180 แล้วส่ง 29 (209) | 429 · `Retry-After: 120` · `submit-error` บอกนาที | BR-G6 |
| TC-G8-1 | `reviewer1` แก้ `ALERT` ด้วยเหตุผล `sarcasm 1` (9) | `override-error` · สถานะยัง `ALERT` | BR-G8 · FR-09 |
| TC-G8-2 | เหตุผล `sarcasm 12` (10) | สถานะ `OK` · `data-original-status="ALERT"` | BR-G8 · FR-09 |
| TC-G8-3 | เหตุผล `sarcasm 123` (11) | สถานะ `OK` · สถานะเดิมยังอยู่ | BR-G8 · FR-09 |
| TC-G8-4 | เหตุผลมีช่องว่างหัวท้าย เหลือ 9 หลังตัด | `override-error` | BR-G8 |
| TC-G8-5 | เหตุผลไทย `ลูกค้าแซว` (9) แล้ว `ลูกค้าแซวๆ` (10) | ปฏิเสธ แล้วรับ | BR-G8 |
| TC-G9-1 | OK 3 + ALERT 2 | `60.0` · ไม่แดง | BR-G9 · BR-G10 · FR-10 |
| TC-G9-2 | OK 4 + ALERT 3 + INVALID 2 | `57.1` · แดง · ไม่นับ `INVALID` | BR-G9 · BR-G10 |
| TC-G9-3 | `INVALID` 2 อย่างเดียว | `NA` · `data-n-invalid="2"` | BR-G9 |
| TC-G9-4 | OK 1 + ALERT 1 แล้วแก้ `ALERT` เป็น `OK` | `100.0` | BR-G9 |
| TC-G9-5 | OK 1 + ALERT 15 (6.25%) | `6.3` (ปัดครึ่งขึ้น) | BR-G9 |
| TC-G9-6 | `staff1` ส่ง OK 3 + WARN 1 + ALERT 1 + INVALID 1 + ERROR 1 (`poison`) | `total=7` `n-warn=1` `n-error=1` `n-invalid=1` · `60.0` ไม่แดง (สูตรลืม WARN ได้ 75.0 · นับ ERROR ได้ 50.0) | BR-G9 |
| TC-G9-7 | `staff1` ส่ง OK 3 + ALERT 2 · `staff2` ส่ง OK 4 + ALERT 3 + INVALID 2 · `reviewer1` เปิด `/report` และ CSV | U1 `60.0` ไม่แดง · U2 `57.1` แดง · CSV 2 แถวตรง (รวมกันผิดได้ 58.3) | BR-G9 · BR-G10 · FR-10 |
| TC-G10-1 | OK 82 + ALERT 55 | `59.9` · แดง | BR-G10 |
| TC-G10-2 | OK 83 + ALERT 55 | `60.1` · ไม่แดง | BR-G10 |
| TC-G11-1 | OK 5 + ALERT 3 + INVALID 1 แล้วดาวน์โหลด CSV | หัวคอลัมน์ตรง · ตัวเลขตรงกับ `report-row` · `62.5` | BR-G11 |
| TC-G12-1 | `staff1` ส่ง · `staff2` เปิด `/results` | ไม่เห็นรายการของ `U1` | BR-G12 |
| TC-G12-2 | `admin1` เปิด `/submit` และเรียก API ส่งงาน | กลับ `/login` · 401 หรือ 403 | BR-G12 |
| TC-G12-3 | `staff1` เปิด `/telemetry` | กลับ `/login` หรือ 403 | BR-G12 |
| TC-G12-4 | `staff1` ดู `/results` | ไม่มีปุ่ม `override-open` | BR-G12 |
| TC-G12-5 | `admin1` เปิด `/results?override=<id>` | กลับ `/login` หรือ 403 · ไม่มีกล่องแก้ผล | BR-G12 · BR-G8 |
| TC-G12-6 | `staff1` เปิด `/results?override=<id>` | ไม่มีกล่องแก้ผล · สถานะเดิม | BR-G12 · BR-G8 |
| TC-LB-1 | ส่ง 30 ข้อความ | `upstream-row` 2 แถว `data-count` > 0 ทั้งคู่ | FR-05 · FR-11 |
| TC-FO-1 | หยุด `mock-ai-1` รอ 10 วินาที ส่ง 20 ข้อความ | ไม่มี `ERROR` | NFR-06 |
| TC-STAMP-1 | เปิดทุกหน้า | `build-stamp` มีป้ายเครื่อง · `mock` · เวลา UTC | FR-12 |
| TC-BATCH-1 | ส่งชุด 17 ข้อความของหัวข้อ 2.1 ขณะหยุด Dispatcher แล้วเปิด | `data-item` 1…17 ไม่ซ้ำ · ขณะหยุด `QUEUED` และ `data-seq` ว่าง · หลังเปิดสถานะของแถว k ตรงกับบรรทัด k ทุกแถว · `data-unit="U1"` · `data-urgent="false"` | FR-04 · FR-06 |
| TC-RES-1 | ส่ง 30 ข้อความ 11 ชุด | 330 แถวในหน้าเดียว ใหม่อยู่บน | FR-08 |
| TC-RES-2 | `reviewer1` เปิด `/results?sort=priority` | `ALERT` → `WARN` → ที่เหลือ | FR-08 |
| TC-RES-3 | ส่งข้อความที่มีแท็ก HTML | แสดงเป็นตัวอักษร ไม่ถูกรัน | FR-08 |
| TC-PRIV-1 | ส่งข้อความมีชื่อและเบอร์ · `admin1` เปิด `/telemetry` | ไม่พบข้อความลูกค้าในหน้า | FR-11 · NFR-09 |
| TC-KEY-1 | เรียก NGINX โดยไม่มี key และ key ผิด | 401 ทั้งคู่ | NFR-09 |

รวม **71 Test Case** (เพิ่ม TC-G6-5 ใหม่ · TC-G6-6 · TC-G9-6 · TC-G9-7 · TC-BATCH-1 หลังการตรวจไขว้ ดู `PLAN-REVIEW.md`)

## 3. Traceability (FR · BR → Test Case)

| Requirement | Test Case |
|---|---|
| FR-01 | TC-AUTH-1 · TC-AUTH-2 |
| FR-02 | TC-R1-1 · TC-G1-1…4 · TC-G3-1…3 |
| FR-03 | TC-G1-3 · TC-G1-4 · TC-G2-3 · TC-G2-4 · TC-G3-3 · TC-G6-3 |
| FR-04 | TC-G1-1 · TC-G1-2 · TC-BATCH-1 |
| FR-05 | TC-LB-1 · TC-G4-1 |
| FR-06 | TC-BATCH-1 · TC-R1-1…3 · TC-R2-1…2 · TC-R3-1…6 · TC-R4-1…4 · TC-PRI-1 |
| FR-07 | TC-G5-1 · TC-G5-2 |
| FR-08 | TC-RES-1…3 · TC-G12-1 |
| FR-09 | TC-G8-1…5 · TC-G9-4 · TC-G12-5 · TC-G12-6 |
| FR-10 | TC-G9-1…7 · TC-G10-1…2 · TC-G11-1 |
| FR-11 | TC-LB-1 · TC-G12-3 · TC-PRIV-1 |
| FR-12 | TC-STAMP-1 |
| FR-13 | TC-G4-1 · TC-G6-1…5 (dispatcher) · ทุกข้อ (reset) |
| FR-14 | TC-HEALTH-1 |
| FR-15 | TC-MOCK-1 · TC-G5-1 · TC-G5-2 |
| FR-16 | TC-FO-1 (โหมดจำลอง) · วัดจริงในระยะ C (`results/quality/` · `results/serving/`) |
| BR-G1 | TC-G1-1…4 |
| BR-G2 | TC-G2-1…5 |
| BR-G3 | TC-G3-1…3 |
| BR-G4 | TC-G4-1 |
| BR-G5 | TC-G5-1 · TC-G5-2 |
| BR-G6 | TC-G6-1…6 |
| BR-G7 | TC-PRI-1 · TC-R4-4 |
| BR-G8 | TC-G8-1…5 · TC-G12-5 · TC-G12-6 |
| BR-G9 | TC-G9-1…7 |
| BR-G10 | TC-G10-1 (59.9) · TC-G9-1 (60.0) · TC-G10-2 (60.1) · TC-G9-2 |
| BR-G11 | TC-G11-1 |
| BR-G12 | TC-G12-1…6 · TC-AUTH-1 |
| BR-R1 | TC-R1-1…3 |
| BR-R2 | TC-R2-1…2 |
| BR-R3 | TC-R3-1…6 |
| BR-R4 | TC-R4-1…4 |

## 4. Exit Criteria

1. Test Case ที่ผ่าน ≥ **95%** (อย่างน้อย 68 จาก 71) ในรอบเดียวที่ `BUG_MODE=0` ไม่ retry
2. Test Case ขั้นต่ำของโจทย์ 17 ข้อ (หัวข้อ 2.1) ผ่าน **100%**
3. ข้อที่ไม่ผ่านและจัดเป็น "เว็บผิด" ที่เกี่ยวกับ R1–R4 หรือ G1–G8 = **0 ข้อ**
4. ทุก Test Case มี GIF ที่เปิดได้ **100%**

ส่งมอบได้เมื่อผ่านทั้ง 4 ข้อ
