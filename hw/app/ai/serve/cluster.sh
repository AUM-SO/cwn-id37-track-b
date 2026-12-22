#!/usr/bin/env bash
# VoiceOfCustomer · GPU serving on the rented machine (1 node × 2 GPU, vLLM) · run ON the rented machine as root.
#
#   cluster.sh start c1|c2|c3 [--max-num-seqs N]
#       c1 = 1 vLLM replica on GPU 0 (127.0.0.1:8001) · --max-num-seqs 1          -> nginx/nginx_c1.conf
#       c2 = 1 vLLM replica on GPU 0 (127.0.0.1:8001) · --max-num-seqs 256        -> nginx/nginx_c2.conf
#       c3 = 2 vLLM replicas, 1 per GPU (Data Parallelism) · --max-num-seqs 256    -> nginx/nginx.gpu.conf
#            GPU 0: 8001 (CUDA_VISIBLE_DEVICES=0) · GPU 1: 8002 (CUDA_VISIBLE_DEVICES=1)
#            NGINX :8080 least_conn + failover (proxy_next_upstream error timeout non_idempotent, max_fails=1 fail_timeout=30s)
#       Every replica serves 2 model names: base = Qwen/Qwen3-4B-Instruct-2507 (--served-model-name base) and
#       voc = base + the trained LoRA adapter (--lora-modules voc=$ADAPTER). Baseline = "model": "base", no restart.
#   cluster.sh stop          NGINX first (graceful), then every replica + stale VLLM::EngineCore, waits until GPU memory is free
#   cluster.sh status        layout · /health and models of every replica · NGINX (401 without key) · GPU memory
#   cluster.sh kill-gpu1     failover test: SIGKILL the replica 8002 and the EngineCore of GPU 1 ONLY, at the same moment.
#                            NGINX is not told, GPU 0 and NGINX keep running. Prints KILLED_UTC (ms) for
#                            failover_timeline.json. "start c3" brings the system back.
#   cluster.sh key           make sure the API key files exist (never prints the key)
#
# start = stop the old replicas (NGINX keeps running) -> kill stale VLLM::EngineCore -> wait until GPU memory is really
#         free -> render the NGINX config to $SERVING_DIR -> nginx -t -> start the replicas (127.0.0.1 only)
#         -> wait until every /health = 200 (timeout 10 min) -> check base + voc in /v1/models
#         -> NGINX: start, or "nginx -s reload" when it already runs -> check through NGINX (401 / 200 / X-Upstream) -> READY.
#
# Logs (one continuous file for eval · load c1/c2/c3 · failover; never removed, truncated or rotated by this script):
#   $SERVING_DIR/nginx_access.log (log_format hw) · $SERVING_DIR/nginx_error.log (warn) · $SERVING_DIR/vllm_800{1,2}.log
#   The config NGINX really runs is written to $SERVING_DIR/nginx.conf (c3) · nginx_c1.conf · nginx_c2.conf and copied to
#   $RUN_DIR/nginx/active.conf (the path the NGINX master reads again on reload).
# API key: never in the repo, never on a command line (not visible in ps), never printed.
#   $SECRETS_DIR/ai_key.env (API_KEY=..., vLLM gets it as VLLM_API_KEY) and $SECRETS_DIR/nginx_ai_key.conf (map for NGINX,
#   included by the config), both mode 600. Value: $AI_API_KEY if set (must equal AI_API_KEY of the web's .env), else the
#   saved one, else a new random one (read it with: sudo cat $SECRETS_DIR/ai_key.env and put it in the web's .env).
#
# Environment (defaults): HW_ROOT=/root/hw · SERVING_DIR=$HW_ROOT/results/serving · SECRETS_DIR=/root/.hw-secrets
#   BASE_MODEL=Qwen/Qwen3-4B-Instruct-2507 · ADAPTER=$HW_ROOT/results/train/weights/adapter
#   VLLM_VENV=$HW_ROOT/venv-vllm (made by setup.sh; separate from the train venv) · VLLM_BIN=$VLLM_VENV/bin/vllm
#   MAX_MODEL_LEN=2048 · MAX_LORA_RANK=16 · GPU_MEM_UTIL=0.90 · READY_TIMEOUT=600 · GPU_FREE_TIMEOUT=180 · GPU_FREE_MIB=1024
#   RUN_DIR=/tmp/voc-serve (pids, state, nginx prefix) · NGINX_BIN=nginx · ALLOW_NO_GPU=1 (tests without nvidia-smi only)
set -u

