# Test Report · VoiceOfCustomer (ข้อ 2 · แทร็ก B)

**รอบที่รายงาน:** 2026-12-22 · เว็บโหมดจำลองบนเครื่องเรา (`cd hw/app && cp .env.example .env && docker compose up -d --build`) · Playwright 1.64 (Chromium) รันใน container `multi-account` ไปที่ `http://127.0.0.1:3430` · 1 worker · `POST /api/test/reset` ก่อนทุกข้อ · รันทั้งชุดรอบเดียว ไม่ retry
**ชุดทดสอบ:** [`test/e2e/voc.spec.js`](e2e/voc.spec.js) · ผลดิบ: [`evidence/results.json`](evidence/results.json) · [`evidence/run.txt`](evidence/run.txt) · GIF ทุกข้อใน [`evidence/gif/`](../evidence/gif/) (10 fps · กว้าง ≤ 960 px · ≤ 20 วินาที · ≤ 3 MB ต่อไฟล์ · รวม 47 MB)

## สรุป

| รายการ | ผล |
|---|---|
| Test Case ทั้งหมด | 71 |
| ผ่าน | **71** |
| ไม่ผ่าน | 0 |
| Test Case ขั้นต่ำของโจทย์ 17 ข้อ (หัวข้อ 9) | ผ่าน 17/17 |
| GIF ที่เปิดได้ | 71/71 |
| ใช้เวลาทั้งชุด | 2.5 นาที |

ข้อที่ไม่ผ่านจัดเป็น เว็บผิด / แผนผิด / สคริปต์ผิด: **ไม่มี** (ผ่านทุกข้อ)

## ระหว่างทาง (ก่อนรอบที่รายงาน)

ผลรอบที่รายงานคือรอบที่ผ่าน 71/71 ทั้งหมด ก่อนหน้านั้นมีรอบซ้อมที่ล้ม 2 รอบ ไม่ใช่ผลของเว็บ:

- รอบซ้อมแรก ล้มทุกข้อที่ส่งผ่านหน้าเว็บ (`submit-text` ไม่พบ): ภาพ Docker ที่ build ไว้มาจากสำเนาโค้ดก่อนบล็อก B08 · **สาเหตุ: สคริปต์/สภาพแวดล้อมผิด** (build จากไฟล์เก่า) แก้โดย build ใหม่จากโค้ดล่าสุด
- รอบซ้อมที่สอง (ภาพใหม่) พบว่าหน้า `/submit` ที่ B08 ไม่ได้แก้ยังเป็นของเดิม · **สาเหตุ: เว็บผิด** B12 แก้ในรอบรวมระบบ (ดู `plan/REPORT.md`)

## ผลรายข้อ

