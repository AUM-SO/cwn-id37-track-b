#!/usr/bin/env bash
# SiteGate · GPU serving on the rented machine (1 node × 2 GPU) · run ON the rented machine as root.
#
#   cluster.sh start c1|c2|c3 [--model best|baseline|PATH] [--per-gpu N] [--max-batch N] [--max-wait-ms MS]
#       c1 = 1 process on GPU 0 (port 8101), MAX_BATCH=1                         -> nginx/nginx_c1.conf
#       c2 = 1 process on GPU 0 (port 8101), micro-batching MAX_BATCH=32, 5 ms   -> nginx/nginx_c2.conf
#       c3 = --per-gpu N (default 4) processes on EACH GPU, micro-batching       -> nginx/nginx.gpu.conf
#            GPU 0: 8101..810N (CUDA_VISIBLE_DEVICES=0) · GPU 1: 8201..820N (CUDA_VISIBLE_DEVICES=1)
#            NGINX least_conn + failover (proxy_next_upstream error timeout non_idempotent, max_fails=1 fail_timeout=10s)
#       --model: best (default) = $WEIGHTS/best.pt · baseline = $WEIGHTS/baseline.pt · or a path to a .pt file
#   cluster.sh stop          NGINX first (graceful), then every server
#   cluster.sh status        layout · /health of every server · NGINX · GPU memory
#   cluster.sh kill-gpu1     failover test: SIGKILL every server of GPU 1 (82xx) at the same moment. NGINX is not told,
#                            GPU 0 and NGINX keep running. Prints KILLED_UTC (ms) for failover_timeline.json.
#                            (kill-gpu 0|1 is the general form.) "start c3" brings the system back.
#
# start = stop the old system -> render the NGINX config (paths/tag) to $SERVING_DIR -> nginx -t -> start the servers
#         (127.0.0.1 only) -> wait until EVERY server's /health = 200 (port opens after warm-up) -> start NGINX :8080
#         -> check through NGINX that every server answers (X-Upstream) -> READY.
#
# Logs (one continuous file for eval · load c1/c2/c3 · failover, never rotated; NGINX appends on every start):
#   $SERVING_DIR/nginx_access.log (log_format hw) · $SERVING_DIR/nginx_error.log (warn)
#   The config NGINX really runs is written to $SERVING_DIR/nginx.conf (c3) · nginx_c1.conf · nginx_c2.conf.
# API key: never in the repo and never printed. $SECRETS_DIR/ai_key.env (API_KEY=..., for the servers) and
#   $SECRETS_DIR/nginx_ai_key.conf (map for NGINX, included by the config), both mode 600.
#   Value: $AI_API_KEY if set (must equal AI_API_KEY of the web's .env), else the saved one, else a new random one
#   (read it with: sudo cat $SECRETS_DIR/ai_key.env and put it in the web's .env).
#
# Environment (defaults): HW_ROOT=/root/hw · SERVING_DIR=$HW_ROOT/results/serving · SECRETS_DIR=/root/.hw-secrets
#   WEIGHTS=$HW_ROOT/results/train/weights · TRAIN_CONFIG=$HW_ROOT/results/train/train-config.json (conf_threshold)
#   RUN_DIR=/tmp/sitegate-serve (pids, server logs, state) · PYTHON=python3 · NGINX_BIN=nginx · IMGSZ=640
#   STUDENT_TAG (replaces hw-37a-qc99yz in the log_format of the rendered config) · READY_TIMEOUT=600
#   ALLOW_NO_GPU=1 (tests without nvidia-smi only)
set -u

