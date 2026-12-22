#!/usr/bin/env python3
"""VoiceOfCustomer · B09 · M2 — QLoRA fine-tune of Qwen/Qwen3-4B-Instruct-2507 (4 labels) within a time budget

    echo train > ~/hw/PHASE
    /root/hw/venv-train/bin/python ai/train/train.py              # 3 epoch · r 16 · batch 16 · lr 2e-4 · ≤ 45 min
    /root/hw/venv-train/bin/python ai/train/train.py --smoke      # small rehearsal → <out>/../train-smoke
    (do NOT set HF_HUB_OFFLINE=1 · check nvidia-smi that GPU 0 is free: a stale VLLM::EngineCore keeps memory)

Input: <data-dir>/train.jsonl · val.jsonl from prepare_data.py (checked against <out>/split.json). The split
test is never read. Prompt = ai/common/prompt.py: [system SYSTEM_PROMPT, user text (stripped, first 500
characters)] + generation prompt; the target is exactly what vLLM must generate: {"label": "<lab>"}<|im_end|>.

Training (one GPU, RTX 3090 24 GB · transformers 4.5x or 5 · own loop, no Trainer)
  * 4-bit NF4 base (double quant, bf16 compute) · LoRA r 16 / alpha 32 / dropout 0.05 on q,k,v,o,gate,up,down
  * loss only on the answer tokens; the LM head runs only on those positions (no full-vocab logits per token)
  * class weight per sample in the loss = inverse class frequency of the TRAIN set only, capped at 4× the
    smallest, normalised so the weighted mean over the train set is 1. train_loss in train-log.csv and
    val_loss are UNWEIGHTED token means (comparable, for the overfitting check); the weighted (optimised)
    loss goes to train-detail.csv
  * batches grouped by length (shuffled mega-batches of 50 batches, sorted inside; longest batch first)
  * AdamW · linear warmup --warmup-steps (transformers 5 has no warmup_ratio) then cosine to 0 ·
    grad clip 1.0 · --grad-accum micro-batches per optimizer step
  * time budget --max-minutes counted from the start of this script: the step plan (and the cosine) is
    shrunk to fit from the measured time per padded token, and the loop also stops before a step that would
    leave no time for the last validation + saving. A stop inside an epoch validates that partial epoch.
  * validation after every epoch: val_loss + macro_f1 where the label = argmax of the logits of the 4 answer
    labels at the label position (teacher forcing, batched, no generation). The adapter with the best
    validation macro_f1 (tie: lower val_loss) is written at once to <out>/weights/adapter (the path
    ai/serve/cluster.sh loads as model "voc"). Checkpoint choice uses validation only.

Files in --out (default /root/hw/results/train), written while running, flushed every step
  train-log.csv     tag,ts_utc,step,epoch,train_loss,lr,gpu_mem_mb              (1 line per optimizer step)
  val-log.csv       tag,ts_utc,epoch,step,val_loss,val_metric (= macro_f1)      (1 line per epoch)
  train-detail.csv  step,epoch,train_loss_weighted,grad_norm,answer_tokens,padded_tokens,step_s,planned_steps
  val-metrics.jsonl per validation: macro_f1 · recall_neg · accuracy_pct · per class · confusion
  train-config.json · model-card.json · curves.png · weights/adapter/ · weights/adapter.tar.gz
"""
from __future__ import annotations

import argparse
import csv
import gzip
import hashlib
import io
import json
import math
import os
import random
import shutil
import signal
import sys
import tarfile
import time
from collections import Counter
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "common"))
sys.path.insert(0, str(HERE))
from eval_val import compute_metrics  # noqa: E402
from nonce import SEED  # noqa: E402
from prepare_data import (check_phase, default_data_dir, default_results_dir, load_items,  # noqa: E402
                          resolve_tag, ts_utc)
from prompt import LABELS, MAX_TEXT, SYSTEM_PROMPT, build_messages  # noqa: E402

BASE_MODEL = "Qwen/Qwen3-4B-Instruct-2507"
END_TOKEN = "<|im_end|>"
TRAIN_LOG_COLS = ["tag", "ts_utc", "step", "epoch", "train_loss", "lr", "gpu_mem_mb"]
VAL_LOG_COLS = ["tag", "ts_utc", "epoch", "step", "val_loss", "val_metric"]
DETAIL_COLS = ["step", "epoch", "train_loss_weighted", "grad_norm", "answer_tokens", "padded_tokens", "step_s",
               "planned_steps"]
TARGET_MODULES = ["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"]


def log(msg: str) -> None:
    print(f"[train {ts_utc()}] {msg}", file=sys.stderr, flush=True)


# ====================================================================== pure helpers (unit-tested, no torch)
def answer_text(label: str) -> str:
    """The reply the model must generate (parsed by ai/common/answer.py)."""
    return json.dumps({"label": label}, ensure_ascii=False)          # {"label": "neg"}


def class_weights(labels: list[str], cap: float = 4.0) -> dict[str, float]:
    """Inverse frequency from the given (train) labels, max/min ≤ cap, weighted mean over the samples = 1."""
    if cap < 1:
        raise ValueError("cap must be ≥ 1")
    cnt = Counter(labels)
    present = [c for c in LABELS if cnt[c] > 0]
    if not present:
        raise ValueError("no labels")
    inv = {c: 1.0 / cnt[c] for c in present}
    lo = min(inv.values())
    rel = {c: min(inv[c] / lo, cap) for c in present}
    norm = sum(cnt[c] * rel[c] for c in present) / len(labels)
    out = {c: rel[c] / norm for c in present}
    for c in LABELS:                                   # a class absent from train never occurs in its loss
        out.setdefault(c, 0.0)
    return out


