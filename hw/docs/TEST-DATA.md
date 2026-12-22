# Test Data · SiteGate (ข้อ 7 · แทร็ก A)

ภาพทดสอบโหมดจำลองเป็น JPG 640 × 640 สีพื้นที่สคริปต์ `hw/test/fixtures/make_fixtures.mjs` สร้าง · ผลของ mock มาจากชื่อไฟล์ (`p<P>_nh<NH>_nm<NM>_nv<NV>`) จึงเนื้อภาพไม่มีผล

## 1. ค่าขอบของ R1–R4 (ทุกจุดในตารางค่าขอบของโจทย์)

| กติกา | เส้น | ไฟล์ | คาดหวัง | Test Case |
|---|---|---|---|---|
| R1 | NH = 1 | `p5_nh0_nm0_nv0.jpg` | `OK` | TC-R1-1 |
| R1 | NH = 1 | `p5_nh1_nm0_nv0.jpg` | `ALERT` | TC-R1-2 |
| R1 | NH = 1 | `p5_nh2_nm0_nv0.jpg` | `ALERT` | TC-R1-3 |
| R2 | NM = 1 | `p5_nh0_nm0_nv0_b.jpg` | `OK` | TC-R2-1 |
| R2 | NM = 1 / 2 | `p5_nh0_nm1_nv0.jpg` | `WARN` | TC-R2-2 |
| R2 | NM = 1 / 2 | `p5_nh0_nm2_nv0.jpg` | `ALERT` | TC-R2-3 |
| R2 | NM = 2 | `p5_nh0_nm3_nv0.jpg` | `ALERT` | TC-R2-4 |
| R3 | NV ÷ P = 50% | `p4_nh0_nm0_nv1.jpg` (25%) | `WARN` | TC-R3-1 |
| R3 | NV ÷ P = 50% | `p4_nh0_nm0_nv2.jpg` (50%) | `WARN` | TC-R3-2 |
| R3 | NV ÷ P = 50% | `p4_nh0_nm0_nv3.jpg` (75%) | `ALERT` | TC-R3-3 |
| R4 | P = 1 | `p0_nh0_nm0_nv0.jpg` | `INVALID` | TC-R4-1 |
| R4 | P = 1 | `p1_nh0_nm0_nv0.jpg` | `OK` | TC-R4-2 |
| R4 | P = 1 | `p2_nh0_nm0_nv0.jpg` | `OK` | TC-R4-3 |
| R4 | P = 16 | `p15_nh0_nm0_nv0.jpg` | `OK` | TC-R4-4 |
| R4 | P = 16 | `p16_nh0_nm0_nv0.jpg` | `INVALID` | TC-R4-5 |
| R4 | P = 16 | `p17_nh0_nm0_nv0.jpg` | `INVALID` | TC-R4-6 |
| G7 | หลายเงื่อนไข | `p16_nh1_nm0_nv0.jpg` | `INVALID` | TC-PRI-1 |
| G7 | หลายเงื่อนไข | `p5_nh0_nm1_nv3.jpg` | `ALERT` | TC-PRI-2 |
| mock | ชื่อไม่ตรงรูปแบบ | `gate.jpg` | `OK` (ค่าตั้งต้น `p3_nh0_nm0_nv0`) | TC-MOCK-1 |

## 2. ค่าขอบของกติกากลาง

| กติกา | ข้อมูล | คาดหวัง | Test Case |
|---|---|---|---|
| G1 | ชุดปกติ 29 · 30 · 31 ภาพ (`gate_01.jpg` … ) · 0 ภาพ | รับ · รับ · ปฏิเสธ · ปฏิเสธ | TC-G1-1…4 |
| G2 | ภาพ 5,242,879 · 5,242,880 · 5,242,881 ไบต์ (JPG เติมไบต์ท้ายไฟล์) · ไฟล์ `.gif` 1 ไฟล์ในชุด | รับ · รับ · ปฏิเสธทั้งชุด · ปฏิเสธทั้งชุด | TC-G2-1…4 |
| G3 | ชุดด่วน 4 · 5 · 6 ภาพ | รับ · รับ · ปฏิเสธ | TC-G3-1…3 |
| G4 | หยุด Dispatcher → ปกติ 10 → ด่วน 5 + 5 → เปิด | `data-seq` ไม่มีด่วนติดกันเกิน 4 ขณะมีปกติรอ | TC-G4-1 |
| G5 | `p2_nh0_nm0_nv0_fail2.jpg` · `p2_nh0_nm0_nv0_poison.jpg` | `OK` `data-attempts=3` · `ERROR` `data-attempts=3` | TC-G5-1 · TC-G5-2 |
| G6 | หยุด Dispatcher · ค้างปกติ 170 แล้วส่ง 29 · 30 (P+n = 199 · 200) · ค้างปกติ 171 แล้วส่ง 30 (P+n = 201 · ชุด 31 ใช้ไม่ได้เพราะติด G1 ก่อน) · ด่วน 1 | รับ · รับ · 429 `Retry-After: 60` · ด่วนรับ | TC-G6-1…4 |
| G8 | เหตุผล `shadow ab` (9 ตัวอักษร) · `shadow abc` (10) · `shadow abcd` (11) · และ `  shadow ab  ` (มีช่องว่างหัวท้าย นับเป็น 9) | ปฏิเสธ · รับ · รับ | TC-G8-1…3 |
| G9/G10 | วันเดียวกัน U1: OK 9 + ALERT 1 → 90.0 ไม่แดง · OK 8 + ALERT 1 → 88.9 แดง · INVALID อย่างเดียว → `NA` | ตามนี้ | TC-G9-1…3 |
| G11 | ดาวน์โหลด CSV หลัง TC-G9 | หัวคอลัมน์และตัวเลขตรงกับ `report-row` | TC-G11-1 |
| G12 | `staff2` เปิด `/results` · `admin1` ส่งงาน · `staff1` เปิด `/telemetry` | ไม่เห็น U1 · ถูกปฏิเสธ · ถูกพากลับ `/login` หรือ 403 | TC-G12-1…3 |

## 3. Load balance และ Failover

- โหมดจำลอง: ชุด 30 ภาพ `p3_nh0_nm0_nv0_01.jpg` … `_30.jpg` → `upstream-row` 2 แถว `data-count` > 0 (TC-LB-1) · `docker compose stop mock-ai-1` รอ 10 วินาที ส่ง 20 ภาพ → ไม่มี `ERROR` (TC-FO-1)
- โหมด GPU: ภาพจาก `hidden_eval/` (82 ภาพ) ตามลำดับ `ORDER` ใช้ทั้ง C1 (10 ภาพแรก) C2 และ C3

## 4. ข้อมูลของ BUG_MODE

ไฟล์ใน `BUGS-SECRET.md` ใช้ข้อมูลในหัวข้อ 1–2 ข้างบน ไม่ต้องสร้างเพิ่ม