CODE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)          # app/ai/serve
APP=$(cd "$CODE/../.." && pwd)                               # app/
NGINX_SRC=$APP/nginx
HW_ROOT=${HW_ROOT:-/root/hw}
SERVING_DIR=${SERVING_DIR:-$HW_ROOT/results/serving}
SECRETS_DIR=${SECRETS_DIR:-/root/.hw-secrets}
WEIGHTS=${WEIGHTS:-$HW_ROOT/results/train/weights}
TRAIN_CONFIG=${TRAIN_CONFIG:-$HW_ROOT/results/train/train-config.json}
RUN_DIR=${RUN_DIR:-/tmp/sitegate-serve}
PYTHON=${PYTHON:-python3}
NGINX_BIN=${NGINX_BIN:-nginx}
READY_TIMEOUT=${READY_TIMEOUT:-600}
TAG_IN_CONF=hw-37a-qc99yz
LB_PORT=8080
KEY_ENV=$SECRETS_DIR/ai_key.env
KEY_CONF=$SECRETS_DIR/nginx_ai_key.conf
STATE=$RUN_DIR/cluster.state
NGINX_PREFIX=$RUN_DIR/nginx
NGINX_PID=$RUN_DIR/nginx.pid

say()  { echo "[cluster] $*"; }
die()  { echo "[cluster] ERROR: $*" >&2; exit 1; }
now_ms() { date -u +%FT%T.%3NZ; }
http() { curl -s -o /dev/null -m 3 -w '%{http_code}' "$1" 2>/dev/null; }
port_of() { echo $(( 8000 + 100 * ($1 + 1) + $2 )); }      # port_of <gpu> <k>  -> 8101.. / 8201..
gpu_of()  { echo $(( $1 / 100 - 81 )); }                    # gpu_of 8203 -> 1
json_get() { "$PYTHON" -c "import json,sys
try: print(json.load(sys.stdin).get(sys.argv[1]))
except Exception: print('-')" "$1"; }

# ---------------------------------------------------------------- processes
server_pids() { pgrep -f 'uvicorn server:app --host 127\.0\.0\.1 --port 8[12]0[1-9]' 2>/dev/null; }
nginx_master() {
  local p; p=$(cat "$NGINX_PID" 2>/dev/null) || return 1
  [ -n "$p" ] && kill -0 "$p" 2>/dev/null && tr '\0' ' ' 2>/dev/null < "/proc/$p/cmdline" | grep -q 'nginx' && echo "$p"
}
pid_of_port() {   # the pid of the server of <port>, only if it really is that server (a pid file can be stale)
  local port=$1 pid; pid=$(cat "$RUN_DIR/server_$port.pid" 2>/dev/null) || return 1
  [ -n "$pid" ] && tr '\0' ' ' 2>/dev/null < "/proc/$pid/cmdline" | grep -q -- "uvicorn server:app .*--port $port " && echo "$pid"
}

stop_all() {
  local quiet=${1:-} m n s
  m=$(nginx_master); s=$(server_pids | wc -l); n=0
  # NGINX first: the door closes before the servers behind it go away
  if [ -n "$m" ]; then
    n=1; kill -QUIT "$m" 2>/dev/null
    for _ in $(seq 1 20); do kill -0 "$m" 2>/dev/null || break; sleep 0.5; done
    kill -0 "$m" 2>/dev/null && { pkill -9 -P "$m" 2>/dev/null; kill -9 "$m" 2>/dev/null; }
  fi
  if [ -n "$(server_pids)" ]; then
    kill $(server_pids) 2>/dev/null
    for _ in $(seq 1 30); do [ -z "$(server_pids)" ] && break; sleep 0.5; done
    [ -n "$(server_pids)" ] && kill -9 $(server_pids) 2>/dev/null && sleep 1
  fi
  rm -f "$RUN_DIR"/server_*.pid "$NGINX_PID" "$STATE"
  [ -n "$(server_pids)" ] && die "some servers are still alive: $(server_pids | tr '\n' ' ')"
  [ -z "$quiet" ] && say "stopped: nginx=$n server(s)=$s"
  return 0
}

# ---------------------------------------------------------------- API key
ensure_key() {
  local key=""
  mkdir -p "$SECRETS_DIR" && chmod 700 "$SECRETS_DIR"
  if [ -n "${AI_API_KEY:-}" ]; then key=$AI_API_KEY; say "API key: from \$AI_API_KEY"
  elif [ -s "$KEY_ENV" ]; then key=$(sed -n 's/^API_KEY=//p' "$KEY_ENV" | head -1); say "API key: reusing $KEY_ENV"
  else key=$("$PYTHON" -c "import secrets; print(secrets.token_urlsafe(32))"); say "API key: created -> $KEY_ENV (put the same value in AI_API_KEY of the web's .env)"
  fi
  # only URL-safe characters: the key goes into a regex of the NGINX map and into an env file
  echo "$key" | grep -Eq '^[A-Za-z0-9_-]{16,128}$' || die "API key must be 16-128 characters of A-Z a-z 0-9 _ -"
  ( umask 077
    printf 'API_KEY=%s\n' "$key" > "$KEY_ENV"
    printf '# written by cluster.sh - do not commit\nmap $http_authorization $hw_key_ok {\n    default 0;\n    "~^Bearer %s$" 1;\n}\n' "$key" > "$KEY_CONF" )
  chmod 600 "$KEY_ENV" "$KEY_CONF"
}

# ---------------------------------------------------------------- nginx
render_conf() {   # render_conf <src> <dst> <per_gpu>: real paths + tag, keep the first <per_gpu> servers of each GPU
  local src=$1 dst=$2 per=$3 tag=${STUDENT_TAG:-$TAG_IN_CONF}
  echo "$tag" | grep -Eq '^[A-Za-z0-9-]+$' || die "STUDENT_TAG has characters that cannot go into nginx.conf"
  sed -e "s#/root/hw/results/serving#$SERVING_DIR#g" -e "s#/root/\.hw-secrets#$SECRETS_DIR#g" -e "s#$TAG_IN_CONF#$tag#g" "$src" \
    | awk -v per="$per" '{ if (match($0, /# gpu[01] k[0-9]+$/)) { k = substr($0, RSTART + 8) + 0; if (k > per) next } print }' \
    > "$dst.tmp" && mv "$dst.tmp" "$dst"
}

nginx_g() {   # global directives given on the command line (not in the committed config)
  local g="pid $NGINX_PID;"
  [ "$(id -u)" = 0 ] && g="$g user root;"
  echo "$g"
}

start_nginx() {
  local conf=$1
  "$NGINX_BIN" -p "$NGINX_PREFIX/" -c "$conf" -g "$(nginx_g)" \
    || { stop_all quiet; die "nginx did not start (see $SERVING_DIR/nginx_error.log)"; }
  for _ in $(seq 1 40); do
    [ "$(http "http://127.0.0.1:$LB_PORT/lb/health")" = 200 ] && return 0
    sleep 0.25
  done
  tail -5 "$SERVING_DIR/nginx_error.log" 2>/dev/null
  stop_all quiet; die "NGINX does not answer on port $LB_PORT"
}

# ---------------------------------------------------------------- start
cmd_start() {
  local cfg=${1:-}; shift || true
  local model=best per=4 max_batch="" max_wait=5
  while [ $# -gt 0 ]; do
    case "$1" in
      --model)       model=${2:-};     shift 2;;
      --per-gpu)     per=${2:-};       shift 2;;
      --max-batch)   max_batch=${2:-}; shift 2;;
      --max-wait-ms) max_wait=${2:-};  shift 2;;
      *) die "unknown option $1 (see the top of this file)";;
    esac
  done
  local src gpus artifact
  case "$cfg" in
    c1) src=$NGINX_SRC/nginx_c1.conf;  gpus=1; per=1; artifact=nginx_c1.conf; max_batch=1;;
    c2) src=$NGINX_SRC/nginx_c2.conf;  gpus=1; per=1; artifact=nginx_c2.conf; max_batch=${max_batch:-32};;
    c3) src=$NGINX_SRC/nginx.gpu.conf; gpus=2;         artifact=nginx.conf;    max_batch=${max_batch:-32};;
    *)  die "start needs c1, c2 or c3";;
  esac
  case "$per" in [1-4]) ;; *) die "--per-gpu must be 1..4 (ports 8101-8104 / 8201-8204)";; esac
  case "$max_batch" in ''|*[!0-9]*) die "--max-batch must be a number";; esac
  [ "$max_batch" -ge 1 ] && [ "$max_batch" -le 256 ] || die "--max-batch must be 1..256"
  [ "$cfg" = c2 ] && [ "$max_batch" -lt 2 ] && die "c2 is micro-batching: --max-batch must be >= 2"
  echo "$max_wait" | grep -Eq '^[0-9]+(\.[0-9]+)?$' || die "--max-wait-ms must be a number"
  case "$model" in
    best)     model=$WEIGHTS/best.pt;;
    baseline) model=$WEIGHTS/baseline.pt;;
  esac
  model=$(readlink -f "$model" 2>/dev/null || echo "$model")
  [ -f "$model" ] || die "model $model not found"
  [ -f "$src" ] || die "config $src not found"
  command -v "$NGINX_BIN" >/dev/null || die "nginx not found (apt install -y nginx, or set NGINX_BIN)"
  command -v curl >/dev/null || die "curl not found"
  "$PYTHON" -c "import fastapi, uvicorn, multipart, cv2, ultralytics" 2>/dev/null \
    || die "$PYTHON lacks fastapi/uvicorn/python-multipart/opencv/ultralytics"
  if command -v nvidia-smi >/dev/null; then
    local have; have=$(nvidia-smi --query-gpu=index --format=csv,noheader | wc -l)
    [ "$gpus" -le "$have" ] || die "$cfg needs $gpus GPU(s), machine has $have"
  elif [ "${ALLOW_NO_GPU:-0}" != 1 ]; then
    die "nvidia-smi not found"
  fi
  local imgsz=${IMGSZ:-}
  [ -z "$imgsz" ] && [ -f "$TRAIN_CONFIG" ] && imgsz=$("$PYTHON" -c "import json,sys; v=json.load(open(sys.argv[1])).get('image_size'); print(v if v else '')" "$TRAIN_CONFIG" 2>/dev/null)
  imgsz=${imgsz:-640}

  local t0; t0=$(date +%s)
  say "start $cfg: gpus=$gpus per-gpu=$per max_batch=$max_batch max_wait_ms=$([ "$max_batch" = 1 ] && echo 0 || echo "$max_wait") model=$model imgsz=$imgsz"
  stop_all quiet
  mkdir -p "$SERVING_DIR" "$RUN_DIR" "$NGINX_PREFIX/logs"
  ensure_key

  # ---- the config NGINX will run = the results artifact; check it before any GPU work ----
  local conf=$SERVING_DIR/$artifact
  render_conf "$src" "$conf" "$per"
  "$NGINX_BIN" -t -q -p "$NGINX_PREFIX/" -c "$conf" -g "$(nginx_g)" > "$RUN_DIR/nginx_test.log" 2>&1 \
    || { cat "$RUN_DIR/nginx_test.log"; die "nginx config $conf is not valid"; }
  grep -qF -- "$(sed -n 's/^API_KEY=//p' "$KEY_ENV")" "$conf" && die "the API key leaked into $conf"

  # ---- servers (GPU 0 / GPU 1 alternate so they warm up side by side) ----
  local ports=() g k port mem=""
  [ "$per" -gt 1 ] && mem=$("$PYTHON" -c "print(round(0.85 / $per, 4))")
  for k in $(seq 1 "$per"); do
    for g in $(seq 0 $((gpus - 1))); do
      port=$(port_of "$g" "$k")
      (
        cd "$CODE" || exit 1
        set -a; . "$KEY_ENV"; set +a                 # API_KEY by environment, never on the command line
        export CUDA_VISIBLE_DEVICES=$g SERVER_ID="gpu$g-$port" MODEL_PATH="$model" TRAIN_CONFIG="$TRAIN_CONFIG" \
               MAX_BATCH=$max_batch MAX_WAIT_MS=$max_wait IMGSZ=$imgsz RAW_CONF=0.10 GPU_MEM_FRACTION=${mem:-0} \
               YOLO_VERBOSE=False OMP_NUM_THREADS=${OMP_NUM_THREADS:-4}
        nohup setsid "$PYTHON" -m uvicorn server:app --host 127.0.0.1 --port "$port" --workers 1 --no-access-log \
              > "$RUN_DIR/server_$port.log" 2>&1 < /dev/null &
        echo $! > "$RUN_DIR/server_$port.pid"
      )
      ports+=("$port")
    done
  done

  # ---- wait until EVERY server's /health = 200 ----
  local ready total=${#ports[@]} last=-1
  while :; do
    ready=0
    for port in "${ports[@]}"; do
      if [ "$(http "http://127.0.0.1:$port/health")" = 200 ]; then ready=$((ready + 1))
      elif ! kill -0 "$(cat "$RUN_DIR/server_$port.pid" 2>/dev/null)" 2>/dev/null; then
        tail -15 "$RUN_DIR/server_$port.log"; stop_all quiet; die "server on port $port died during start"
      fi
    done
    [ "$ready" != "$last" ] && { say "servers ready: $ready/$total  ($(( $(date +%s) - t0 ))s)"; last=$ready; }
    [ "$ready" = "$total" ] && break
    [ $(( $(date +%s) - t0 )) -gt "$READY_TIMEOUT" ] && { stop_all quiet; die "timeout: only $ready/$total servers ready"; }
    sleep 1
  done

  # ---- every server: the right GPU group and batch settings ----
  local h cvd mb
  for port in "${ports[@]}"; do
    h=$(curl -s -m 3 "http://127.0.0.1:$port/health")
    cvd=$(echo "$h" | json_get cuda_visible_devices); mb=$(echo "$h" | json_get max_batch)
    [ "$cvd" = "$(gpu_of "$port")" ] && [ "$mb" = "$max_batch" ] \
      || { stop_all quiet; die "server $port: CUDA_VISIBLE_DEVICES=$cvd max_batch=$mb (wanted $(gpu_of "$port") / $max_batch)"; }
  done

  # ---- only now open the door, and check NGINX reaches every server ----
  start_nginx "$conf"
  local seen="" up i
  for i in $(seq 1 $((total * 3))); do
    up=$(curl -s -o /dev/null -m 5 -D - "http://127.0.0.1:$LB_PORT/health" | tr -d '\r' | awk 'tolower($1)=="x-upstream:"{print $2}')
    case " $seen " in *" $up "*) ;; *) seen="$seen $up";; esac
  done
  [ "$(echo $seen | wc -w)" = "$total" ] || { say "seen through nginx:$seen"; stop_all quiet; die "nginx does not reach all $total servers"; }

  printf 'CONFIG=%s\nGPUS=%s\nPER_GPU=%s\nMAX_BATCH=%s\nMAX_WAIT_MS=%s\nMODEL=%s\nNGINX_CONF=%s\nPORTS="%s"\nSTARTED_UTC=%s\nSTART_SECONDS=%s\n' \
    "$cfg" "$gpus" "$per" "$max_batch" "$max_wait" "$model" "$conf" "${ports[*]}" "$(now_ms)" "$(( $(date +%s) - t0 ))" > "$STATE"
  say "READY $cfg in $(( $(date +%s) - t0 ))s: nginx :$LB_PORT -> ${ports[*]} · conf $conf · logs $SERVING_DIR/nginx_{access,error}.log"
}

