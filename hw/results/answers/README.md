# คำตอบของ AI แต่ละขั้น

ขั้นของระยะ A–D ทำใน session Claude Code เดียวกัน ไม่ได้ส่งผ่านคำถามแยกขั้น พรอมต์อยู่ใน [`../../PROMPTS.md`](../../PROMPTS.md) · ผลของแต่ละขั้นอยู่ในไฟล์ที่ขั้นนั้นสร้าง:

| ขั้น | ไฟล์ |
|---|---|
| A1–A4 | `hw/docs/*.md` |
| B1–B3 | `hw/plan/` · `hw/agent-team/` (คำตอบของแต่ละบล็อกอยู่ใน `agent-team/runs/*/state.json` ช่อง `value`) |
| D3 | `hw/test/PLAN-REVIEW-raw.md` (คำตอบดิบของผู้ตรวจ) |