def length_grouped_batches(lengths: list[int], batch: int, seed: int, mega: int = 50,
                           longest_first: bool = True) -> list[list[int]]:
    """HF-style group_by_length: shuffle → mega-batches of batch*mega → sort each by length (desc) → cut into
    batches → shuffle the batch order. Every index appears exactly once. The longest batch goes first so an
    out-of-memory shows up at step 1."""
    rng = random.Random(seed)
    idx = list(range(len(lengths)))
    rng.shuffle(idx)
    size = max(1, batch * mega)
    batches: list[list[int]] = []
    for s in range(0, len(idx), size):
        chunk = sorted(idx[s:s + size], key=lambda i: -lengths[i])
        batches += [chunk[j:j + batch] for j in range(0, len(chunk), batch)]
    rng.shuffle(batches)
    if longest_first and batches:
        k = max(range(len(batches)), key=lambda b: (max(lengths[i] for i in batches[b]), len(batches[b])))
        batches.insert(0, batches.pop(k))
    return batches


def padded_tokens(batch: list[int], lengths: list[int]) -> int:
    return len(batch) * max(lengths[i] for i in batch)


def lr_factor(step: int, warmup: int, total: int) -> float:
    """Multiplier of the base lr for optimizer step `step` (0-based): linear warmup, then cosine to 0 at `total`."""
    if warmup > 0 and step < warmup:
        return (step + 1) / warmup
    if total <= warmup:
        return 1.0
    p = min(1.0, (step - warmup) / max(1, total - warmup))
    return 0.5 * (1.0 + math.cos(math.pi * p))


def plan_steps(done: int, costs: list[float], epoch_end_after: set[int], avail_s: float, eval_s: float,
               max_total: int) -> int:
    """How many optimizer steps in total fit in `avail_s` seconds from now.

    done: steps already made · costs[i]: predicted seconds of step done+i+1 · epoch_end_after: global step
    numbers after which a validation (eval_s) runs · the last step is always followed by a validation."""
    t = 0.0
    n = done
    for i, c in enumerate(costs):
        s = done + i + 1
        if s > max_total:
            break
        t += c
        if t + eval_s > avail_s:                 # stopping after step s costs one validation (epoch end or partial)
            break
        n = s
        if s in epoch_end_after:                 # going on past an epoch end: that validation was spent
            t += eval_s
    return n


def better(cand: tuple[float, float], best: tuple[float, float] | None) -> bool:
    """(macro_f1, val_loss): higher macro_f1 wins, tie → lower val_loss. Validation only."""
    if best is None:
        return True
    if cand[0] != best[0]:
        return cand[0] > best[0]
    return cand[1] < best[1]


def candidate_split(cands: dict[str, list[int]]) -> tuple[int, dict[str, int] | None]:
    """Common prefix length k of the 4 answer token lists and, when the token at k differs for every label,
    {label: token id at k} (fast path: one softmax position decides). Else None (score whole answers)."""
    seqs = list(cands.values())
    k = 0
    while all(len(s) > k for s in seqs) and len({s[k] for s in seqs}) == 1:
        k += 1
    if all(len(s) > k for s in seqs) and len({s[k] for s in seqs}) == len(seqs):
        return k, {lab: cands[lab][k] for lab in cands}
    return k, None


def build_example(tok, text: str, label: str, max_len: int) -> dict:
    """Token ids of prompt + answer. `labels` (-100 = no loss) covers only the answer + <|im_end|>.
    Prompt tokens = tokenizer(chat template with generation prompt) exactly as vLLM builds it. A prompt
    that would not fit max_len is cut further (characters) — reported via `cut`."""
    comp = tok(answer_text(label) + END_TOKEN, add_special_tokens=False)["input_ids"]
    cut = 0
    while True:
        prompt = tok.apply_chat_template(build_messages(text), tokenize=False, add_generation_prompt=True)
        p_ids = tok(prompt, add_special_tokens=False)["input_ids"]
        if len(p_ids) + len(comp) <= max_len or len(text) <= 1:
            break
        text = text[: max(1, int(len(text) * 0.9))]
        cut += 1
    ids = p_ids + comp
    return {"input_ids": ids, "labels": [-100] * len(p_ids) + comp, "prompt_len": len(p_ids),
            "label": label, "cut": cut}


def sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with Path(p).open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def deterministic_tar_gz(src_dir: Path, dst: Path, arcname: str = "adapter") -> None:
    """tar.gz with sorted names, mtime 0, uid/gid 0 → the same adapter gives the same sha256."""
    tmp = Path(str(dst) + ".tmp")
    with tmp.open("wb") as raw, gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0) as gz, \
            tarfile.open(fileobj=gz, mode="w", format=tarfile.PAX_FORMAT) as tar:
        for p in sorted(Path(src_dir).rglob("*")):
            if not p.is_file():
                continue
            info = tarfile.TarInfo(f"{arcname}/{p.relative_to(src_dir).as_posix()}")
            info.size, info.mtime, info.mode = p.stat().st_size, 0, 0o644
            info.uid = info.gid = 0
            info.uname = info.gname = ""
            with p.open("rb") as f:
                tar.addfile(info, f)
    tmp.replace(dst)


class CsvLog:
    """CSV with a fixed header, flushed after every row (the recorder hashes the file while it grows)."""

    def __init__(self, path: Path, cols: list[str]):
        self.f = Path(path).open("w", newline="", encoding="utf-8")
        self.w = csv.writer(self.f)
        self.w.writerow(cols)
        self.f.flush()

    def row(self, values: list) -> None:
        self.w.writerow(values)
        self.f.flush()

    def close(self) -> None:
        self.f.close()