CODE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)          # app/ai/serve
APP=$(cd "$CODE/../.." && pwd)                               # app/
NGINX_SRC=$APP/nginx
HW_ROOT=${HW_ROOT:-/root/hw}
SERVING_DIR=${SERVING_DIR:-$HW_ROOT/results/serving}
SECRETS_DIR=${SECRETS_DIR:-/root/.hw-secrets}
BASE_MODEL=${BASE_MODEL:-Qwen/Qwen3-4B-Instruct-2507}
ADAPTER=${ADAPTER:-$HW_ROOT/results/train/weights/adapter}
VLLM_VENV=${VLLM_VENV:-$HW_ROOT/venv-vllm}
VLLM_BIN=${VLLM_BIN:-$VLLM_VENV/bin/vllm}
MAX_MODEL_LEN=${MAX_MODEL_LEN:-2048}
MAX_LORA_RANK=${MAX_LORA_RANK:-16}
GPU_MEM_UTIL=${GPU_MEM_UTIL:-0.90}
READY_TIMEOUT=${READY_TIMEOUT:-600}
GPU_FREE_TIMEOUT=${GPU_FREE_TIMEOUT:-180}
GPU_FREE_MIB=${GPU_FREE_MIB:-1024}
RUN_DIR=${RUN_DIR:-/tmp/voc-serve}
NGINX_BIN=${NGINX_BIN:-nginx}
TAG=hw-37b-01an7l                                            # fixed text at the end of log_format hw
LB_PORT=8080
KEY_ENV=$SECRETS_DIR/ai_key.env
KEY_CONF=$SECRETS_DIR/nginx_ai_key.conf
STATE=$RUN_DIR/cluster.state
NGINX_PREFIX=$RUN_DIR/nginx
NGINX_PID=$RUN_DIR/nginx.pid
ACTIVE_CONF=$NGINX_PREFIX/active.conf
VLLM_RE='(^|/)vllm serve |VLLM::|vllm\.entrypoints'          # every vLLM process (API server, EngineCore, workers)

say()  { echo "[cluster] $*"; }
die()  { echo "[cluster] ERROR: $*" >&2; exit 1; }
now_ms() {   # UTC with milliseconds (KILLED_UTC of the failover test)
  local t; t=$(date -u +%FT%T.%3NZ)
  case "$t" in *.[0-9][0-9][0-9]Z) echo "$t";;
    *) python3 -c 'import datetime as d; print(d.datetime.now(d.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z")';; esac
}
alive() { [ -r "/proc/$1/stat" ] && [ "$(sed 's/.*) //' "/proc/$1/stat" 2>/dev/null | cut -c1)" != Z ]; }   # a zombie is dead
http() { curl -s -o /dev/null -m 3 -w '%{http_code}' "$@" 2>/dev/null; }
port_of() { echo $(( 8001 + $1 )); }                         # GPU 0 -> 8001 · GPU 1 -> 8002
key_value() { sed -n 's/^API_KEY=//p' "$KEY_ENV" 2>/dev/null | head -1; }
# the key goes to curl through a file descriptor (printf is a builtin), never on a command line
curl_key() { curl -H @<(printf 'Authorization: Bearer %s\n' "$(key_value)") "$@"; }
have_gpu() { command -v nvidia-smi >/dev/null 2>&1; }

