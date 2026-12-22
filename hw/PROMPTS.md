# PROMPTS · VoiceOfCustomer (ข้อ 2 · แทร็ก B)

พรอมต์ที่ใช้จริงในแต่ละขั้น เรียงตามเวลา · คำตอบของ AI แต่ละขั้นอยู่ใน `hw/results/answers/`

## พรอมต์ตั้งต้นของ session (2026-12-22 · Claude Code)

```text
Build and submit track B of the Teaching CWN final homework: problem 2 VoiceOfCustomer (Thai sentiment,
Qwen/Qwen3-4B-Instruct-2507 + QLoRA, vLLM serving) for exam ID 37, as repository cwn-id37-track-b.
[แนบ: ไฟล์โจทย์ · ค่าคงที่ (nonce · SEED · ป้ายเครื่อง) · ข้อเท็จจริงของเครื่อง · กติกา: ถามก่อนเช่า GPU ก่อนลบเครื่อง และก่อน push ครั้งแรก]
Reuse track A: that repo has a working, tested system for problem 7 with the same common rules G1–G12.
Copy and adapt it. Track B differences: text input (submit-text), answer {label, conf_pct} with conf from logprobs,
R1–R4 of problem 2, G10 red < 60.0, upstreams 8001 / 8002, proxy_buffering off, streaming SSE loadgen, levels 1…512.
```

```text
ทำต่อ
```

## ระยะ A · A1–A4

ไม่มีพรอมต์แยก Claude Code เขียนเอกสารใน `docs/` จากพรอมต์ตั้งต้นข้างบน หลังอ่าน README การบ้านและ `problems/02_voice_of_customer.md` ทั้งไฟล์

## ระยะ B · B1–B3

แผน: `dagplan.py dag` → `plan` → `export` กับ [`plan/blocks.json`](plan/blocks.json) · พรอมต์ของทุกบล็อกสร้างจากช่อง `title` · `detail` · `done` ในไฟล์นั้น · รันจริงด้วย `team.py run graph.json --workers yolo1,yolo2`

## ระยะ M · C (2026-12-22 · เช่า GPU 1 ครั้ง)

ไม่มีพรอมต์แยกต่อขั้น: Claude Code ทำตามไฟล์โจทย์และ README การบ้านบนเครื่องเช่าด้วยสคริปต์ที่ทีม agent เขียนไว้ (`hw/app/ai/`) · ลำดับ: เปิด recorder เป็นงานแรก → `ai/serve/setup.sh` → `ai/train/prepare_data.py` → ซ้อมเทรนชุดเล็ก (`train.py --smoke`) → เทรนจริง (`train.py --max-minutes 45`) → `cluster.sh start c3` + `eval_val.py` + `run_eval.py` (baseline แล้ว trained) → ต่อเว็บโหมด GPU ส่ง 10 รายการ → `run_load_failover.sh` → ปิดงาน · สิ่งที่แก้ระหว่างทางบนเครื่อง: torchvision ไม่ตรงรุ่นใน venv เทรน · jinja2 เก่า · ไม่มี C compiler ที่ triton ต้องใช้ (`build-essential`) · `cluster.sh status` นับ `VLLM::EngineCore` เป็น process แปลกปลอม (ทำให้ `run_load_failover.sh` หยุดก่อน Failover) และ `kill-gpu1` ไม่เจอ EngineCore (แก้ให้หา descendant ของ replica) แล้วรัน `failover.py` และ `summarize.py` ต่อด้วยมือ
