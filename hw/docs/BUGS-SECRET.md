# Secret Bugs (`BUG_MODE=1`) · SiteGate

> เอกสารลับของระยะ D5 · ห้ามเปิดก่อนรันชุดทดสอบกับ `BUG_MODE=1` · ห้ามใส่คำใบ้ในหน้าเว็บ ล็อก หรือข้อความของ API

3 กติกาจากกลุ่ม R1–R4 และ G3–G6 ผิดที่ค่าขอบ · ค่าทั้งหมดอยู่ใน `web/lib/rules.ts` ไฟล์เดียว และอ่าน `BUG_MODE` ที่นั่นเท่านั้น · `BUG_MODE=0` ถูกทั้งหมด

| # | กติกา | ค่าคงที่ | ปกติ | `BUG_MODE=1` | จุดที่ผิด | ไฟล์ที่ให้ผลผิด | TC ที่ควรจับได้ |
|---|---|---|---|---|---|---|---|
| BUG-01 | R2 (เส้น NM = 2) | `MASK_ALERT_MIN` | NM ≥ 2 → `ALERT` | NM ≥ 3 → `ALERT` | NM = 2 ได้ `WARN` แทน `ALERT` | `p5_nh0_nm2_nv0.jpg` | TC-R2-3 |
| BUG-02 | R3 (เส้น 50%) | เปรียบเทียบ `NV*100 <= 50*P` | 50% พอดี → `WARN` | ใช้ `<` แทน `<=` | `p4_nh0_nm0_nv2.jpg` ได้ `ALERT` แทน `WARN` | `p4_nh0_nm0_nv2.jpg` | TC-R3-2 |
| BUG-03 | G6 (เส้น 200) | `QUEUE_CAP` | P + n ≤ 200 รับ | P + n ≤ 199 รับ | P + n = 200 ได้ 429 แทนรับ | ชุดที่ทำให้ P + n = 200 | TC-G6-2 |

```ts
const MODE: 0 | 1 = process.env.BUG_MODE?.trim() === '1' ? 1 : 0;
export const MASK_ALERT_MIN = 2 + MODE;              // BUG-01
export const QUEUE_CAP = 200 - MODE;                 // BUG-03
export const vestIsWarn = (nv: number, p: number) =>
  MODE ? nv * 100 < 50 * p : nv * 100 <= 50 * p;    // BUG-02
```

ค่าขอบอีก 2 จุดของแต่ละกติกายังถูก (เช่น NM = 1 → `WARN` · NM = 3 → `ALERT`) จึงจับได้เฉพาะ Test Case ที่ค่าขอบพอดี · V17 ต้องการผิด ≥ 3 กติกา ได้ R2 · R3 · G6