# ---------------------------------------------------------------- processes
env_of() { tr '\0' '\n' 2>/dev/null < "/proc/$1/environ"; }
# pids that carry HW_REPLICA_PORT=<port> (the replica and every child it spawned, e.g. VLLM::EngineCore)
replica_pids() {
  local d pid
  for d in /proc/[0-9]*; do
    pid=${d#/proc/}; [ "$pid" = $$ ] && continue
    env_of "$pid" | grep -qx "HW_REPLICA_PORT=$1" && echo "$pid"
  done
}
vllm_pids() { pgrep -f -- "$VLLM_RE" 2>/dev/null; }
# vLLM processes (any origin, also a stale EngineCore) that run on GPU <g> = CUDA_VISIBLE_DEVICES=<g> in their environment
gpu_vllm_pids() {
  local pid
  for pid in $(vllm_pids); do env_of "$pid" | grep -qx "CUDA_VISIBLE_DEVICES=$1" && echo "$pid"; done
}
all_replica_pids() { { replica_pids 8001; replica_pids 8002; vllm_pids; } | sort -un; }

nginx_master() {
  local p; p=$(cat "$NGINX_PID" 2>/dev/null) || return 1
  [ -n "$p" ] && kill -0 "$p" 2>/dev/null && tr '\0' ' ' 2>/dev/null < "/proc/$p/cmdline" | grep -q 'nginx' && echo "$p"
}
nginx_g() {   # global directives given on the command line (not in the committed config)
  local g="pid $NGINX_PID;"
  [ "$(id -u)" = 0 ] && g="$g user root;"
  echo "$g"
}
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

gpu_mem_mib() {   # gpu_mem_mib <g> -> MiB in use on GPU <g>
  nvidia-smi -i "$1" --query-gpu=memory.used --format=csv,noheader,nounits 2>/dev/null | tr -d ' ' | head -1
}

# wait until GPU memory of the given GPUs is really free; stale VLLM::EngineCore are killed on the way
wait_gpu_free() {
  local t0 g m busy pids
  have_gpu || { [ "${ALLOW_NO_GPU:-0}" = 1 ] && return 0; die "nvidia-smi not found"; }
  t0=$(date +%s)
  while :; do
    pids=$(pgrep -f 'VLLM::EngineCore' 2>/dev/null)
    [ -n "$pids" ] && { say "killing stale VLLM::EngineCore: $(echo $pids)"; kill -9 $pids 2>/dev/null; }
    busy=""
    for g in "$@"; do
      m=$(gpu_mem_mib "$g"); m=${m:-0}
      case "$m" in *[!0-9]*) m=0;; esac
      [ "$m" -ge "$GPU_FREE_MIB" ] && busy="$busy gpu$g=${m}MiB"
    done
    [ -z "$busy" ] && return 0
    if [ $(( $(date +%s) - t0 )) -ge "$GPU_FREE_TIMEOUT" ]; then
      nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv 2>/dev/null
      die "GPU memory still in use after ${GPU_FREE_TIMEOUT}s:$busy (another process holds it; training still running?)"
    fi
    [ $(( ($(date +%s) - t0) % 10 )) = 0 ] && say "waiting for free GPU memory:$busy"
    sleep 1
  done
}

STOPPED_N=0
stop_replicas() {   # every vLLM replica (ours or stale), then wait for free GPU memory; count -> STOPPED_N
  local pids f
  pids=$(all_replica_pids); STOPPED_N=$(echo $pids | wc -w)
  for f in "$RUN_DIR"/replica_*.pid; do      # the whole process group of a replica (API server + EngineCore)
    [ -f "$f" ] && kill -TERM -- "-$(cat "$f")" 2>/dev/null
  done
  [ -n "$pids" ] && kill -TERM $pids 2>/dev/null
  for _ in $(seq 1 60); do [ -z "$(all_replica_pids)" ] && break; sleep 0.5; done
  pids=$(all_replica_pids)
  if [ -n "$pids" ]; then
    for f in "$RUN_DIR"/replica_*.pid; do [ -f "$f" ] && kill -KILL -- "-$(cat "$f")" 2>/dev/null; done
    kill -KILL $pids 2>/dev/null; sleep 1
  fi
  rm -f "$RUN_DIR"/replica_*.pid
  pids=$(all_replica_pids)
  [ -n "$pids" ] && die "vLLM processes still alive: $(echo $pids)"
  wait_gpu_free 0 1
}

stop_nginx() {
  local m; m=$(nginx_master) || return 1
  kill -QUIT "$m" 2>/dev/null                 # graceful: open requests finish, log files stay as they are
  for _ in $(seq 1 20); do kill -0 "$m" 2>/dev/null || break; sleep 0.5; done
  kill -0 "$m" 2>/dev/null && { pkill -9 -P "$m" 2>/dev/null; kill -9 "$m" 2>/dev/null; }
  rm -f "$NGINX_PID"
  return 0
}

