# Bug Hunt (D5) · VoiceOfCustomer

**รอบ:** 2026-12-22 · เว็บโหมดจำลองที่ตั้ง `BUG_MODE=1` (`BUG_MODE=1 docker compose up -d web` ยืนยันด้วย `docker exec ... printenv BUG_MODE` = `1`) · รันชุดทดสอบเดียวกับ D4 ทั้ง 71 ข้อ โดยไม่แก้สคริปต์
**ผลดิบ:** [`evidence/bughunt/run.txt`](evidence/bughunt/run.txt) · [`evidence/bughunt/bughunt-results.json`](evidence/bughunt/bughunt-results.json) · [`evidence/bughunt/bughunt-list.txt`](evidence/bughunt/bughunt-list.txt) · GIF ของข้อที่ไม่ผ่านใน [`evidence/bughunt/`](evidence/bughunt/)

> ความโปร่งใส: `BUGS-SECRET.md` เขียนโดย session เดียวกับที่รันชุดทดสอบนี้ (ไม่ใช่ผู้ตรวจอิสระ) ชุดทดสอบเขียนตาม `TEST-PLAN.md` (ค่าขอบของทุกกติกา) ก่อนรัน และไม่มีข้อใดถูกเพิ่มหรือแก้หลังเปิด `BUG_MODE=1`

## ผล

ไม่ผ่าน **7 ข้อ จาก 71** (`BUG_MODE=0` ผ่าน 71/71) · จับได้ **3 กติกา จาก 3**

| กติกา | Test Case ที่จับได้ | ที่คาด | ที่ได้ | หลักฐาน |
|---|---|---|---|---|
| R1 (เส้น `conf_pct` = 80) | TC-R1-2 `[[neg:80]] ส่งช้า` | `ALERT` | `WARN` | [GIF](evidence/bughunt/TC-R1-2.gif) |
| R3 (เส้น `conf_pct` = 50) | TC-R3-2 `[[pos:50]]` · TC-R3-5 `[[neu:50]]` | `OK` | `WARN` | [GIF](evidence/bughunt/TC-R3-2.gif) · [GIF](evidence/bughunt/TC-R3-5.gif) |
| G6 (เส้น P + n = 200) | TC-G6-2 (ค้าง 170 ส่ง 30) · TC-G6-4 (เตรียมคิวถึง 200 ไม่ได้) · TC-G6-5 (ค้าง 170 + ด่วน 5 ส่ง 30) | 201 รับ | 429 | [GIF](evidence/bughunt/TC-G6-2.gif) · [GIF](evidence/bughunt/TC-G6-4.gif) · [GIF](evidence/bughunt/TC-G6-5.gif) |
| ผลพลอยได้ของ 3 กติกาข้างบน | TC-BATCH-1 (ชุด 17 ข้อความที่มี `[[neg:80]]` `[[pos:50]]` `[[neu:50]]`) | ทุกแถวตรงบรรทัด | 3 แถวผิดสถานะ | [GIF](evidence/bughunt/TC-BATCH-1.gif) |

ค่าขอบอีก 2 จุดของแต่ละกติกายังผ่าน (TC-R1-1 · TC-R1-3 · TC-R3-1 · TC-R3-3 · TC-R3-4 · TC-R3-6 · TC-G6-1 · TC-G6-3 · TC-G6-6) จึงจับได้เพราะมี Test Case ที่ค่าขอบพอดีเท่านั้น

## เทียบกับ BUGS-SECRET.md (เปิดหลังรัน)

| BUG | กติกา | จับได้ |
|---|---|---|
| BUG-01 | R1 `conf_pct` = 80 | ✅ TC-R1-2 |
| BUG-02 | R3 `conf_pct` = 50 | ✅ TC-R3-2 · TC-R3-5 |
| BUG-03 | G6 P + n = 200 | ✅ TC-G6-2 |

จับได้ครบ 3 จาก 3 · ไม่มีข้อที่จับไม่ได้ · หลังรันตั้งกลับเป็น `BUG_MODE=0` (ยืนยัน `web-bug-mode-after.txt` = `0`) แล้ว