def write_json(path: Path, obj: dict) -> None:
    tmp = Path(str(path) + ".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(path)


# ====================================================================== curves.png
def plot_curves(out: Path, tag: str, best_epoch: int | None, title: str) -> None:
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    surface, ink, ink2, grid = "#fcfcfb", "#0b0b0b", "#52514e", "#e4e3df"
    c_train, c_val = "#2a78d6", "#eb6834"                     # categorical slot 1 · 2 (validated, light)
    with (out / "train-log.csv").open(encoding="utf-8") as f:
        tl = list(csv.DictReader(f))
    with (out / "val-log.csv").open(encoding="utf-8") as f:
        vl = list(csv.DictReader(f))
    steps = [int(r["step"]) for r in tl]
    tloss = [float(r["train_loss"]) for r in tl]
    ep_of = [int(r["epoch"]) for r in tl]
    epochs = [int(r["epoch"]) for r in vl]
    vloss = [float(r["val_loss"]) for r in vl]
    vf1 = [float(r["val_metric"]) for r in vl]
    ep_mean = []
    for e in epochs:
        xs = [x for x, ee in zip(tloss, ep_of) if ee == e]
        ep_mean.append(sum(xs) / len(xs) if xs else float("nan"))

    plt.rcParams.update({"font.size": 10, "axes.edgecolor": grid, "axes.labelcolor": ink2, "xtick.color": ink2,
                         "ytick.color": ink2, "axes.titlecolor": ink, "axes.titlesize": 11})
    fig, ax = plt.subplots(1, 3, figsize=(15, 4.4), facecolor=surface)
    for a in ax:
        a.set_facecolor(surface)
        a.grid(True, color=grid, linewidth=0.8)
        a.spines[["top", "right"]].set_visible(False)

    a = ax[0]
    a.plot(steps, tloss, color=c_train, linewidth=1, alpha=0.3)
    if len(tloss) >= 5:
        k = max(5, len(tloss) // 50)
        sm = [sum(tloss[max(0, i - k + 1):i + 1]) / len(tloss[max(0, i - k + 1):i + 1]) for i in range(len(tloss))]
        a.plot(steps, sm, color=c_train, linewidth=2)
    a.set_title("Train loss per optimizer step (unweighted)")
    a.set_xlabel("step")
    a.set_ylabel("cross-entropy (answer tokens)")

    a = ax[1]
    a.plot(epochs, ep_mean, color=c_train, linewidth=2, marker="o", markersize=6, label="train (epoch mean)")
    a.plot(epochs, vloss, color=c_val, linewidth=2, marker="o", markersize=6, label="validation")
    if epochs:
        a.annotate("train", (epochs[-1], ep_mean[-1]), xytext=(8, 0), textcoords="offset points", color=ink2,
                   va="center")
        a.annotate("val", (epochs[-1], vloss[-1]), xytext=(8, 0), textcoords="offset points", color=ink2,
                   va="center")
        a.set_xticks(epochs)
    a.legend(frameon=False, labelcolor=ink2, loc="upper right")
    a.set_title("Loss per epoch (unweighted)")
    a.set_xlabel("epoch")
    a.set_ylabel("cross-entropy (answer tokens)")

    a = ax[2]
    a.plot(epochs, vf1, color=c_train, linewidth=2, marker="o", markersize=6)
    if best_epoch in epochs:
        y = vf1[epochs.index(best_epoch)]
        a.axvline(best_epoch, color=ink2, linewidth=0.8, linestyle="--")
        a.annotate(f"selected (epoch {best_epoch})\nmacro_f1 {y:.3f}", (best_epoch, y), xytext=(6, -30),
                   textcoords="offset points", color=ink, fontsize=9)
    if epochs:
        a.set_xticks(epochs)
    a.set_title("Validation macro_f1 per epoch")
    a.set_xlabel("epoch")
    a.set_ylabel("macro_f1 (4 labels)")
    a.set_ylim(0, 1)

    fig.suptitle(f"{tag} · {title}", color=ink, fontsize=12)
    fig.tight_layout()
    fig.savefig(out / "curves.png", dpi=110, facecolor=surface)
    plt.close(fig)


# ====================================================================== GPU part
class Run:
    """Everything that needs torch. Kept in one place so the module imports without torch."""

    def __init__(self, args, tag: str, t0: float):
        self.args, self.tag, self.t0 = args, tag, t0
        self.deadline = t0 + args.max_minutes * 60.0
        self.stop_reason: str | None = None
        self.stop_requested = False

    # ---------------------------------------------------------------- setup
    def load(self, train_items: list[dict], val_items: list[dict]) -> None:
        import numpy as np
        import torch
        import transformers
        from peft import LoraConfig, get_peft_model, prepare_model_for_kbit_training
        from transformers import AutoModelForCausalLM, AutoTokenizer, BitsAndBytesConfig

        a = self.args
        self.torch = torch
        random.seed(SEED)
        np.random.seed(SEED % 2**32)
        torch.manual_seed(SEED)
        torch.cuda.manual_seed_all(SEED)
        transformers.set_seed(SEED)
        if not torch.cuda.is_available():
            sys.exit("ERROR: torch.cuda.is_available() is False (vastai/pytorch image on GeForce? CUDA Error 804)")
        self.dev = torch.device("cuda", 0)
        free, total = torch.cuda.mem_get_info(0)
        if free < self.args.min_free_gb * 2**30:
            sys.exit(f"ERROR: GPU 0 has only {free / 2**30:.1f} of {total / 2**30:.1f} GB free · a stale "
                     "VLLM::EngineCore? (ai/serve/cluster.sh stop · nvidia-smi)")
        self.versions = {"torch": torch.__version__, "transformers": transformers.__version__}
        try:
            import peft
            import bitsandbytes
            self.versions.update(peft=peft.__version__, bitsandbytes=bitsandbytes.__version__)
        except Exception:  # noqa: BLE001
            pass
        self.gpu_name = torch.cuda.get_device_name(0)

        tok = AutoTokenizer.from_pretrained(a.model)
        if tok.pad_token_id is None:
            tok.pad_token = tok.eos_token
        if tok.convert_tokens_to_ids(END_TOKEN) in (None, tok.unk_token_id):
            sys.exit(f"ERROR: tokenizer of {a.model} has no {END_TOKEN}")
        self.tok = tok

        t = time.time()
        self.train_ex = [build_example(tok, it["text"], it["label"], a.max_len) for it in train_items]
        self.val_ex = [build_example(tok, it["text"], it["label"], a.max_len) for it in val_items]
        self.train_len = [len(e["input_ids"]) for e in self.train_ex]
        self.val_len = [len(e["input_ids"]) for e in self.val_ex]
        n_cut = sum(e["cut"] > 0 for e in self.train_ex + self.val_ex)
        log(f"tokenized train {len(self.train_ex)} · val {len(self.val_ex)} in {time.time() - t:.1f} s · "
            f"max len {max(self.train_len + self.val_len)} tokens · cut to fit --max-len: {n_cut}")
        self.n_cut = n_cut

        cands = {lab: tok(answer_text(lab) + END_TOKEN, add_special_tokens=False)["input_ids"] for lab in LABELS}
        self.cand_k, self.cand_first = candidate_split(cands)
        self.cands = cands
        log(f"answer tokens: {cands} · label position k={self.cand_k} · "
            f"{'fast path (1 position)' if self.cand_first else 'slow path (score whole answers)'}")

        bnb = BitsAndBytesConfig(load_in_4bit=True, bnb_4bit_quant_type="nf4", bnb_4bit_use_double_quant=True,
                                 bnb_4bit_compute_dtype=torch.bfloat16)
        major_minor = tuple(int(x) for x in transformers.__version__.split(".")[:2])
        dtype_kw = "dtype" if major_minor >= (4, 56) else "torch_dtype"
        t = time.time()
        model = AutoModelForCausalLM.from_pretrained(a.model, quantization_config=bnb, device_map={"": 0},
                                                     attn_implementation="sdpa", **{dtype_kw: torch.bfloat16})
        model.config.use_cache = False
        model = prepare_model_for_kbit_training(model, use_gradient_checkpointing=not a.no_grad_ckpt,
                                                gradient_checkpointing_kwargs={"use_reentrant": False})
        self.lora = LoraConfig(r=a.rank, lora_alpha=a.alpha, lora_dropout=a.dropout, bias="none",
                               task_type="CAUSAL_LM", target_modules=TARGET_MODULES)
        model = get_peft_model(model, self.lora)
        n_tr = sum(p.numel() for p in model.parameters() if p.requires_grad)
        n_all = sum(p.numel() for p in model.parameters())
        log(f"model {a.model} (4-bit NF4) loaded in {time.time() - t:.0f} s · trainable {n_tr:,} / {n_all:,} · "
            f"GPU {self.gpu_name}")
        self.model = model
        self.trainable = n_tr
        inner = model.get_base_model()                       # *ForCausalLM with LoRA layers injected
        self.backbone, self.lm_head = inner.model, inner.lm_head

    # ---------------------------------------------------------------- forward on answer positions only
    def collate(self, exs: list[dict]):
        torch = self.torch
        n = max(len(e["input_ids"]) for e in exs)
        pad = self.tok.pad_token_id
        ids = torch.full((len(exs), n), pad, dtype=torch.long)
        lab = torch.full((len(exs), n), -100, dtype=torch.long)
        att = torch.zeros((len(exs), n), dtype=torch.long)
        for k, e in enumerate(exs):
            L = len(e["input_ids"])
            ids[k, :L] = torch.tensor(e["input_ids"])
            lab[k, :L] = torch.tensor(e["labels"])
            att[k, :L] = 1
        cls = torch.tensor([LABELS.index(e["label"]) for e in exs], dtype=torch.long)
        return ids.to(self.dev), lab.to(self.dev), att.to(self.dev), cls.to(self.dev)

    def answer_logits(self, ids, lab, att):
        """Logits (float32) at every position that predicts an answer token. Returns (logits, row, pos, target)."""
        torch = self.torch
        pos_ids = (att.cumsum(-1) - 1).clamp(min=0)
        with torch.autocast("cuda", dtype=torch.bfloat16):
            hidden = self.backbone(input_ids=ids, attention_mask=att, position_ids=pos_ids,
                                   use_cache=False).last_hidden_state
            sel = lab[:, 1:] != -100
            row, pos = sel.nonzero(as_tuple=True)
            h = hidden[row, pos]
            logits = self.lm_head(h.to(self.lm_head.weight.dtype)).float()
        return logits, row, pos, lab[row, pos + 1]

    # ---------------------------------------------------------------- validation
    def evaluate(self, epoch: int, step: int, partial: bool) -> dict:
        torch = self.torch
        F = torch.nn.functional
        t = time.time()
        self.model.eval()
        order_ = sorted(range(len(self.val_ex)), key=lambda i: self.val_len[i])
        ce_sum, n_tok = 0.0, 0
        pred: dict[int, str] = {}
        with torch.no_grad():
            for s in range(0, len(order_), self.args.eval_batch):
                idx = order_[s:s + self.args.eval_batch]
                exs = [self.val_ex[i] for i in idx]
                ids, lab, att, _ = self.collate(exs)
                logits, row, pos, tgt = self.answer_logits(ids, lab, att)
                ce = F.cross_entropy(logits, tgt, reduction="none")
                ce_sum += float(ce.sum())
                n_tok += int(ce.numel())
                if self.cand_first:
                    # the position that predicts the label token: prompt_len + k - 1
                    want = torch.tensor([e["prompt_len"] + self.cand_k - 1 for e in exs], device=self.dev)
                    hit = pos == want[row]
                    cand_ids = torch.tensor([self.cand_first[lab_] for lab_ in LABELS], device=self.dev)
                    choice = logits[hit][:, cand_ids].argmax(-1).tolist()
                    for r, c in zip(row[hit].tolist(), choice):
                        pred[idx[r]] = LABELS[c]
                else:
                    for r, i in enumerate(idx):
                        pred[i] = self._score_whole(self.val_ex[i])
        self.model.train()
        truth = [e["label"] for e in self.val_ex]
        m = compute_metrics(truth, [pred.get(i) for i in range(len(self.val_ex))])
        conf = {t_: {p_: 0 for p_ in LABELS} for t_ in LABELS}
        for i, t_ in enumerate(truth):
            if pred.get(i):
                conf[t_][pred[i]] += 1
        return {"epoch": epoch, "step": step, "partial": partial, "val_loss": ce_sum / max(1, n_tok),
                "macro_f1": m["macro_f1_raw"], "recall_neg": m["recall_neg_raw"],
                "accuracy_pct": m["accuracy_pct_raw"],
                "f1": {c: round(m["per_class"][c]["f1"], 4) for c in LABELS},
                "confusion_truth_x_pred": conf, "seconds": round(time.time() - t, 1)}

    def _score_whole(self, ex: dict) -> str:
        """Slow path: sum of log-probs of each full answer after the prompt (4 sequences in one batch)."""
        torch = self.torch
        F = torch.nn.functional
        p = ex["input_ids"][: ex["prompt_len"]]
        exs = [{"input_ids": p + self.cands[lab_], "labels": [-100] * len(p) + self.cands[lab_],
                "prompt_len": len(p), "label": lab_} for lab_ in LABELS]
        ids, lab, att, _ = self.collate(exs)
        logits, row, _pos, tgt = self.answer_logits(ids, lab, att)
        lp = -F.cross_entropy(logits, tgt, reduction="none")
        score = torch.zeros(len(LABELS), device=self.dev).index_add_(0, row, lp)
        return LABELS[int(score.argmax())]

    # ---------------------------------------------------------------- save
    def save_adapter(self, dst: Path) -> None:
        tmp = dst.parent / (dst.name + ".tmp")
        if tmp.exists():
            shutil.rmtree(tmp)
        self.model.save_pretrained(str(tmp))
        old = dst.parent / (dst.name + ".old")
        if dst.exists():
            if old.exists():
                shutil.rmtree(old)
            dst.rename(old)
        tmp.rename(dst)
        if old.exists():
            shutil.rmtree(old)

    # ---------------------------------------------------------------- training loop
    def train(self, out: Path, wdir: Path, weights: dict[str, float]) -> dict:
        torch = self.torch
        F = torch.nn.functional
        a = self.args
        params = [p for p in self.model.parameters() if p.requires_grad]
        opt = torch.optim.AdamW(params, lr=a.lr, weight_decay=a.weight_decay, betas=(0.9, 0.999))
        w_cls = torch.tensor([weights[c] for c in LABELS], device=self.dev, dtype=torch.float32)

        # every epoch's batch order is known up front → exact padded-token cost of every planned step
        epoch_batches = [length_grouped_batches(self.train_len, a.batch, SEED + e, longest_first=(e == 0))
                         for e in range(a.epochs)]
        steps_per_epoch = [math.ceil(len(b) / a.grad_accum) for b in epoch_batches]
        step_tokens: list[int] = []
        epoch_end_after: set[int] = set()
        for b in epoch_batches:
            for s in range(0, len(b), a.grad_accum):
                step_tokens.append(sum(padded_tokens(mb, self.train_len) for mb in b[s:s + a.grad_accum]))
            epoch_end_after.add(len(step_tokens))
        max_total = len(step_tokens)
        self.planned_total = max_total
        sched = torch.optim.lr_scheduler.LambdaLR(
            opt, lambda s: lr_factor(s, a.warmup_steps, self.planned_total))

        tl = CsvLog(out / "train-log.csv", TRAIN_LOG_COLS)
        vl = CsvLog(out / "val-log.csv", VAL_LOG_COLS)
        dl = CsvLog(out / "train-detail.csv", DETAIL_COLS)
        vm = (out / "val-metrics.jsonl").open("w", encoding="utf-8")

        eval_s = a.eval_estimate_s                                 # replaced by the measured value
        sec_per_tok: float | None = None
        step = 0
        evals: list[dict] = []
        best: tuple[float, float] | None = None
        best_info: dict | None = None
        t_train = time.time()
        epoch_steps_done = 0
        self.model.train()
        try:
            for e, batches in enumerate(epoch_batches, start=1):
                epoch_steps_done = 0
                for s in range(steps_per_epoch[e - 1]):
                    # ---- stop rules: plan reached · time guard · signal
                    left = self.deadline - time.time() - a.reserve_s
                    guess = (sec_per_tok or 0.0) * step_tokens[step] * 1.5
                    if step >= self.planned_total:
                        self.stop_reason = self.stop_reason or f"step plan reached ({self.planned_total})"
                    elif sec_per_tok is not None and guess + eval_s > left:
                        self.stop_reason = f"time guard before step {step + 1}: {left:.0f} s left"
                    elif self.stop_requested:
                        self.stop_reason = "signal"
                    if self.stop_reason:
                        break
                    ts = time.time()
                    mbs = batches[s * a.grad_accum:(s + 1) * a.grad_accum]
                    exs_all = [[self.train_ex[i] for i in mb] for mb in mbs]
                    # total answer-token weight of the whole optimizer step (exact weighted mean over accum)
                    tot_w = sum(weights[ex["label"]] * sum(1 for x in ex["labels"] if x != -100)
                                for exs in exs_all for ex in exs)
                    ce_sum, n_tok, wl = 0.0, 0, 0.0
                    for exs in exs_all:
                        ids, lab, att, cls = self.collate(exs)
                        logits, row, _pos, tgt = self.answer_logits(ids, lab, att)
                        ce = F.cross_entropy(logits, tgt, reduction="none")
                        loss = (ce * w_cls[cls[row]]).sum() / tot_w
                        loss.backward()
                        ce_sum += float(ce.detach().sum())
                        n_tok += int(ce.numel())
                        wl += float(loss.detach())
                    gn = float(torch.nn.utils.clip_grad_norm_(params, a.max_grad_norm))
                    lr_now = opt.param_groups[0]["lr"]
                    opt.step()
                    sched.step()
                    opt.zero_grad(set_to_none=True)
                    step += 1
                    epoch_steps_done += 1
                    dt_s = time.time() - ts
                    mem = int(round(torch.cuda.memory_reserved(0) / 2**20))
                    tl.row([self.tag, ts_utc(), step, e, f"{ce_sum / max(1, n_tok):.6f}", f"{lr_now:.8g}", mem])
                    dl.row([step, e, f"{wl:.6f}", f"{gn:.4f}", n_tok, step_tokens[step - 1], f"{dt_s:.3f}",
                            self.planned_total])
                    if step > 3:                                  # skip warm-up kernels / allocator growth
                        r = dt_s / step_tokens[step - 1]
                        sec_per_tok = r if sec_per_tok is None else 0.9 * sec_per_tok + 0.1 * r
                    if sec_per_tok is not None and (step % 25 == 0 or step == 10):
                        self._replan(step, step_tokens, epoch_end_after, sec_per_tok, eval_s, max_total)
                    if step % 50 == 0 or step == 1:
                        log(f"epoch {e} step {step}/{self.planned_total} · loss {ce_sum / max(1, n_tok):.4f} · "
                            f"lr {lr_now:.3g} · {dt_s:.2f} s/step · {mem} MB · "
                            f"{(time.time() - self.t0) / 60:.1f}/{a.max_minutes} min")
                # ---- validation: end of epoch, or the partial epoch where training stopped
                if epoch_steps_done == 0:
                    break
                partial = epoch_steps_done < steps_per_epoch[e - 1]
                ev = self.evaluate(e, step, partial)
                eval_s = max(ev["seconds"], 1.0)
                evals.append(ev)
                vl.row([self.tag, ts_utc(), e, step, f"{ev['val_loss']:.6f}", f"{ev['macro_f1']:.6f}"])
                vm.write(json.dumps(ev, ensure_ascii=False) + "\n")
                vm.flush()
                mark = ""
                if better((ev["macro_f1"], ev["val_loss"]), best):
                    best = (ev["macro_f1"], ev["val_loss"])
                    self.save_adapter(wdir / "adapter")
                    best_info = {"epoch": e, "step": step, "partial": partial, "macro_f1": ev["macro_f1"],
                                 "val_loss": ev["val_loss"]}
                    mark = " · new best → weights/adapter"
                log(f"VAL epoch {e}{' (partial)' if partial else ''} step {step} · val_loss {ev['val_loss']:.4f} · "
                    f"macro_f1 {ev['macro_f1']:.4f} · acc {ev['accuracy_pct']:.1f} · {ev['seconds']:.0f} s{mark}")
                if self.stop_reason or partial:
                    break
                if sec_per_tok is not None:
                    self._replan(step, step_tokens, epoch_end_after, sec_per_tok, eval_s, max_total)
        finally:
            tl.close()
            vl.close()
            dl.close()
            vm.close()
        if not self.stop_reason:
            self.stop_reason = "all planned epochs done"
        return {"steps": step, "max_total": max_total, "planned_total": self.planned_total, "evals": evals,
                "best": best_info, "train_loop_s": time.time() - t_train, "steps_per_epoch": steps_per_epoch,
                "sec_per_padded_token": sec_per_tok,
                "peak_mem_mb": int(round(torch.cuda.max_memory_reserved(0) / 2**20))}

    def _replan(self, step, step_tokens, epoch_end_after, sec_per_tok, eval_s, max_total) -> None:
        avail = self.deadline - time.time() - self.args.reserve_s
        costs = [t * sec_per_tok for t in step_tokens[step:]]
        new = plan_steps(step, costs, epoch_end_after, avail, eval_s, max_total)
        if new != self.planned_total:
            log(f"plan: {self.planned_total} → {new} steps (≈{sec_per_tok * 1e3:.3f} ms per padded token, "
                f"validation ≈{eval_s:.0f} s, {avail / 60:.1f} min left)")
            self.planned_total = new


# ====================================================================== main
def parse_args(argv: list[str] | None = None):
    res = default_results_dir() / "train"
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", type=Path, default=None, help=f"results folder (default {res}; --smoke: train-smoke)")
    ap.add_argument("--data-dir", type=Path, default=default_data_dir())
    ap.add_argument("--split", type=Path, default=None, help="split.json (default <results>/train/split.json)")
    ap.add_argument("--model", default=BASE_MODEL)
    ap.add_argument("--epochs", type=int, default=3)
    ap.add_argument("--rank", type=int, default=16, help="LoRA r (≤ 16: vLLM --max-lora-rank 16)")
    ap.add_argument("--alpha", type=int, default=32)
    ap.add_argument("--dropout", type=float, default=0.05)
    ap.add_argument("--batch", type=int, default=16, help="examples per micro-batch")
    ap.add_argument("--grad-accum", type=int, default=1)
    ap.add_argument("--lr", type=float, default=2e-4)
    ap.add_argument("--warmup-steps", type=int, default=30)
    ap.add_argument("--weight-decay", type=float, default=0.0)
    ap.add_argument("--max-grad-norm", type=float, default=1.0)
    ap.add_argument("--max-weight", type=float, default=4.0, help="class weight cap (max/min)")
    ap.add_argument("--no-class-weight", action="store_true")
    ap.add_argument("--max-len", type=int, default=1024, help="tokens of prompt + answer")
    ap.add_argument("--eval-batch", type=int, default=32)
    ap.add_argument("--max-minutes", type=float, default=45.0, help="whole script, from start to files written")
    ap.add_argument("--reserve-s", type=float, default=90.0, help="kept for tar.gz / json / png at the end")
    ap.add_argument("--eval-estimate-s", type=float, default=120.0, help="validation time before it is measured")
    ap.add_argument("--min-free-gb", type=float, default=16.0, help="refuse to start with less free GPU memory")
    ap.add_argument("--no-grad-ckpt", action="store_true", help="faster but needs much more memory")
    ap.add_argument("--smoke", action="store_true", help="64 train / 32 val · 2 epochs · batch 8 · ≤ 15 min")
    ap.add_argument("--tag", default=None)
    ap.add_argument("--overwrite", action="store_true", help="allow replacing an existing train-log.csv")
    a = ap.parse_args(argv)
    if a.smoke:
        a.epochs = min(a.epochs, 2)
        a.batch = min(a.batch, 8)
        a.warmup_steps = min(a.warmup_steps, 2)
        a.max_minutes = min(a.max_minutes, 15.0)
    a.split = a.split or res / "split.json"
    a.out = a.out or (res.parent / "train-smoke" if a.smoke else res)
    return a


def check_args(a) -> None:
    errs = []
    if not 1 <= a.rank <= 16:
        errs.append("--rank must be 1..16 (cluster.sh refuses r > 16)")
    if a.batch < 1 or a.grad_accum < 1 or a.epochs < 1:
        errs.append("--batch, --grad-accum, --epochs must be ≥ 1")
    if a.max_minutes <= 0 or a.max_minutes > 58:
        errs.append("--max-minutes must be in (0, 58] (phase train ≤ 60 min, K5)")
    if a.max_weight < 1:
        errs.append("--max-weight must be ≥ 1")
    if os.environ.get("HF_HUB_OFFLINE") == "1":
        errs.append("unset HF_HUB_OFFLINE (transformers 5 + vLLM venv note in README)")
    if errs:
        sys.exit("ERROR: " + " · ".join(errs))


def smoke_subset(items: list[dict], n: int, seed: int) -> list[dict]:
    keep = sorted(random.Random(seed).sample(range(len(items)), min(n, len(items))))
    return [items[i] for i in keep]


def main(argv: list[str] | None = None) -> None:
    t0 = time.time()
    a = parse_args(argv)
    check_args(a)
    tag = resolve_tag(a.tag)
    check_phase("train")
    out = a.out
    out.mkdir(parents=True, exist_ok=True)
    if (out / "train-log.csv").exists() and not a.overwrite:
        sys.exit(f"ERROR: {out / 'train-log.csv'} exists · add --overwrite to train again")
    wdir = out / "weights"
    wdir.mkdir(parents=True, exist_ok=True)
    for p in (wdir / "adapter", wdir / "adapter.tmp", wdir / "adapter.old"):
        if p.exists():
            shutil.rmtree(p)
    (wdir / "adapter.tar.gz").unlink(missing_ok=True)

    train_items = load_items(a.data_dir, a.split, "train")
    val_items = load_items(a.data_dir, a.split, "val")
    if a.smoke:
        train_items, val_items = smoke_subset(train_items, 64, SEED), smoke_subset(val_items, 32, SEED + 1)
    labels = [it["label"] for it in train_items]
    weights = ({c: 1.0 for c in LABELS} if a.no_class_weight else class_weights(labels, a.max_weight))
    log(f"tag {tag} · SEED {SEED} · train {len(train_items)} {dict(Counter(labels))} · val {len(val_items)} · "
        f"class weights {({k: round(v, 3) for k, v in weights.items()})}{' · SMOKE' if a.smoke else ''}")

    split_sha = hashlib.sha256(Path(a.split).read_bytes()).hexdigest() if Path(a.split).exists() else None
    config = {
        "tag": tag, "base_model": a.model, "method": "qlora", "seed": SEED, "epochs": a.epochs,
        "batch_size": a.batch * a.grad_accum, "micro_batch_size": a.batch, "grad_accum": a.grad_accum,
        "learning_rate": a.lr, "lora_rank": a.rank, "lora_alpha": a.alpha, "lora_dropout": a.dropout,
        "target_modules": TARGET_MODULES, "gpus": 1, "selected_checkpoint": None,
        "quantization": "4-bit NF4, double quant, bf16 compute", "optimizer": "AdamW",
        "weight_decay": a.weight_decay, "max_grad_norm": a.max_grad_norm,
        "lr_schedule": f"linear warmup {a.warmup_steps} steps (warmup_steps) then cosine to 0 at the planned last step",
        "warmup_steps": a.warmup_steps, "loss": "cross-entropy on answer tokens only ({\"label\": ...}<|im_end|>)",
        "class_weight": None if a.no_class_weight else {
            "rule": f"inverse train frequency, max/min ≤ {a.max_weight}, weighted mean over train = 1",
            "weights": {k: round(v, 6) for k, v in weights.items()}},
        "logged_losses": "train_loss (train-log.csv) and val_loss are unweighted token means",
        "group_by_length": True, "max_text_chars": MAX_TEXT, "max_len_tokens": a.max_len,
        "gradient_checkpointing": not a.no_grad_ckpt,
        "selection": "best validation macro_f1 (label = argmax of the 4 answer-label logits), tie → lower val_loss",
        "time_budget_min": a.max_minutes, "n_train": len(train_items), "n_val": len(val_items),
        "split_json_sha256": split_sha,
        "system_prompt_sha256": hashlib.sha256(SYSTEM_PROMPT.encode("utf-8")).hexdigest(),
        "smoke": a.smoke, "status": "training", "started_utc": ts_utc(t0),
    }
    write_json(out / "train-config.json", config)

    run = Run(a, tag, t0)

    def on_signal(signum, _frame):
        if run.stop_requested:                                # second signal: stop at once
            raise KeyboardInterrupt
        run.stop_requested = True
        log(f"signal {signum}: stopping after this step (validate + save)")

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)
    try:
        run.load(train_items, val_items)
        config.update({"framework": run.versions, "gpu_name": run.gpu_name, "trainable_params": run.trainable,
                       "texts_cut_to_fit_max_len": run.n_cut})
        write_json(out / "train-config.json", config)
        res = run.train(out, wdir, weights)
    except BaseException as e:
        config.update({"status": "failed", "error": f"{type(e).__name__}: {e}", "finished_utc": ts_utc()})
        write_json(out / "train-config.json", config)
        raise
    t_end_train = time.time()
    best = res["best"]
    if best is None:
        config.update({"status": "failed", "error": "no validation ran (no step fitted in the budget?)",
                       "finished_utc": ts_utc()})
        write_json(out / "train-config.json", config)
        sys.exit("ERROR: no validation ran — no adapter")

    # ---------------------------------------------------------------- assets
    deterministic_tar_gz(wdir / "adapter", wdir / "adapter.tar.gz")
    files = [{"name": "adapter.tar.gz", "sha256": sha256_file(wdir / "adapter.tar.gz"),
              "bytes": (wdir / "adapter.tar.gz").stat().st_size}]
    adapter_files = [{"name": f"adapter/{p.name}", "sha256": sha256_file(p), "bytes": p.stat().st_size}
                     for p in sorted((wdir / "adapter").iterdir()) if p.is_file()]
    steps_ep = res["steps_per_epoch"]
    done, epochs_trained = res["steps"], 0.0
    for n in steps_ep:
        take = min(done, n)
        epochs_trained += take / n
        done -= take
    sel = (f"epoch {best['epoch']}{' (partial)' if best['partial'] else ''} · step {best['step']} · "
           f"validation macro_f1 {best['macro_f1']:.4f} · val_loss {best['val_loss']:.4f} → weights/adapter")
    last = res["evals"][-1]
    config.update({
        "selected_checkpoint": sel, "best_epoch": best["epoch"], "best_step": best["step"],
        "epochs_trained": round(epochs_trained, 3), "train_steps": res["steps"],
        "steps_planned_initially": res["max_total"], "steps_planned_final": res["planned_total"],
        "stop_reason": run.stop_reason, "peak_gpu_mem_mb": res["peak_mem_mb"],
        "validation": [{k: ev[k] for k in ("epoch", "step", "partial", "val_loss", "macro_f1", "recall_neg",
                                           "accuracy_pct", "seconds")} for ev in res["evals"]],
        "train_loop_seconds": round(res["train_loop_s"], 1), "status": "done", "finished_utc": ts_utc(),
    })
    write_json(out / "train-config.json", config)
    card = {
        "tag": tag, "base_model": a.model, "train_seconds": round(t_end_train - t0, 1),
        "best_epoch": best["epoch"], "files": files,
        "adapter_files": adapter_files, "method": "qlora", "lora_rank": a.rank, "seed": SEED,
        "served_as": "vLLM --lora-modules voc=<results>/train/weights/adapter (model \"voc\"; Baseline = \"base\")",
        "val_selected": {"macro_f1": round(best["macro_f1"], 4), "val_loss": round(best["val_loss"], 4),
                         "epoch": best["epoch"], "step": best["step"]},
        "val_last": {"macro_f1": round(last["macro_f1"], 4), "val_loss": round(last["val_loss"], 4),
                     "epoch": last["epoch"], "step": last["step"]},
        "note": "validation macro_f1 here = argmax of the 4 label logits (teacher forcing); "
                "eval_val.py measures the served model through NGINX → val_predictions.jsonl",
        "ts_utc": ts_utc(),
    }
    write_json(out / "model-card.json", card)
    try:
        plot_curves(out, tag, best["epoch"], f"QLoRA {a.model.split('/')[-1]} r={a.rank} · wisesight_sentiment 8k")
    except Exception as e:  # noqa: BLE001 — a failed plot must not lose the training results
        log(f"WARNING: curves.png failed: {e}")
    total = time.time() - t0
    log(f"done in {total / 60:.1f} min (budget {a.max_minutes}) · {run.stop_reason} · selected {sel} · "
        f"adapter.tar.gz {files[0]['bytes'] / 2**20:.1f} MB")
    if total > a.max_minutes * 60:
        log("WARNING: over --max-minutes")


if __name__ == "__main__":
    main()
