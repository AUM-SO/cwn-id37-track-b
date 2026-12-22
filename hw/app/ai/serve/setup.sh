#!/usr/bin/env bash
# VoiceOfCustomer · install everything on the rented machine (run ON the rented machine as root, once, phase setup).
# Image: pytorch/pytorch:<version>-cuda12.x-cudnn9-runtime (NOT vastai/pytorch: CUDA Error 804 on GeForce cards).
#
#   bash ai/serve/setup.sh [--skip-vllm] [--skip-train] [--skip-model]
#
# 1. apt: nginx curl git jq psmisc procps iproute2 (the nginx service of apt is stopped: cluster.sh runs its own NGINX :8080)
# 2. $HW_ROOT/venv-vllm   vLLM (pulls its own torch and transformers 5)  -> used ONLY by ai/serve/cluster.sh
# 3. $HW_ROOT/venv-train  torch of the image (--system-site-packages) + transformers/peft/bitsandbytes/accelerate/datasets
#                         -> used by ai/train and ai/eval. Two venvs: "pip install vllm" would replace transformers of the
#                         training code (warmup_ratio / HF_HUB_OFFLINE problems seen in LAB 2/3).
#                         Run training with: $HW_ROOT/venv-train/bin/python ai/train/train.py  (do NOT set HF_HUB_OFFLINE=1)
# 4. download $BASE_MODEL once into the Hugging Face cache (shared by both venvs)
# 5. API key files (ai/serve/cluster.sh key, mode 600, value never printed)
# 6. checks: torch.cuda.is_available() + device_count() = "True 2" in both venvs · vllm --version · nginx -v
#
# Environment (defaults): HW_ROOT=/root/hw · PYTHON=python3 · BASE_MODEL=Qwen/Qwen3-4B-Instruct-2507
#   VLLM_VERSION= (empty = newest, e.g. VLLM_VERSION=0.11.0 to pin) · TRAIN_PKGS (see below) · HF_TOKEN (optional)
set -euo pipefail

CODE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)          # app/ai/serve
APP=$(cd "$CODE/../.." && pwd)
HW_ROOT=${HW_ROOT:-/root/hw}
PYTHON=${PYTHON:-python3}
BASE_MODEL=${BASE_MODEL:-Qwen/Qwen3-4B-Instruct-2507}
VLLM_VENV=${VLLM_VENV:-$HW_ROOT/venv-vllm}
TRAIN_VENV=${TRAIN_VENV:-$HW_ROOT/venv-train}
VLLM_VERSION=${VLLM_VERSION:-}
TRAIN_PKGS=${TRAIN_PKGS:-"transformers>=4.51 peft>=0.13 bitsandbytes>=0.45 accelerate>=1.0 datasets>=3.0 safetensors sentencepiece numpy matplotlib"}
DO_VLLM=1; DO_TRAIN=1; DO_MODEL=1
for a in "$@"; do
  case "$a" in
    --skip-vllm)  DO_VLLM=0;;
    --skip-train) DO_TRAIN=0;;
    --skip-model) DO_MODEL=0;;
    *) sed -n '2,22p' "$0"; exit 2;;
  esac
done

