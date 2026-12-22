#!/bin/sh
# Rehearse the eval / loadgen / summarize scripts against the mock NGINX before renting a GPU.
# Run inside a container on the compose network (e.g. mock-ai-0):  sh /tmp/ai/rehearse_mock.sh
set -e
export HW_HOME=/tmp/hwr NONCE=qc99yzf6zhdq STUDENT_TAG=hw-37a-qc99yz AI_API_KEY=hw-ai-key
rm -rf "$HW_HOME" && mkdir -p "$HW_HOME/hidden_eval" "$HW_HOME/results/quality" "$HW_HOME/results/serving" /tmp/keys
echo "AI_API_KEY=hw-ai-key" > /tmp/keys/ai_key.env
cd "$HW_HOME/hidden_eval"
python3 - <<'EOF'
import hashlib, os
names = ["p5_nh1_nm0_nv0", "p3_nh0_nm0_nv0", "p4_nh0_nm0_nv3", "p0_nh0_nm0_nv0", "p5_nh0_nm1_nv0"] * 4
rows = ["id,sha256"]
for i, n in enumerate(names):
    fid = f"{n}_r{i:02d}"
    data = b"\xff\xd8\xff\xe0" + bytes(2048) + i.to_bytes(2, "big")
    open(fid + ".jpg", "wb").write(data)
    rows.append(f"{fid},{hashlib.sha256(data).hexdigest()}")
open("manifest.csv", "w").write("\n".join(rows) + "\n")
print("fixtures", len(names))
EOF
U=http://nginx:8080/v1/detect
python3 /tmp/ai/eval/run_eval.py --model baseline --url $U --key-file /tmp/keys/ai_key.env --no-preflight --overwrite
python3 /tmp/ai/eval/run_eval.py --model trained  --url $U --key-file /tmp/keys/ai_key.env --no-preflight --overwrite
python3 /tmp/ai/loadgen/loadgen.py --config c3 --url $U --key-file /tmp/keys/ai_key.env --no-preflight --levels 1,2
python3 /tmp/ai/loadgen/summarize.py
wc -l "$HW_HOME"/results/quality/*.jsonl "$HW_HOME"/results/serving/loadgen_raw.jsonl
head -c 600 "$HW_HOME/results/quality/predictions.jsonl"; echo
cat "$HW_HOME/results/serving/summary.json" | head -c 900; echo