cmd_stop() {
  local n=0
  stop_nginx && n=1
  stop_replicas
  rm -f "$STATE"
  say "stopped: nginx=$n vllm-process(es)=$STOPPED_N · GPU memory free · logs kept in $SERVING_DIR"
}

# ---------------------------------------------------------------- API key
ensure_key() {
  local key=""
  mkdir -p "$SECRETS_DIR" && chmod 700 "$SECRETS_DIR"
  if [ -n "${AI_API_KEY:-}" ]; then key=$AI_API_KEY; say "API key: from \$AI_API_KEY"
  elif [ -s "$KEY_ENV" ]; then key=$(key_value); say "API key: reusing $KEY_ENV"
  else key=$(head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 40)
       say "API key: created -> $KEY_ENV (put the same value in AI_API_KEY of the web's .env)"
  fi
  # only URL-safe characters: the key goes into a regex of the NGINX map and into an env file
  echo "$key" | grep -Eq '^[A-Za-z0-9_-]{16,128}$' || die "API key must be 16-128 characters of A-Z a-z 0-9 _ -"
  ( umask 077
    printf 'API_KEY=%s\n' "$key" > "$KEY_ENV.tmp" && mv "$KEY_ENV.tmp" "$KEY_ENV"
    printf '# written by cluster.sh - do not commit\nmap $http_authorization $hw_key_ok {\n    default 0;\n    "~^Bearer %s$" 1;\n}\n' "$key" > "$KEY_CONF.tmp" \
      && mv "$KEY_CONF.tmp" "$KEY_CONF" )
  chmod 600 "$KEY_ENV" "$KEY_CONF"
}

# ---------------------------------------------------------------- vLLM flags (checked against "vllm serve --help")
vllm_help() {
  local f=$RUN_DIR/vllm_help.txt
  if [ ! -s "$f" ] || [ "$VLLM_BIN" -nt "$f" ]; then
    say "reading 'vllm serve --help' (flag names differ between vLLM versions) ..."
    "$VLLM_BIN" serve --help=all > "$f.tmp" 2>&1
    grep -q -- '--max-num-seqs' "$f.tmp" || "$VLLM_BIN" serve --help > "$f.tmp" 2>&1
    mv "$f.tmp" "$f"
  fi
  cat "$f"
}
has_flag() { grep -Eq -- "(^|[^a-z-])$1([^a-z-]|$)" "$RUN_DIR/vllm_help.txt"; }

VLLM_EXTRA=()
check_vllm_flags() {
  local f missing=""
  vllm_help > /dev/null
  for f in --served-model-name --enable-lora --lora-modules --max-lora-rank --max-model-len --max-num-seqs \
           --gpu-memory-utilization --host --port; do
    has_flag "$f" || missing="$missing $f"
  done
  [ -z "$missing" ] || die "this vLLM does not know:$missing (see $RUN_DIR/vllm_help.txt)"
  VLLM_EXTRA=()
  # request log off: new vLLM logs no requests unless --enable-log-requests; old vLLM needs --disable-log-requests
  if has_flag --enable-log-requests; then :
  elif has_flag --disable-log-requests; then VLLM_EXTRA+=(--disable-log-requests)
  fi
  has_flag --disable-uvicorn-access-log && VLLM_EXTRA+=(--disable-uvicorn-access-log)
  has_flag --max-loras && VLLM_EXTRA+=(--max-loras 1)
  return 0
}

# ---------------------------------------------------------------- nginx
render_conf() {   # render_conf <src> <dst>: the real paths (the committed file uses /root/hw and /root/.hw-secrets)
  sed -e "s#/root/hw/results/serving#$SERVING_DIR#g" -e "s#/root/\.hw-secrets#$SECRETS_DIR#g" "$1" > "$2.tmp" \
    && mv "$2.tmp" "$2"
  grep -q "|$TAG';" "$2" || die "$2: log_format hw does not end with $TAG"
}

nginx_test() {
  "$NGINX_BIN" -t -q -p "$NGINX_PREFIX/" -c "$1" -g "$(nginx_g)" > "$RUN_DIR/nginx_test.log" 2>&1 \
    || { cat "$RUN_DIR/nginx_test.log"; die "nginx config $1 is not valid"; }
}

