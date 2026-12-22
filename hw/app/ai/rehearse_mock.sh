#!/usr/bin/env bash
# VoiceOfCustomer · B13 · rehearse the hidden-set scripts against mock-ai behind the NGINX of docker compose
# (mock mode) before renting a GPU. Never touches the real hidden_eval: a 40-text fixture set is made here.
#
#   ai/rehearse_mock.sh                 # from the host, in app/ (or anywhere)
#
# Steps (each one must pass, except summarize which is only reported):
#   0. unit tests ai/eval/test_eval.py (no network)
#   1. fixtures: <work>/hw/hidden_eval/<id>.txt (UTF-8, 3-500 characters, "[[label:conf]] text" leads that mock-ai
#      answers from, 2 texts without a lead = neu 90, 1 "poison" text = HTTP 500) + manifest.csv + truth.jsonl
#   2. run_eval.py --model base     -> results/quality/baseline_predictions.jsonl
#      run_eval.py --model trained  -> results/quality/predictions.jsonl
#      run_eval.py again without --overwrite must refuse (the file is written once)
#   3. loadgen.py --config c3, shortened (levels 1,2 · warm-up 1 s · measure 4 s) -> results/serving/loadgen_raw.jsonl
#   4. summarize.py -> results/serving/summary.json
#   5. score.py on both prediction files with the truth and the NGINX access log (request_id 1:1, x_upstream =
#      $upstream_addr, |t_recv - $msec| <= 2 s, answer recomputed from raw, conf not constant) - must exit 0;
#      plus every request_id of loadgen_raw.jsonl found exactly once in nginx_access.log
#
# Where it runs: NGINX of the compose file listens on 8080 inside the compose network only. When
# `docker compose port nginx 8080` publishes it on the host, the steps run on the host; otherwise this script
# runs itself (REHEARSE_INSIDE=1) in a throw-away container of the mock-ai image on the same network, with
# app/ai mounted read-only and the work folder read-write. The access log is copied out of the running nginx
# container (docker exec ... cat /var/log/nginx/nginx_access.log), so it is the log of the NGINX that really
# answered, whatever folder its compose project was started from.
# nginx + mock-ai-0 + mock-ai-1 are started with "docker compose up -d" only when they are not running (and are
# left running afterwards). The mock upstreams are containers, so x_upstream is <container ip>:8001/8002 and
# score.py runs with --any-host here (the real run requires 127.0.0.1).
#
# env: REHEARSE_DIR (default app/.rehearse_mock) · REHEARSE_N (40) · AI_API_KEY (default from app/.env, else hw-ai-key)
set -euo pipefail

