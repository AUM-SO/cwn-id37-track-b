#!/usr/bin/env bash
# VoiceOfCustomer · B14 · phases load + failover on the rented machine, in the fixed order of the homework README
# ("การวัด Serving" · evidence step 3):  load: c1 -> c2 -> c3 capacity  ->  failover: c3, kill GPU 1 at second 30
# -> summarize.py writes results/serving/summary.json.
#
#   nohup bash ai/run_load_failover.sh > /root/load.log 2>&1 &
#   tail -f /root/load.log
#
# Needs: hidden_eval/ + manifest.csv in $HW_HOME, ai/serve/setup.sh done (vLLM venv + nginx), the trained adapter in
# $HW_ROOT/results/train/weights/adapter (cluster.sh serves "base" and "voc"; loadgen sends "model": "voc").
# Environment (defaults): NONCE=01an7lyf64w2 · STUDENT_TAG=hw-37b-01an7l · HW_HOME=HW_ROOT=/root/hw · PYTHON=python3
#   CONFIGS="c1 c2 c3" (only to resume after a crash: a level is never overwritten, a repeat gets run 2 and
#   hw_checker keeps run 1) · SKIP_FAILOVER=1 · SKIP_LOAD=1 · CLUSTER_SH (default ai/serve/cluster.sh)
set -u
APP=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$APP" || exit 1
export NONCE=${NONCE:-01an7lyf64w2}
export STUDENT_TAG=${STUDENT_TAG:-hw-37b-01an7l}
export HW_HOME=${HW_HOME:-/root/hw}
export HW_ROOT=${HW_ROOT:-$HW_HOME}
PY=${PYTHON:-python3}
CLUSTER="bash ${CLUSTER_SH:-ai/serve/cluster.sh}"                 # CLUSTER_SH: stand-in for a dry run only
S=$HW_HOME/results/serving
CONFIGS=${CONFIGS:-c1 c2 c3}

log() { echo "== $(date -u +%FT%TZ) $*"; }
die() { log "ERROR: $*"; exit 1; }

case "$STUDENT_TAG" in *-"${NONCE:0:6}") ;; *) die "STUDENT_TAG $STUDENT_TAG does not end with nonce6 ${NONCE:0:6}";; esac
[ -f "$HW_HOME/hidden_eval/manifest.csv" ] || die "$HW_HOME/hidden_eval/manifest.csv not found (unzip the hidden set first)"
mkdir -p "$S"
ulimit -n 65536 2>/dev/null || ulimit -n "$(ulimit -Hn)" 2>/dev/null || true

# ---------------------------------------------------------------- phase load: c1 -> c2 -> c3
if [ "${SKIP_LOAD:-0}" != 1 ]; then
  echo load > "$HW_HOME/PHASE"
  log "phase load (configs: $CONFIGS)"
  for cfg in $CONFIGS; do
    log "start $cfg"
    $CLUSTER start "$cfg" || die "cluster.sh start $cfg failed"
    $CLUSTER status || log "WARNING: cluster.sh status reports a problem before $cfg"
    log "loadgen $cfg"
    $PY ai/loadgen/loadgen.py --config "$cfg" || die "loadgen.py --config $cfg failed"
  done
  $PY ai/loadgen/summarize.py || log "WARNING: summarize.py after the load phase failed"
fi

# ---------------------------------------------------------------- phase failover: c3, kill GPU 1 (8002) at second 30
if [ "${SKIP_FAILOVER:-0}" != 1 ]; then
  echo failover > "$HW_HOME/PHASE"
  log "phase failover: start c3 (both replicas 8001 + 8002)"
  $CLUSTER start c3 || die "cluster.sh start c3 failed"
  $CLUSTER status || die "c3 is not healthy: the failover test needs both GPUs up"
  log "failover.py (N_f = max(1, floor(c3 capacity x 0.5)), 90 s, kill-gpu1 at second 30, then start c3 again)"
  $PY ai/loadgen/failover.py || log "WARNING: failover.py exited with an error"
fi

# ---------------------------------------------------------------- summary.json
log "summarize"
$PY ai/loadgen/summarize.py || die "summarize.py failed"
ls -l "$S"/summary.json "$S"/failover_timeline.json "$S"/loadgen_raw.jsonl "$S"/nginx_access.log "$S"/nginx_error.log 2>&1
log "DONE (PHASE stays $(cat "$HW_HOME/PHASE")) · next: echo teardown > $HW_HOME/PHASE when the results are copied"