nginx_up() {   # start NGINX with $ACTIVE_CONF, or reload it if it already runs (log files are kept, never truncated)
  local m before
  if m=$(nginx_master); then
    before=$(pgrep -P "$m" | sort | tr '\n' ' ')
    "$NGINX_BIN" -p "$NGINX_PREFIX/" -c "$ACTIVE_CONF" -g "$(nginx_g)" -s reload \
      || die "nginx -s reload failed (see $SERVING_DIR/nginx_error.log)"
    for _ in $(seq 1 40); do
      [ "$(pgrep -P "$m" | sort | tr '\n' ' ')" != "$before" ] && break; sleep 0.25
    done
    say "nginx reloaded (master $m, new workers)"
  else
    port_busy "$LB_PORT" && die "port $LB_PORT is used by another program (not the NGINX of cluster.sh): ss -ltnp | grep $LB_PORT"
    "$NGINX_BIN" -p "$NGINX_PREFIX/" -c "$ACTIVE_CONF" -g "$(nginx_g)" \
      || die "nginx did not start (see $SERVING_DIR/nginx_error.log)"
    say "nginx started (master $(nginx_master || echo ?))"
  fi
  for _ in $(seq 1 40); do
    [ "$(http "http://127.0.0.1:$LB_PORT/lb/health")" = 200 ] && return 0
    sleep 0.25
  done
  tail -5 "$SERVING_DIR/nginx_error.log" 2>/dev/null
  die "NGINX does not answer on port $LB_PORT"
}

check_through_nginx() {   # check_through_nginx <ports...>: exactly these upstreams answer, key is checked
  local want seen up i code
  want=$(printf '127.0.0.1:%s\n' "$@" | sort | tr '\n' ' ')
  for _ in $(seq 1 30); do                    # after a reload old workers may still answer for a moment
    seen=""
    for i in $(seq 1 $(( $# * 4 ))); do
      up=$(curl -s -o /dev/null -m 5 -D - "http://127.0.0.1:$LB_PORT/health" | tr -d '\r' | awk 'tolower($1)=="x-upstream:"{print $2}')
      seen="$seen
$up"
    done
    seen=$(echo "$seen" | sed '/^$/d' | sort -u | tr '\n' ' ')
    [ "$seen" = "$want" ] && break
    sleep 0.5
  done
  [ "$seen" = "$want" ] || die "through NGINX: upstreams [$seen] != wanted [$want]"
  code=$(http "http://127.0.0.1:$LB_PORT/v1/models")
  [ "$code" = 401 ] || die "through NGINX without key: HTTP $code (wanted 401)"
  code=$(http -H 'Authorization: Bearer wrong-key-0000000000' "http://127.0.0.1:$LB_PORT/v1/models")
  [ "$code" = 401 ] || die "through NGINX with a wrong key: HTTP $code (wanted 401)"
  code=$(curl_key -s -o /dev/null -m 5 -w '%{http_code}' "http://127.0.0.1:$LB_PORT/v1/models")
  [ "$code" = 200 ] || die "through NGINX with the key: HTTP $code (wanted 200)"
  say "through NGINX: upstreams [$seen] · no key 401 · wrong key 401 · key 200"
}

models_of() {   # models_of <port> -> "base voc" (sorted ids of /v1/models), or "-"
  curl_key -s -m 5 "http://127.0.0.1:$1/v1/models" 2>/dev/null | python3 -c "
import json,sys
try: print(' '.join(sorted(m['id'] for m in json.load(sys.stdin)['data'])))
except Exception: print('-')"
}

# ---------------------------------------------------------------- start
cmd_start() {
  local cfg=${1:-}; shift || true
  local seqs=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --max-num-seqs) seqs=${2:-}; shift 2;;
      *) die "unknown option $1 (see the top of this file)";;
    esac
  done
  local src artifact gpus=()
  case "$cfg" in
    c1) src=$NGINX_SRC/nginx_c1.conf;  artifact=nginx_c1.conf; gpus=(0);
        [ -n "$seqs" ] && [ "$seqs" != 1 ] && die "c1 is one sequence at a time: --max-num-seqs must be 1"; seqs=1;;
    c2) src=$NGINX_SRC/nginx_c2.conf;  artifact=nginx_c2.conf; gpus=(0);   seqs=${seqs:-256};;
    c3) src=$NGINX_SRC/nginx.gpu.conf; artifact=nginx.conf;    gpus=(0 1); seqs=${seqs:-256};;
    *)  die "start needs c1, c2 or c3";;
  esac
  case "$seqs" in ''|*[!0-9]*) die "--max-num-seqs must be a number";; esac
  [ "$seqs" -ge 1 ] && [ "$seqs" -le 1024 ] || die "--max-num-seqs must be 1..1024"
  [ "$cfg" != c1 ] && [ "$seqs" -lt 2 ] && die "$cfg is Continuous Batching: --max-num-seqs must be >= 2"

  # ---- checks before touching anything ----
  [ -f "$src" ] || die "config $src not found"
  [ -x "$VLLM_BIN" ] || { VLLM_BIN=$(command -v vllm 2>/dev/null) || die "vllm not found at $VLLM_VENV/bin/vllm (run ai/serve/setup.sh)"; }
  command -v "$NGINX_BIN" >/dev/null || die "nginx not found (run ai/serve/setup.sh, or set NGINX_BIN)"
  command -v curl >/dev/null || die "curl not found"
  [ -f "$ADAPTER/adapter_config.json" ] || die "LoRA adapter not found: $ADAPTER/adapter_config.json (train first, or set ADAPTER)"
  local rank
  rank=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1])).get('r', ''))" "$ADAPTER/adapter_config.json" 2>/dev/null)
  case "$rank" in ''|*[!0-9]*) say "warning: cannot read the LoRA rank r of $ADAPTER";;
    *) [ "$rank" -le "$MAX_LORA_RANK" ] || die "adapter rank r=$rank > --max-lora-rank $MAX_LORA_RANK";; esac
  if have_gpu; then
    local have; have=$(nvidia-smi --query-gpu=index --format=csv,noheader | wc -l)
    [ "${#gpus[@]}" -le "$have" ] || die "$cfg needs ${#gpus[@]} GPU(s), machine has $have"
  elif [ "${ALLOW_NO_GPU:-0}" != 1 ]; then
    die "nvidia-smi not found"
  fi
  mkdir -p "$SERVING_DIR" "$RUN_DIR" "$NGINX_PREFIX/logs"
  check_vllm_flags

  local t0; t0=$(date +%s)
  say "start $cfg: gpus=${gpus[*]} max-num-seqs=$seqs base=$BASE_MODEL voc=$ADAPTER vllm=$VLLM_BIN extra=[${VLLM_EXTRA[*]:-}]"

  # ---- old replicas away (NGINX keeps running: the log stays one file), stale EngineCore killed, GPU memory free ----
  stop_replicas
  rm -f "$STATE"
  say "old vLLM processes stopped: $STOPPED_N · GPU memory free ($(( $(date +%s) - t0 ))s)"

  # ---- the config NGINX will run = the results artifact; check it before any GPU work ----
  ensure_key
  local conf=$SERVING_DIR/$artifact
  render_conf "$src" "$conf"
  nginx_test "$conf"
  grep -qF -- "$(key_value)" "$conf" && die "the API key leaked into $conf"

  # ---- replicas: 1 per GPU, 127.0.0.1 only, key by environment ----
  local g port ports=()
  for g in "${gpus[@]}"; do
    port=$(port_of "$g")
    printf '\n===== %s start %s gpu=%s port=%s max-num-seqs=%s =====\n' "$(now_ms)" "$cfg" "$g" "$port" "$seqs" >> "$SERVING_DIR/vllm_$port.log"
    (
      set -a; . "$KEY_ENV"; set +a
      export VLLM_API_KEY=$API_KEY; unset API_KEY     # vLLM reads the key from the environment, not from argv
      export CUDA_DEVICE_ORDER=PCI_BUS_ID CUDA_VISIBLE_DEVICES=$g HW_REPLICA_PORT=$port HW_REPLICA_GPU=$g
      exec setsid nohup "$VLLM_BIN" serve "$BASE_MODEL" \
        --served-model-name base \
        --enable-lora --lora-modules "voc=$ADAPTER" --max-lora-rank "$MAX_LORA_RANK" \
        --max-model-len "$MAX_MODEL_LEN" --max-num-seqs "$seqs" \
        --gpu-memory-utilization "$GPU_MEM_UTIL" \
        --host 127.0.0.1 --port "$port" \
        ${VLLM_EXTRA[@]+"${VLLM_EXTRA[@]}"} \
        >> "$SERVING_DIR/vllm_$port.log" 2>&1 < /dev/null
    ) &
    echo $! > "$RUN_DIR/replica_$port.pid"          # setsid in the exec'd process: pid = process group id
    ports+=("$port")
  done

  # ---- wait until EVERY replica's /health = 200 (timeout READY_TIMEOUT, default 10 min) ----
  local ready total=${#ports[@]} last=-1 el
  while :; do
    ready=0
    for port in "${ports[@]}"; do
      if [ "$(http "http://127.0.0.1:$port/health")" = 200 ]; then ready=$((ready + 1))
      elif [ -z "$(replica_pids "$port")" ]; then
        tail -25 "$SERVING_DIR/vllm_$port.log"; stop_replicas; die "replica $port died during start"
      fi
    done
    el=$(( $(date +%s) - t0 ))
    if [ "$ready" != "$last" ] || [ $(( el % 30 )) = 0 ]; then say "replicas ready: $ready/$total  (${el}s)"; last=$ready; fi
    [ "$ready" = "$total" ] && break
    [ "$el" -gt "$READY_TIMEOUT" ] && { stop_replicas; die "timeout ${READY_TIMEOUT}s: only $ready/$total replicas ready"; }
    sleep 1
  done

  # ---- every replica: both model names, the right GPU ----
  local models
  for port in "${ports[@]}"; do
    models=$(models_of "$port")
    [ "$models" = "base voc" ] || { stop_replicas; die "replica $port serves [$models] (wanted: base voc)"; }
  done
  if have_gpu; then
    for g in "${gpus[@]}"; do
      [ "$(gpu_mem_mib "$g")" -ge "$GPU_FREE_MIB" ] 2>/dev/null || say "warning: GPU $g shows little memory in use"
    done
  fi

  # ---- only now open the door (start or reload), and check NGINX reaches every replica ----
  cp "$conf" "$ACTIVE_CONF.tmp" && mv "$ACTIVE_CONF.tmp" "$ACTIVE_CONF"
  nginx_up
  check_through_nginx "${ports[@]}"

  printf 'CONFIG=%s\nGPUS="%s"\nMAX_NUM_SEQS=%s\nBASE_MODEL=%s\nADAPTER=%s\nNGINX_CONF=%s\nPORTS="%s"\nSTARTED_UTC=%s\nSTART_SECONDS=%s\n' \
    "$cfg" "${gpus[*]}" "$seqs" "$BASE_MODEL" "$ADAPTER" "$conf" "${ports[*]}" "$(now_ms)" "$(( $(date +%s) - t0 ))" > "$STATE"
  say "READY $cfg in $(( $(date +%s) - t0 ))s: nginx :$LB_PORT -> ${ports[*]} · models base, voc · conf $conf · logs $SERVING_DIR/nginx_{access,error}.log"
}

# ---------------------------------------------------------------- kill-gpu
cmd_kill_gpu() {   # the replica of one GPU + its EngineCore die at the same moment: SIGKILL, NGINX is not told
  local g=${1:-} port pid pids keep="" other
  case "$g" in 0|1) ;; *) die "kill-gpu needs 0 or 1";; esac
  [ -f "$STATE" ] || die "system is not started by cluster.sh"
  . "$STATE"
  case " $GPUS " in *" $g "*) ;; *) die "GPU $g is not in use by $CONFIG";; esac
  port=$(port_of "$g"); other=$(( 1 - g ))
  # the replica (marked HW_REPLICA_PORT) + every vLLM process of this GPU (CUDA_VISIBLE_DEVICES=g, e.g. EngineCore)
  pids=$({ replica_pids "$port"; gpu_vllm_pids "$g"; } | sort -un)
  # VLLM::EngineCore has no HW_REPLICA_PORT and no CUDA_VISIBLE_DEVICES in its environment: take every descendant of the replica
  local all="$pids" frontier="$pids" kids p
  while [ -n "$frontier" ]; do
    kids=""; for p in $frontier; do kids="$kids $(pgrep -P "$p" 2>/dev/null | tr "\n" " ")"; done
    kids=$(echo $kids); [ -z "$kids" ] && break
    all="$all $kids"; frontier="$kids"
  done
  pids=$(echo $all | tr " " "\n" | sort -un)
  # never touch the other GPU
  for pid in $pids; do
    env_of "$pid" | grep -qx "CUDA_VISIBLE_DEVICES=$other" && continue
    env_of "$pid" | grep -qx "HW_REPLICA_PORT=$(port_of "$other")" && continue
    keep="$keep $pid"
  done
  [ -n "$keep" ] || die "no running vLLM process of gpu$g found (port $port)"
  local t; t=$(now_ms)
  kill -9 $keep 2>/dev/null                      # one kill call: all of them die together
  local left=1
  for _ in $(seq 1 100); do
    left=0; for pid in $keep; do alive "$pid" && left=$((left + 1)); done
    [ "$left" = 0 ] && break; sleep 0.02
  done
  [ "$left" = 0 ] || die "$left process(es) of gpu$g are still alive"
  rm -f "$RUN_DIR/replica_$port.pid"
  echo "KILLED_GPU=$g KILLED_UTC=$t KILLED_PORTS=\"$port\"" >> "$STATE"
  say "kill-gpu $g: SIGKILL pid(s)$keep [replica $port + EngineCore]; NGINX and GPU $other untouched"
  echo "KILLED_GPU=$g KILLED_UTC=$t KILLED_PORTS=$port"
}