say() { echo "[setup] $(date -u +%T) $*"; }
die() { echo "[setup] ERROR: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "run as root (the rented machine)"
command -v "$PYTHON" >/dev/null || die "$PYTHON not found"
mkdir -p "$HW_ROOT/results/serving" "$HW_ROOT/results/train"

# ---------------------------------------------------------------- 1. system packages
say "apt: nginx curl git jq psmisc procps iproute2"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends nginx curl ca-certificates git jq psmisc procps iproute2 > /dev/null
# the distro service would hold its own pid/log files; cluster.sh starts NGINX itself (prefix /tmp/voc-serve/nginx)
service nginx stop > /dev/null 2>&1 || true
[ -s /run/nginx.pid ] && kill -QUIT "$(cat /run/nginx.pid)" 2>/dev/null || true
command -v nvidia-smi > /dev/null || die "nvidia-smi not found: not a GPU machine"
nvidia-smi --query-gpu=index,name,memory.total --format=csv,noheader | sed 's/^/[setup] gpu /'
[ "$(nvidia-smi --query-gpu=index --format=csv,noheader | wc -l)" -ge 2 ] || die "the homework needs 2 GPUs"
# a VLLM::EngineCore of an earlier try would keep GPU memory
pkill -9 -f 'VLLM::EngineCore' 2>/dev/null || true

make_venv() {   # make_venv <dir> [--system-site-packages]
  [ -x "$1/bin/python" ] || "$PYTHON" -m venv "${@:2}" "$1" || die "python venv failed for $1"
  "$1/bin/python" -m pip install -q -U pip wheel setuptools
}
check_cuda() {  # check_cuda <python> <name>
  local r; r=$("$1" -c "import torch; print(torch.cuda.is_available(), torch.cuda.device_count())" 2>&1 | tail -1)
  say "$2: torch.cuda = $r"
  [ "$r" = "True 2" ] || die "$2: wanted 'True 2' (torch.cuda.is_available(), device_count()), got '$r'"
}

# ---------------------------------------------------------------- 2. vLLM venv (serving only)
if [ "$DO_VLLM" = 1 ]; then
  say "venv-vllm: $VLLM_VENV (vllm${VLLM_VERSION:+==$VLLM_VERSION}; several GB, a few minutes)"
  make_venv "$VLLM_VENV"
  "$VLLM_VENV/bin/pip" install -q "vllm${VLLM_VERSION:+==$VLLM_VERSION}" "huggingface_hub[hf_transfer]"
  check_cuda "$VLLM_VENV/bin/python" venv-vllm
  say "vllm $("$VLLM_VENV/bin/vllm" --version 2>/dev/null | tail -1) · transformers $("$VLLM_VENV/bin/python" -c 'import transformers; print(transformers.__version__)')"
fi

# ---------------------------------------------------------------- 3. train venv (no vLLM in it)
if [ "$DO_TRAIN" = 1 ]; then
  say "venv-train: $TRAIN_VENV (torch of the image + $TRAIN_PKGS)"
  make_venv "$TRAIN_VENV" --system-site-packages
  # shellcheck disable=SC2086
  "$TRAIN_VENV/bin/pip" install -q $TRAIN_PKGS "huggingface_hub[hf_transfer]"
  [ -f "$APP/ai/train/requirements.txt" ] && "$TRAIN_VENV/bin/pip" install -q -r "$APP/ai/train/requirements.txt"
  "$TRAIN_VENV/bin/python" -c "import vllm" 2>/dev/null && die "venv-train sees vllm: it must stay out of the train venv"
  check_cuda "$TRAIN_VENV/bin/python" venv-train
  say "train: transformers $("$TRAIN_VENV/bin/python" -c 'import transformers; print(transformers.__version__)') · peft $("$TRAIN_VENV/bin/python" -c 'import peft; print(peft.__version__)') · bitsandbytes $("$TRAIN_VENV/bin/python" -c 'import bitsandbytes; print(bitsandbytes.__version__)')"
fi

# ---------------------------------------------------------------- 4. base model into the HF cache
if [ "$DO_MODEL" = 1 ]; then
  PY=$VLLM_VENV/bin/python; [ -x "$PY" ] || PY=$TRAIN_VENV/bin/python
  [ -x "$PY" ] || die "no venv with huggingface_hub (do not use --skip-vllm and --skip-train together with the model step)"
  say "download $BASE_MODEL -> Hugging Face cache"
  HF_HUB_ENABLE_HF_TRANSFER=1 "$PY" -c "import sys; from huggingface_hub import snapshot_download; print('[setup] model at', snapshot_download(sys.argv[1]))" "$BASE_MODEL"
fi

# ---------------------------------------------------------------- 5. API key + final checks
bash "$CODE/cluster.sh" key
bash -n "$CODE/cluster.sh"
say "nginx $(nginx -v 2>&1 | sed 's#.*/##') · curl $(curl --version | head -1 | cut -d' ' -f2)"
cat <<EOF
[setup] DONE
  serving : bash ai/serve/cluster.sh start c3   (c1 | c2 | c3 · stop · status · kill-gpu1) · vLLM = $VLLM_VENV/bin/vllm
  training: $TRAIN_VENV/bin/python ai/train/train.py   (do not set HF_HUB_OFFLINE=1)
  API key : /root/.hw-secrets/ai_key.env (mode 600) -> AI_API_KEY in the web's .env (sudo cat it, never commit it)
EOF