# ---------------------------------------------------------------- kill-gpu
cmd_kill_gpu() {   # every server of one GPU dies at the same moment: SIGKILL, NGINX is not told
  local g=${1:-} port pid pids=() ports=()
  [ -f "$STATE" ] || die "system is not started by cluster.sh"
  . "$STATE"
  case "$g" in 0|1) ;; *) die "kill-gpu needs 0 or 1";; esac
  [ "$g" -lt "$GPUS" ] || die "GPU $g is not in use by $CONFIG"
  for port in $PORTS; do
    [ "$(gpu_of "$port")" = "$g" ] || continue
    ports+=("$port")
    pid=$(pid_of_port "$port") && pids+=("$pid")
  done
  [ ${#pids[@]} -gt 0 ] || die "no running server of gpu$g found (ports ${ports[*]})"
  local t; t=$(now_ms)
  kill -9 "${pids[@]}" 2>/dev/null               # one kill call: all of them die together
  local left=1
  for _ in $(seq 1 100); do
    left=0; for pid in "${pids[@]}"; do kill -0 "$pid" 2>/dev/null && left=$((left + 1)); done
    [ "$left" = 0 ] && break; sleep 0.02
  done
  [ "$left" = 0 ] || die "$left server(s) of gpu$g are still alive"
  echo "KILLED_GPU=$g KILLED_UTC=$t KILLED_PORTS=\"${ports[*]}\"" >> "$STATE"
  say "kill-gpu $g: ${#pids[@]} server(s) SIGKILL [${ports[*]}]; NGINX and the other GPU untouched"
  echo "KILLED_GPU=$g KILLED_UTC=$t KILLED_PORTS=${ports[*]// /,}"
}

# ---------------------------------------------------------------- status
cmd_status() {
  local PORTS="" bad=0 port pid code info
  if [ -f "$STATE" ]; then
    local KILLED_GPU="" KILLED_UTC=""
    . "$STATE" 2>/dev/null
    say "layout: $CONFIG gpus=$GPUS per-gpu=$PER_GPU max_batch=$MAX_BATCH max_wait_ms=$MAX_WAIT_MS model=$MODEL started=$STARTED_UTC${KILLED_GPU:+ KILLED: gpu$KILLED_GPU at $KILLED_UTC}"
  else
    say "layout: (not started by cluster.sh)"
  fi
  for port in $PORTS; do
    pid=$(pid_of_port "$port" || echo "-")
    code=$(http "http://127.0.0.1:$port/health")
    info=$(curl -s -m 3 "http://127.0.0.1:$port/health" 2>/dev/null | "$PYTHON" -c "
import json,sys
try:
    h=json.load(sys.stdin); print(h['server'], 'cuda=%s' % h['cuda_visible_devices'], h['device'], 'max_batch=%s' % h['max_batch'], 'conf_thr=%s' % h['conf_threshold'], 'queue=%s' % h['queue_len'], 'images=%s' % h['images'])
except Exception: print('-')")
    [ "$pid" != "-" ] && [ "$code" = 200 ] || bad=$((bad + 1))
    echo "  server 127.0.0.1:$port pid=$pid health=$code $info"
  done
  code=$(http "http://127.0.0.1:$LB_PORT/lb/health")
  echo "  nginx  :$LB_PORT master=$(nginx_master || echo -) health=$code conf=${NGINX_CONF:--}"
  [ -n "$PORTS" ] && { [ "$code" = 200 ] || bad=$((bad + 1)); }
  command -v nvidia-smi >/dev/null && nvidia-smi --query-gpu=index,memory.used,utilization.gpu --format=csv,noheader | sed 's/^/  gpu /'
  [ -z "$PORTS" ] && { say "status: DOWN"; return 3; }
  [ "$bad" = 0 ] && say "status: OK" || { say "status: $bad problem(s)"; return 1; }
}

case "${1:-}" in
  start)     shift; cmd_start "$@";;
  stop)      stop_all;;
  status)    cmd_status;;
  kill-gpu1) cmd_kill_gpu 1;;
  kill-gpu)  shift; cmd_kill_gpu "${1:-}";;
  *) sed -n '2,32p' "$0"; exit 2;;
esac
