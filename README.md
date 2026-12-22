แบบทดสอบจบการศึกษา Teaching CWN

ชื่อ-นามสกุล: อภิรักษ์ พุฒเนียม
รหัสพนักงาน: 33824
เลขผู้สอบ: 37
repository นี้: แทร็ก B ข้อ 2 VoiceOfCustomer

แทร็ก A: ข้อ 7 SiteGate
github.com/AUM-SO/cwn-id37-track-a

แทร็ก B: ข้อ 2 VoiceOfCustomer
github.com/AUM-SO/cwn-id37-track-b

---

# VoiceOfCustomer (ข้อ 2 · แทร็ก B)

แยกข้อความลูกค้าภาษาไทยเป็น บวก · กลาง · ลบ · คำถาม ด้วย `Qwen/Qwen3-4B-Instruct-2507` + QLoRA เปิดบริการด้วย vLLM 1 replica ต่อ GPU (2 GPU) หลัง NGINX `least_conn`

## เปิดโหมดจำลอง (ไม่ใช้ GPU)

```bash
cd hw/app
cp .env.example .env
docker compose up -d --build
```

เว็บที่ `http://127.0.0.1:3430` · `GET /api/health` ตอบ `{"status":"ok"}` · บัญชีทดสอบ `staff1` `staff2` `reviewer1` `admin1` รหัส `Hw-test-pass`

ตัวอย่างข้อความในโหมดจำลอง: `[[neg:80]] ส่งช้า` → `ALERT` · `[[pos:49]] ใช้ได้` → `WARN`

## เอกสาร

| ส่วน | ไฟล์ |
|---|---|
| ความต้องการและการออกแบบ | [`hw/docs/`](hw/docs/) |
| แผนงาน · ทีม AI | [`hw/plan/`](hw/plan/) · [`hw/agent-team/`](hw/agent-team/) |
| ทดสอบ | [`hw/test/`](hw/test/) · GIF ใน [`hw/evidence/gif/`](hw/evidence/gif/) |
| ผลเทรน · คุณภาพ · Serving | [`hw/results/`](hw/results/) |
| รายงานส่งมอบ | [`hw/DELIVERY.md`](hw/DELIVERY.md) |