# ---------------------------------------------------------------- status
cmd_status() {
  local PORTS="" bad=0 port pids code
  if [ -f "$STATE" ]; then
    local KILLED_GPU="" KILLED_UTC=""
    . "$STATE" 2>/dev/null
    say "layout: $CONFIG gpus=$GPUS max-num-seqs=$MAX_NUM_SEQS started=$STARTED_UTC (${START_SECONDS}s)${KILLED_GPU:+ KILLED: gpu$KILLED_GPU at $KILLED_UTC}"
  else
    say "layout: (not started by cluster.sh)"
  fi
  for port in $PORTS; do
    pids=$(replica_pids "$port" | tr '\n' ' ')
    code=$(http "http://127.0.0.1:$port/health")
    [ -n "$pids" ] && [ "$code" = 200 ] || bad=$((bad + 1))
    echo "  replica 127.0.0.1:$port gpu=$(( port - 8001 )) pids=[${pids% }] health=$code models=[$(models_of "$port")]"
  done
  local stray; stray=$(vllm_pids | while read -r p; do
    env_of "$p" | grep -q '^HW_REPLICA_PORT=' && continue
    pp=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' '); [ -n "$pp" ] && env_of "$pp" | grep -q '^HW_REPLICA_PORT=' && continue   # EngineCore of a replica
    echo "$p"; done | tr '\n' ' ')
  [ -n "$stray" ] && { echo "  stray vLLM processes (not started by cluster.sh): $stray"; bad=$((bad + 1)); }
  code=$(http "http://127.0.0.1:$LB_PORT/lb/health")
  echo "  nginx  :$LB_PORT master=$(nginx_master || echo -) lb/health=$code no-key=$(http "http://127.0.0.1:$LB_PORT/v1/models") conf=${NGINX_CONF:--}"
  [ -n "$PORTS" ] && { [ "$code" = 200 ] || bad=$((bad + 1)); }
  have_gpu && nvidia-smi --query-gpu=index,memory.used,utilization.gpu --format=csv,noheader | sed 's/^/  gpu /'
  [ -z "$PORTS" ] && { say "status: DOWN"; return 3; }
  [ "$bad" = 0 ] && say "status: OK" || { say "status: $bad problem(s)"; return 1; }
}

case "${1:-}" in
  start)     shift; cmd_start "$@";;
  stop)      cmd_stop;;
  status)    cmd_status;;
  kill-gpu1) cmd_kill_gpu 1;;
  kill-gpu)  shift; cmd_kill_gpu "${1:-}";;
  key)       ensure_key; say "key files: $KEY_ENV · $KEY_CONF (mode 600)";;
  *) sed -n '2,40p' "$0"; exit 2;;
esac