# ================================================================ inner part (host or container)
if [ "${REHEARSE_INSIDE:-0}" = "1" ]; then
  AI=${REHEARSE_AI:?}                        # ai/ folder
  WORK=${REHEARSE_DIR:?}
  URL=${REHEARSE_URL:?}                      # http://<nginx>:8080/v1/chat/completions
  N=${REHEARSE_N:-40}
  export HW_HOME="$WORK/hw" HW_RESULTS="$WORK/hw/results" HIDDEN_EVAL="$WORK/hw/hidden_eval"
  export STUDENT_TAG=hw-37b-01an7l NONCE=01an7lyf64w2 PYTHONDONTWRITEBYTECODE=1
  unset API_KEY || true
  : "${AI_API_KEY:?}"
  ACCESS_LOG="$WORK/nginx_access.log"
  PY=python3
  say() { printf '\n=== [rehearse %s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }

  if [ "${REHEARSE_STAGE:-run}" = "score" ]; then
    say "5. score.py (K7 / K9 format + metrics on the fixture truth), access log = copy of the nginx container's"
    $PY "$AI/eval/score.py" --access-log "$ACCESS_LOG" --any-host --truth "$WORK/truth.jsonl" \
        --out "$HW_RESULTS/quality/score_report.json" >/dev/null
    echo "score.py: exit 0 (every format check passed) -> $HW_RESULTS/quality/score_report.json"
    $PY -c '
import json, sys
from collections import Counter
raw, logf = sys.argv[1], sys.argv[2]
rids = [json.loads(l)["request_id"] for l in open(raw, encoding="utf-8") if l.strip()]
log = Counter(l.split("|", 1)[0] for l in open(logf, encoding="utf-8", errors="replace") if "|" in l)
bad = [r for r in rids if r is None or log[r] != 1]
print(f"loadgen_raw.jsonl: {len(rids)} requests, request_id found exactly once in nginx_access.log: {len(rids) - len(bad)}")
sys.exit(1 if bad or not rids else 0)
' "$HW_RESULTS/serving/loadgen_raw.jsonl" "$ACCESS_LOG"
    wc -l "$HW_RESULTS"/quality/*.jsonl "$HW_RESULTS"/serving/loadgen_raw.jsonl
    say "PASS: rehearsal complete (files under $HW_RESULTS)"
    exit 0
  fi

  say "0. unit tests (no network)"
  (cd "$AI/.." && $PY -m unittest ai/eval/test_eval.py 2>&1 | tail -3)

  say "1. fixtures: $N texts -> $HIDDEN_EVAL (never the real hidden set)"
  rm -rf "$HW_HOME" "$WORK/truth.jsonl" "$ACCESS_LOG"
  mkdir -p "$HIDDEN_EVAL" "$HW_RESULTS/quality" "$HW_RESULTS/serving"
  $PY - "$HIDDEN_EVAL" "$N" "$WORK/truth.jsonl" <<'PYEOF'
import hashlib, json, sys
from pathlib import Path
d, n, truth_path = Path(sys.argv[1]), int(sys.argv[2]), Path(sys.argv[3])
body = {"pos": ["ของดีมาก ส่งไว ประทับใจ", "พนักงานบริการดีมากครับ", "ชอบมาก จะกลับมาซื้ออีก"],
        "neu": ["สินค้าถึงแล้ววันนี้", "สั่งไปสองชิ้นตามที่แจ้ง", "เปลี่ยนที่อยู่จัดส่งเรียบร้อย"],
        "neg": ["ส่งของช้ามาก รอเป็นอาทิตย์", "กล่องบุบ สินค้าเสียหาย", "โทรไปไม่มีใครรับสายเลย"],
        "q": ["มีสีดำไหมคะ", "ส่งต่างจังหวัดกี่วัน", "เปลี่ยนไซซ์ได้ไหมครับ"]}
labels = ["neg", "pos", "neu", "q"]
rows, truth = ["id,sha256"], []
for i in range(n):
    lab = labels[i % 4]
    conf = (i * 37 + 11) % 101                    # 0-100, spread: conf / logprobs must not be constant
    text = f"[[{lab}:{conf}]] {body[lab][i % 3]} #{i}"
    t = lab
    if i == 5:
        text, t = "สินค้าถึงแล้ว", "neu"            # no lead: mock answers neu 90
    elif i == 9:
        text, t = "ดีๆ", "pos"                     # 3 characters, no lead -> neu 90 (wrong on purpose)
    elif i == 13:
        text, t = "poison: ระบบควรตอบ error ข้อนี้", "neg"   # mock-ai HTTP 500 -> error line, answer null
    elif i == 17:
        text = f"[[{lab}:{conf}]] " + ("ส่งของช้ามาก " * 60)[:480]  # long text (cut at 500 by build_request)
    elif i % 7 == 3:
        t = labels[(i + 1) % 4]                    # truth differs from what the mock answers
    fid = hashlib.sha256(f"rehearse:{i}".encode()).hexdigest()[:12]
    data = (text + "\n").encode("utf-8")
    (d / f"{fid}.txt").write_bytes(data)
    rows.append(f"{fid},{hashlib.sha256(data).hexdigest()}")
    truth.append({"id": fid, "truth": {"label": t}})
(d / "manifest.csv").write_text("\n".join(rows) + "\n", encoding="utf-8")
truth_path.write_text("".join(json.dumps(x, ensure_ascii=False) + "\n" for x in truth), encoding="utf-8")
print(f"fixtures: {n} texts, manifest.csv, truth.jsonl")
PYEOF
  cp "$HIDDEN_EVAL/manifest.csv" "$HW_RESULTS/quality/manifest.csv"

  say "2. run_eval.py base + trained via $URL"
  echo eval > "$HW_HOME/PHASE"
  $PY "$AI/eval/run_eval.py" --model base --url "$URL"
  $PY "$AI/eval/run_eval.py" --model trained --url "$URL"
  if $PY "$AI/eval/run_eval.py" --model trained --url "$URL" --no-preflight >/dev/null 2>"$WORK/refuse.txt"; then
    echo "FAIL: run_eval.py rewrote an existing predictions.jsonl"; exit 1
  fi
  echo "ok: a second run is refused -> $(tail -1 "$WORK/refuse.txt")"

  say "3. loadgen.py c3 (shortened: levels 1,2 · warm-up 1 s · measure 4 s)"
  echo load > "$HW_HOME/PHASE"
  $PY "$AI/loadgen/loadgen.py" --config c3 --url "$URL" --levels 1,2 --warmup 1 --measure 4 --procs 1

  say "4. summarize.py"
  if $PY "$AI/loadgen/summarize.py"; then
    head -c 700 "$HW_RESULTS/serving/summary.json"; echo
  else
    echo "WARNING: summarize.py failed (not one of B13's files)"
  fi
  exit 0
fi

# ================================================================ host side
APP=$(cd "$(dirname "$0")/.." && pwd)
WORK=${REHEARSE_DIR:-$APP/.rehearse_mock}
mkdir -p "$WORK"
WORK=$(cd "$WORK" && pwd)
if [ -z "${AI_API_KEY:-}" ]; then
  AI_API_KEY=$( (grep -E '^AI_API_KEY=' "$APP/.env" 2>/dev/null || true) | tail -1 | cut -d= -f2- | tr -d '"'"'"'\r')
  AI_API_KEY=${AI_API_KEY:-hw-ai-key}
fi
export AI_API_KEY
DC=(docker compose -f "$APP/docker-compose.yml" --project-directory "$APP")

running() { [ -n "$("${DC[@]}" ps --status running -q "$1" 2>/dev/null)" ]; }
if ! running nginx || ! running mock-ai-0 || ! running mock-ai-1; then
  echo "[rehearse] starting nginx + mock-ai-0 + mock-ai-1 (docker compose up -d)"
  "${DC[@]}" up -d --build nginx mock-ai-0 mock-ai-1
fi
NGINX_CID=$("${DC[@]}" ps -q nginx)
MOCK_CID=$("${DC[@]}" ps -q mock-ai-0)
NET=$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{"\n"}}{{end}}' "$NGINX_CID" | head -1)
IMG=$(docker inspect -f '{{.Config.Image}}' "$MOCK_CID")

for i in $(seq 1 30); do                       # NGINX and the mock upstreams answer
  if docker exec "$NGINX_CID" wget -q -O /dev/null http://127.0.0.1:8080/lb/health 2>/dev/null \
     && docker exec "$MOCK_CID" python3 -c "import urllib.request as u; u.urlopen('http://127.0.0.1:8001/health', timeout=2)" 2>/dev/null; then
    break
  fi
  [ "$i" = 30 ] && { echo "ERROR: nginx / mock-ai not ready"; exit 1; }
  sleep 1
done

HOSTPORT=$("${DC[@]}" port nginx 8080 2>/dev/null || true)
if [ -n "$HOSTPORT" ] && command -v python3 >/dev/null && \
   python3 -c "import urllib.request as u; u.urlopen('http://$HOSTPORT/lb/health', timeout=2)" 2>/dev/null; then
  echo "[rehearse] NGINX published on the host at $HOSTPORT: running on the host"
  inner() {
    REHEARSE_INSIDE=1 REHEARSE_STAGE="$1" REHEARSE_AI="$APP/ai" REHEARSE_DIR="$WORK" \
      REHEARSE_URL="http://$HOSTPORT/v1/chat/completions" bash "$0"
  }
else
  echo "[rehearse] NGINX :8080 is not reachable from the host: running in a container of $IMG on network $NET"
  inner() {
    docker run --rm --network "$NET" \
      -e REHEARSE_INSIDE=1 -e REHEARSE_STAGE="$1" -e REHEARSE_AI=/app/ai -e REHEARSE_DIR=/work \
      -e REHEARSE_N="${REHEARSE_N:-40}" -e REHEARSE_URL=http://nginx:8080/v1/chat/completions -e AI_API_KEY -e TZ=UTC \
      -v "$APP/ai:/app/ai:ro" -v "$WORK:/work" --entrypoint bash "$IMG" /app/ai/rehearse_mock.sh
  }
fi

inner run
sleep 1                                        # NGINX writes the access log line when each request ends
docker exec "$NGINX_CID" cat /var/log/nginx/nginx_access.log > "$WORK/nginx_access.log"
echo "[rehearse] copied nginx_access.log of container $(docker inspect -f '{{.Name}}' "$NGINX_CID") ($(wc -l < "$WORK/nginx_access.log") lines)"
inner score