| รหัส | ทดสอบ | ผล | เวลา | หลักฐาน |
|---|---|---|---|---|
| TC-R1-1 | [[neg:79]] ส่งช้า → WARN | ผ่าน | 1.8 s | [GIF](../evidence/gif/TC-R1-1.gif) |
| TC-R1-2 | [[neg:80]] ส่งช้า → ALERT | ผ่าน | 1.5 s | [GIF](../evidence/gif/TC-R1-2.gif) |
| TC-R1-3 | [[neg:81]] ส่งช้า → ALERT | ผ่าน | 1.4 s | [GIF](../evidence/gif/TC-R1-3.gif) |
| TC-R2-1 | [[q:10]] มีสีดำไหม → WARN | ผ่าน | 1.5 s | [GIF](../evidence/gif/TC-R2-1.gif) |
| TC-R2-2 | [[q:99]] มีสีดำไหม → WARN | ผ่าน | 1.5 s | [GIF](../evidence/gif/TC-R2-2.gif) |
| TC-R3-1 | [[pos:49]] ใช้ได้ → WARN | ผ่าน | 1.5 s | [GIF](../evidence/gif/TC-R3-1.gif) |
| TC-R3-2 | [[pos:50]] ใช้ได้ → OK | ผ่าน | 1.4 s | [GIF](../evidence/gif/TC-R3-2.gif) |
| TC-R3-3 | [[pos:51]] ใช้ได้ → OK | ผ่าน | 1.4 s | [GIF](../evidence/gif/TC-R3-3.gif) |
| TC-R3-4 | [[neu:49]] ใช้ได้ → WARN | ผ่าน | 1.5 s | [GIF](../evidence/gif/TC-R3-4.gif) |
| TC-R3-5 | [[neu:50]] ใช้ได้ → OK | ผ่าน | 1.5 s | [GIF](../evidence/gif/TC-R3-5.gif) |
| TC-R3-6 | [[neu:51]] ใช้ได้ → OK | ผ่าน | 1.4 s | [GIF](../evidence/gif/TC-R3-6.gif) |
| TC-R4-1 | ดี → INVALID | ผ่าน | 1.5 s | [GIF](../evidence/gif/TC-R4-1.gif) |
| TC-R4-2 | ดีๆ → OK | ผ่าน | 1.5 s | [GIF](../evidence/gif/TC-R4-2.gif) |
| TC-R4-3 | ดีนะ → OK | ผ่าน | 1.4 s | [GIF](../evidence/gif/TC-R4-3.gif) |
| TC-R4-4 | [[xx:90]] ส่งช้า → INVALID | ผ่าน | 1.5 s | [GIF](../evidence/gif/TC-R4-4.gif) |
| TC-PRI-1 | [[neg:95]] แย → INVALID | ผ่าน | 1.5 s | [GIF](../evidence/gif/TC-PRI-1.gif) |
| TC-MOCK-1 | สินค้าถึงแล้ว → OK | ผ่าน | 1.6 s | [GIF](../evidence/gif/TC-MOCK-1.gif) |
| TC-AUTH-1 | ล็อกอินครบ 4 บัญชี | ผ่าน | 1.2 s | [GIF](../evidence/gif/TC-AUTH-1.gif) |
| TC-AUTH-2 | รหัสผิดเข้าไม่ได้ | ผ่าน | 0.5 s | [GIF](../evidence/gif/TC-AUTH-2.gif) |
| TC-HEALTH-1 | /api/health | ผ่าน | 0.3 s | [GIF](../evidence/gif/TC-HEALTH-1.gif) |
| TC-G1-1 | ชุดปกติ 29 ข้อความ | ผ่าน | 2.4 s | [GIF](../evidence/gif/TC-G1-1.gif) |
| TC-G1-2 | ชุดปกติ 30 ข้อความ | ผ่าน | 2.3 s | [GIF](../evidence/gif/TC-G1-2.gif) |
| TC-G1-3 | ชุดปกติ 31 ข้อความ | ผ่าน | 0.6 s | [GIF](../evidence/gif/TC-G1-3.gif) |
| TC-G1-4 | กล่องข้อความว่าง → ปฏิเสธ | ผ่าน | 0.7 s | [GIF](../evidence/gif/TC-G1-4.gif) |
| TC-G2-1 | 499 ตัวอักษร → รับ | ผ่าน | 1.6 s | [GIF](../evidence/gif/TC-G2-1.gif) |
| TC-G2-2 | 500 ตัวอักษร → รับ | ผ่าน | 1.5 s | [GIF](../evidence/gif/TC-G2-2.gif) |
| TC-G2-3 | 501 ตัวอักษรในชุด → ปฏิเสธทั้งชุด | ผ่าน | 0.6 s | [GIF](../evidence/gif/TC-G2-3.gif) |
| TC-G2-4 | บรรทัดว่างแทรก → ปฏิเสธทั้งชุด | ผ่าน | 0.7 s | [GIF](../evidence/gif/TC-G2-4.gif) |
| TC-G2-5 | ส่วนนำไม่นับในเพดาน 500 → รับ | ผ่าน | 1.6 s | [GIF](../evidence/gif/TC-G2-5.gif) |
| TC-G3-1 | ชุดด่วน 4 ข้อความ | ผ่าน | 1.5 s | [GIF](../evidence/gif/TC-G3-1.gif) |
| TC-G3-2 | ชุดด่วน 5 ข้อความ | ผ่าน | 1.9 s | [GIF](../evidence/gif/TC-G3-2.gif) |
| TC-G3-3 | ชุดด่วน 6 ข้อความ | ผ่าน | 0.9 s | [GIF](../evidence/gif/TC-G3-3.gif) |
| TC-G4-1 | ลำดับด่วน 4 : 1 ด้วย data-seq | ผ่าน | 2.7 s | [GIF](../evidence/gif/TC-G4-1.gif) |
| TC-G5-1 | fail2 → OK หลังลอง 3 ครั้ง | ผ่าน | 1.5 s | [GIF](../evidence/gif/TC-G5-1.gif) |
| TC-G5-2 | poison → ERROR · รายการอื่นในชุดได้ผล | ผ่าน | 1.5 s | [GIF](../evidence/gif/TC-G5-2.gif) |
| TC-G6-1 | ค้าง 170 แล้วส่ง 29 (P+n = 199) | ผ่าน | 0.8 s | [GIF](../evidence/gif/TC-G6-1.gif) |
| TC-G6-2 | ค้าง 170 แล้วส่ง 30 (P+n = 200) | ผ่าน | 0.9 s | [GIF](../evidence/gif/TC-G6-2.gif) |
| TC-G6-3 | ค้าง 171 แล้วส่ง 30 (P+n = 201) | ผ่าน | 0.7 s | [GIF](../evidence/gif/TC-G6-3.gif) |
| TC-G6-4 | คิวปกติเต็ม 200 ชุดด่วนยังรับ | ผ่าน | 0.9 s | [GIF](../evidence/gif/TC-G6-4.gif) |
| TC-G6-5 | ค้างปกติ 170 + ด่วน 5 แล้วส่งปกติ 30 → รับ (ด่วนไม่ถูกนับใน P) | ผ่าน | 0.9 s | [GIF](../evidence/gif/TC-G6-5.gif) |
| TC-G6-6 | ค้างปกติ 180 แล้วส่ง 29 (209) → 429 · Retry-After 120 | ผ่าน | 0.7 s | [GIF](../evidence/gif/TC-G6-6.gif) |
| TC-G8-1 | เหตุผล 9 ตัวอักษร → ปฏิเสธ | ผ่าน | 2.4 s | [GIF](../evidence/gif/TC-G8-1.gif) |
| TC-G8-2 | เหตุผล 10 ตัวอักษร → รับ | ผ่าน | 2.2 s | [GIF](../evidence/gif/TC-G8-2.gif) |
| TC-G8-3 | เหตุผล 11 ตัวอักษร → รับ | ผ่าน | 2.2 s | [GIF](../evidence/gif/TC-G8-3.gif) |
| TC-G8-4 | เหตุผลมีช่องว่างหัวท้าย (9 ตัวหลังตัด) → ปฏิเสธ | ผ่าน | 2.2 s | [GIF](../evidence/gif/TC-G8-4.gif) |
| TC-G8-5 | เหตุผลภาษาไทย 9 และ 10 ตัว (สระและวรรณยุกต์นับ 1) | ผ่าน | 3.2 s | [GIF](../evidence/gif/TC-G8-5.gif) |
| TC-G9-1 | OK 3 + ALERT 2 → 60.0 ไม่แดง | ผ่าน | 1.6 s | [GIF](../evidence/gif/TC-G9-1.gif) |
| TC-G9-2 | OK 4 + ALERT 3 → 57.1 แดง · ไม่นับ INVALID | ผ่าน | 1.8 s | [GIF](../evidence/gif/TC-G9-2.gif) |
| TC-G9-3 | INVALID อย่างเดียว → NA | ผ่าน | 1.8 s | [GIF](../evidence/gif/TC-G9-3.gif) |
| TC-G9-4 | แก้ ALERT เป็น OK แล้วอัตราเปลี่ยน | ผ่าน | 2.5 s | [GIF](../evidence/gif/TC-G9-4.gif) |
| TC-G9-5 | OK 1 + ALERT 15 = 6.25 → ปัดครึ่งขึ้นเป็น 6.3 | ผ่าน | 1.8 s | [GIF](../evidence/gif/TC-G9-5.gif) |
| TC-G9-6 | ทุกสถานะ: OK 3 + WARN 1 + ALERT 1 + INVALID 1 + ERROR 1 → 60.0 ไม่นับ INVALID และ ERROR | ผ่าน | 1.7 s | [GIF](../evidence/gif/TC-G9-6.gif) |
| TC-G9-7 | รายงานแยกหน่วยงาน: U1 60.0 ไม่แดง · U2 57.1 แดง · CSV 2 แถวตรงกัน | ผ่าน | 1.9 s | [GIF](../evidence/gif/TC-G9-7.gif) |
| TC-G11-1 | CSV ตรงกับ report-row | ผ่าน | 1.8 s | [GIF](../evidence/gif/TC-G11-1.gif) |
| TC-G12-1 | staff2 ไม่เห็นรายการของ U1 | ผ่าน | 0.8 s | [GIF](../evidence/gif/TC-G12-1.gif) |
| TC-G12-2 | admin1 ส่งงานไม่ได้ | ผ่าน | 0.5 s | [GIF](../evidence/gif/TC-G12-2.gif) |
| TC-G12-3 | staff1 เปิด /telemetry ไม่ได้ | ผ่าน | 0.5 s | [GIF](../evidence/gif/TC-G12-3.gif) |
| TC-G12-4 | staff1 ไม่เห็นปุ่มแก้ผล | ผ่าน | 1.5 s | [GIF](../evidence/gif/TC-G12-4.gif) |
| TC-G10-1 | OK 82 + ALERT 55 → 59.9 แดง | ผ่าน | 5.9 s | [GIF](../evidence/gif/TC-G10-1.gif) |
| TC-G10-2 | OK 83 + ALERT 55 → 60.1 ไม่แดง | ผ่าน | 5.5 s | [GIF](../evidence/gif/TC-G10-2.gif) |
| TC-G12-5 | admin1 แก้ผลไม่ได้ | ผ่าน | 1.6 s | [GIF](../evidence/gif/TC-G12-5.gif) |
| TC-G12-6 | staff1 เปิดกล่องแก้ผลตรงไม่ได้ · สถานะไม่เปลี่ยน | ผ่าน | 1.5 s | [GIF](../evidence/gif/TC-G12-6.gif) |
| TC-LB-1 | ชุด 30 ข้อความกระจาย 2 upstream | ผ่าน | 2.5 s | [GIF](../evidence/gif/TC-LB-1.gif) |
| TC-FO-1 | หยุด mock-ai-1 แล้ว 20 ข้อความไม่เป็น ERROR | ผ่าน | 15.1 s | [GIF](../evidence/gif/TC-FO-1.gif) |
| TC-STAMP-1 | build-stamp ทุกหน้า | ผ่าน | 1.3 s | [GIF](../evidence/gif/TC-STAMP-1.gif) |
| TC-BATCH-1 | ชุด 17 ข้อความ: data-item 1…17 ตรงกับบรรทัด · ก่อนถูกหยิบเป็น QUEUED และ data-seq ว่าง | ผ่าน | 1.8 s | [GIF](../evidence/gif/TC-BATCH-1.gif) |
| TC-RES-1 | /results แสดง 330 แถวในหน้าเดียว ใหม่อยู่บน | ผ่าน | 21.8 s | [GIF](../evidence/gif/TC-RES-1.gif) |
| TC-RES-2 | ?sort=priority ดันข้อความบ่นขึ้นก่อน | ผ่าน | 1.7 s | [GIF](../evidence/gif/TC-RES-2.gif) |
| TC-RES-3 | ข้อความที่มีแท็ก HTML แสดงเป็นตัวอักษร ไม่ถูกรัน | ผ่าน | 1.6 s | [GIF](../evidence/gif/TC-RES-3.gif) |
| TC-PRIV-1 | /telemetry ไม่แสดงข้อความลูกค้า | ผ่าน | 1.6 s | [GIF](../evidence/gif/TC-PRIV-1.gif) |
| TC-KEY-1 | เรียกโมเดลโดยไม่มี key หรือ key ผิด → 401 | ผ่าน | 0.4 s | [GIF](../evidence/gif/TC-KEY-1.gif) |

## การรัน `BUG_MODE=1`

ดู [`BUG-HUNT.md`](BUG-HUNT.md)
