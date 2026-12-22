#!/usr/bin/env python3
"""VoiceOfCustomer · B09 · M1 — prepare train 8,000 / validation 800 from pythainlp/wisesight_sentiment

    echo setup > ~/hw/PHASE
    /root/hw/venv-train/bin/python ai/train/prepare_data.py [--hidden-dir ~/hidden_eval]

What it does (problem 02 §2 · README "ค่าที่ได้จาก nonce" · K6)
  1. Downloads ONLY the train and validation parquet files of the dataset (the test split is never
     downloaded, opened or read).
  2. Checks the split sizes (train 21,628 · validation 2,404) and picks the rows with
        sorted(random.Random(SEED).sample(range(21628), 8000))      # train
        sorted(random.Random(SEED).sample(range(2404), 800))        # validation
     SEED = int(sha256(NONCE)[:8], 16) from ai/common/nonce.py (row numbers start at 0).
  3. Text used for training / evaluation = text.strip() cut to the first 500 characters (code points).
  4. Writes
        <data-dir>/train.jsonl · val.jsonl      {"id","row","label","text"} (input of train.py / eval_val.py)
        <out>/split.json                         {"seed", ..., "train":[{"id","row","sha256"}], "val":[...]}
                                                  sha256 = sha256 of the UTF-8 text after stripping (before the cut)
        <out>/DATA-CARD.md                       counts per class, lengths, duplicates
        <out>/prompt.md                          the one system prompt (ai/common/prompt.py) + request format
  5. Duplicates with the hidden evaluation set (when --hidden-dir is given): counted and listed in
     DATA-CARD.md, NOT removed (the split formula is fixed by the problem; K6 decides).

Only the Python standard library is needed at import time (unit tests); pyarrow is imported when reading
the parquet files (it comes with `datasets` in venv-train).
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
import random
import sys
import time
import urllib.request
from collections import Counter
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "common"))
from nonce import NONCE, SEED, STUDENT_TAG  # noqa: E402
from prompt import (LABELS, MAX_TEXT, MAX_TOKENS, SYSTEM_PROMPT,  # noqa: E402
                    build_request, truncate_text)

DATASET = "pythainlp/wisesight_sentiment"
LICENSE = "CC0-1.0"
PARQUET = {  # path inside the dataset repo · the test file is deliberately absent
    "train": "wisesight_sentiment/train-00000-of-00001.parquet",
    "validation": "wisesight_sentiment/validation-00000-of-00001.parquet",
}
SPLIT_SIZE = {"train": 21628, "validation": 2404}
PICK = {"train": 8000, "validation": 800}
ID_PREFIX = {"train": "train", "validation": "val"}
CATEGORY = {0: "pos", 1: "neu", 2: "neg", 3: "q"}       # dataset column `category`
assert tuple(CATEGORY.values()) == LABELS


# ---------------------------------------------------------------- small helpers (used by train.py / eval_val.py)
def default_results_dir() -> Path:
    return Path(os.environ.get("HW_RESULTS", str(Path(os.environ.get("HW_HOME", "/root/hw")) / "results")))


def default_data_dir() -> Path:
    return Path(os.environ.get("HW_DATA", str(Path(os.environ.get("HW_HOME", "/root/hw")) / "data" / "voc")))


def ts_utc(t: float | None = None) -> str:
    """UTC ISO 8601 with milliseconds, e.g. 2026-12-20T08:15:30.123Z"""
    t = time.time() if t is None else t
    ms = int(round(t * 1000))
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(ms // 1000)) + f".{ms % 1000:03d}Z"


def check_phase(expected: str) -> None:
    """Warn (do not stop) when ~/hw/PHASE is not the phase this script belongs to."""
    p = Path(os.environ.get("HW_HOME", "/root/hw")) / "PHASE"
    if p.exists():
        cur = p.read_text(encoding="utf-8").strip()
        if cur != expected:
            print(f"WARNING: {p} = {cur!r}, this script belongs to phase {expected!r} (echo {expected} > {p})",
                  file=sys.stderr, flush=True)


def resolve_tag(tag: str | None = None) -> str:
    tag = (tag or os.environ.get("STUDENT_TAG") or STUDENT_TAG).strip()
    if not tag.endswith("-" + NONCE[:6]):
        sys.exit(f"ERROR: tag {tag!r} does not end with the nonce6 {NONCE[:6]!r} (K2)")
    return tag


def text_sha256(text: str) -> str:
    """sha256 of the UTF-8 text after stripping leading/trailing whitespace (README split.json · K6)."""
    return hashlib.sha256(text.strip().encode("utf-8")).hexdigest()


def clean_text(text: str) -> str:
    """The text the model sees in training and evaluation: stripped, cut to 500 characters."""
    return truncate_text(text.strip(), MAX_TEXT)


def select_rows(n_total: int, n_pick: int, seed: int = SEED) -> list[int]:
    """sorted(random.Random(SEED).sample(range(n_total), n_pick)) — the formula of problem 02 §2."""
    return sorted(random.Random(seed).sample(range(n_total), n_pick))


def make_id(split: str, row: int) -> str:
    return f"{ID_PREFIX[split]}-{row:06d}"


def build_items(split: str, texts: list[str], categories: list[int], rows: list[int]) -> list[dict]:
    items = []
    for r in rows:
        t = texts[r]
        if not isinstance(t, str):
            raise ValueError(f"{split} row {r}: text is not a string")
        c = int(categories[r])
        if c not in CATEGORY:
            raise ValueError(f"{split} row {r}: unknown category {c}")
        items.append({"id": make_id(split, r), "row": r, "label": CATEGORY[c], "text": clean_text(t),
                      "sha256": text_sha256(t), "chars": len(t.strip())})
    return items


def build_split(train: list[dict], val: list[dict], seed: int = SEED, extra: dict | None = None) -> dict:
    out = {
        "tag": STUDENT_TAG, "seed": seed, "dataset": DATASET,
        "formula": {"train": f"sorted(random.Random(SEED).sample(range({SPLIT_SIZE['train']}), {PICK['train']}))",
                    "val": f"sorted(random.Random(SEED).sample(range({SPLIT_SIZE['validation']}), "
                           f"{PICK['validation']}))"},
        "row_base": 0, "sha256_of": "UTF-8 text after stripping leading/trailing whitespace (before the 500 cut)",
        "max_text_chars": MAX_TEXT, "test_split_used": False,
    }
    out.update(extra or {})
    out["train"] = [{"id": it["id"], "row": it["row"], "sha256": it["sha256"]} for it in train]
    out["val"] = [{"id": it["id"], "row": it["row"], "sha256": it["sha256"]} for it in val]
    return out


def verify_split(split: dict, seed: int = SEED) -> None:
    """Raise when split.json is not exactly the formula (sizes, rows, ids)."""
    for key, name in (("train", "train"), ("val", "validation")):
        want = select_rows(SPLIT_SIZE[name], PICK[name], seed)
        got = [e["row"] for e in split[key]]
        if got != want:
            raise ValueError(f"split.json {key}: rows differ from the SEED formula")
        if [e["id"] for e in split[key]] != [make_id(name, r) for r in want]:
            raise ValueError(f"split.json {key}: ids differ from {ID_PREFIX[name]}-NNNNNN")
    if split.get("seed") != seed:
        raise ValueError(f"split.json seed {split.get('seed')} != {seed}")


def read_jsonl(path: Path) -> list[dict]:
    with Path(path).open(encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def write_jsonl(path: Path, rows: list[dict]) -> None:
    tmp = Path(str(path) + ".tmp")
    with tmp.open("w", encoding="utf-8") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
    tmp.replace(path)


def load_items(data_dir: Path, split_json: Path | None, which: str) -> list[dict]:
    """Read <data_dir>/<which>.jsonl and check it against split.json (same ids and sha256, same order)."""
    items = read_jsonl(Path(data_dir) / f"{which}.jsonl")
    if split_json is not None and Path(split_json).exists():
        ref = json.loads(Path(split_json).read_text(encoding="utf-8"))[which]
        if [(e["id"], e["sha256"]) for e in ref] != [(it["id"], it["sha256"]) for it in items]:
            raise SystemExit(f"ERROR: {data_dir}/{which}.jsonl does not match {split_json} (run prepare_data.py again)")
    for it in items:
        if it["label"] not in LABELS:
            raise SystemExit(f"ERROR: {it['id']}: label {it['label']!r}")
        if len(it["text"]) > MAX_TEXT:
            raise SystemExit(f"ERROR: {it['id']}: text longer than {MAX_TEXT}")
    return items


# ---------------------------------------------------------------- hidden evaluation set (duplicates · K6)
def hidden_hashes(hidden_dir: Path | None) -> dict[str, str]:
    """{sha256 -> id} for the hidden set: sha256 of each <id>.txt after stripping, plus the sha256 column of
    manifest.csv (when present, may be a file-bytes hash). Missing dir -> {}."""
    if not hidden_dir:
        return {}
    hidden_dir = Path(hidden_dir)
    if not hidden_dir.is_dir():
        sys.exit(f"ERROR: --hidden-dir {hidden_dir} is not a directory")
    out: dict[str, str] = {}
    for p in sorted(hidden_dir.glob("*.txt")):
        raw = p.read_bytes()
        out[hashlib.sha256(raw).hexdigest()] = p.stem
        text = raw.decode("utf-8-sig", errors="replace")
        out[text_sha256(text)] = p.stem
        out[text_sha256(clean_text(text))] = p.stem
    man = hidden_dir / "manifest.csv"
    if man.exists():
        with man.open(encoding="utf-8") as f:
            for row in csv.DictReader(f):
                if row.get("sha256"):
                    out[row["sha256"].strip().lower()] = row.get("id", "").strip()
    return out


def duplicate_report(train: list[dict], val: list[dict], hidden: dict[str, str]) -> dict:
    """Exact duplicates (sha256 of stripped text, also of the 500-cut text). Nothing is removed."""
    def keys(it):
        return {it["sha256"], text_sha256(it["text"])}

    rep: dict = {}
    for name, items in (("train", train), ("val", val)):
        c = Counter(it["sha256"] for it in items)
        rep[f"{name}_internal_extra_copies"] = sum(n - 1 for n in c.values() if n > 1)
    tr = {it["sha256"] for it in train}
    rep["val_in_train"] = sum(1 for it in val if it["sha256"] in tr)
    rep["hidden_checked"] = bool(hidden)
    for name, items in (("train", train), ("val", val)):
        hits = [{"id": it["id"], "hidden_id": hidden[k]} for it in items for k in sorted(keys(it)) if k in hidden]
        seen, uniq = set(), []
        for h in hits:
            if h["id"] not in seen:
                seen.add(h["id"])
                uniq.append(h)
        rep[f"{name}_in_hidden"] = uniq
    return rep


# ---------------------------------------------------------------- download / read (only train + validation)
def download_parquet(cache: Path, revision: str) -> dict[str, Path]:
    cache.mkdir(parents=True, exist_ok=True)
    paths = {}
    for split, rel in PARQUET.items():
        dst = cache / f"{split}.parquet"
        if not dst.exists() or dst.stat().st_size == 0:
            try:
                from huggingface_hub import hf_hub_download  # type: ignore
                got = hf_hub_download(DATASET, rel, repo_type="dataset", revision=revision)
                dst.write_bytes(Path(got).read_bytes())
            except ImportError:
                url = f"https://huggingface.co/datasets/{DATASET}/resolve/{revision}/{rel}"
                with urllib.request.urlopen(url, timeout=120) as r:   # noqa: S310 (fixed https URL)
                    dst.write_bytes(r.read())
        paths[split] = dst
    return paths


def read_parquet(path: Path) -> tuple[list[str], list[int]]:
    import pyarrow.parquet as pq  # type: ignore
    t = pq.read_table(str(path), columns=["texts", "category"])
    return t.column("texts").to_pylist(), [int(c) for c in t.column("category").to_pylist()]


def resolve_revision(revision: str) -> str:
    """The commit sha of the dataset revision (recorded so the split is reproducible); best effort."""
    try:
        with urllib.request.urlopen(f"https://huggingface.co/api/datasets/{DATASET}/revision/{revision}",
                                    timeout=30) as r:   # noqa: S310
            return json.load(r).get("sha") or revision
    except Exception:  # noqa: BLE001 — offline is fine, the row formula does not depend on it
        return revision


# ---------------------------------------------------------------- DATA-CARD.md · prompt.md
def _pct(n: int, d: int) -> str:
    return f"{100.0 * n / d:.1f}" if d else "NA"


def _lens(items: list[dict]) -> str:
    xs = sorted(it["chars"] for it in items)
    if not xs:
        return "-"
    q = lambda p: xs[min(len(xs) - 1, int(p * (len(xs) - 1) + 0.5))]  # noqa: E731
    return f"min {xs[0]} · median {q(0.5)} · p95 {q(0.95)} · max {xs[-1]}"


def data_card(train: list[dict], val: list[dict], dup: dict, meta: dict) -> str:
    ct, cv = Counter(it["label"] for it in train), Counter(it["label"] for it in val)
    lines = [
        "# DATA-CARD · VoiceOfCustomer (problem 02 · track B)", "",
        f"- tag: `{STUDENT_TAG}` · SEED = int(sha256(NONCE)[:8], 16) = **{SEED}**",
        f"- dataset: [`{DATASET}`](https://huggingface.co/datasets/{DATASET}) · license {LICENSE} · "
        f"revision `{meta['revision']}`",
        f"- source splits: `train` {meta['n_train_split']:,} rows · `validation` {meta['n_val_split']:,} rows · "
        "**`test` not downloaded, not read, not used**",
        f"- train: `sorted(random.Random(SEED).sample(range({SPLIT_SIZE['train']}), {PICK['train']}))` → "
        f"**{len(train):,}** rows · validation: `sorted(random.Random(SEED).sample(range("
        f"{SPLIT_SIZE['validation']}), {PICK['validation']}))` → **{len(val):,}** rows (row numbers start at 0)",
        "- labels: column `category` 0 = `pos` · 1 = `neu` · 2 = `neg` · 3 = `q` (question)",
        f"- text used: stripped, then cut to the first {MAX_TEXT} characters (code points) for training and "
        "evaluation · `split.json` sha256 = UTF-8 text after stripping", "",
        "## Count per class", "",
        "| label | train | train % | validation | validation % |",
        "|---|---:|---:|---:|---:|",
    ]
    for lab in LABELS:
        lines.append(f"| `{lab}` | {ct[lab]:,} | {_pct(ct[lab], len(train))} | {cv[lab]:,} | {_pct(cv[lab], len(val))} |")
    lines += [
        f"| **total** | **{len(train):,}** | 100.0 | **{len(val):,}** | 100.0 |", "",
        "Class imbalance: `q` is rare. train.py uses a class weight in the loss computed from the train counts "
        "only (inverse frequency, capped at 4× the smallest weight); val_loss and the logged train_loss are "
        "unweighted.", "",
        "## Text length (characters after stripping)", "",
        f"- train: {_lens(train)} · longer than {MAX_TEXT}: {sum(it['chars'] > MAX_TEXT for it in train)} (cut)",
        f"- validation: {_lens(val)} · longer than {MAX_TEXT}: {sum(it['chars'] > MAX_TEXT for it in val)} (cut)", "",
        "## Duplicates (exact sha256 · nothing removed)", "",
        f"- extra copies inside train: {dup['train_internal_extra_copies']} · inside validation: "
        f"{dup['val_internal_extra_copies']} · validation texts also in train: {dup['val_in_train']}",
    ]
    if dup["hidden_checked"]:
        lines.append(f"- same text as the hidden evaluation set: train **{len(dup['train_in_hidden'])}** · "
                     f"validation **{len(dup['val_in_hidden'])}** (reported only; the split formula is fixed, "
                     "so these rows were not removed · K6 decides)")
        for h in (dup["train_in_hidden"] + dup["val_in_hidden"])[:50]:
            lines.append(f"  - `{h['id']}` = hidden `{h['hidden_id']}`")
    else:
        lines.append("- hidden evaluation set: not checked yet (run again with `--hidden-dir` after T0)")
    lines += ["", f"Generated by `ai/train/prepare_data.py` at {meta['ts_utc']}.", ""]
    return "\n".join(lines)


def prompt_md() -> str:
    req = build_request("<customer message, stripped, first 500 characters>", model="voc")
    return "\n".join([
        "# prompt.md · VoiceOfCustomer", "",
        "One prompt for everything: training (QLoRA), the Baseline (`model: base`), the trained model "
        "(`model: voc`), validation, the hidden evaluation set and the serving benchmark. "
        "Source of truth: `ai/common/prompt.py` (= `web/lib/prompt.ts`).", "",
        "## System prompt (exact)", "", "```text", SYSTEM_PROMPT, "```", "",
        "## User message", "",
        f"The customer message only: whitespace stripped, cut to the first {MAX_TEXT} characters. "
        "No prefix, no template.", "",
        "## Expected assistant reply (training target)", "", "```json", '{"label": "neg"}', "```", "",
        "## Request body (POST /v1/chat/completions through NGINX :8080)", "",
        "```json", json.dumps(req, ensure_ascii=False, indent=2), "```", "",
        f"`max_tokens` = {MAX_TOKENS} · `temperature` = 0 · confidence = exp(sum of the logprobs of the `label` "
        "value tokens), never printed by the model.", "",
    ])


# ---------------------------------------------------------------- main
def main(argv: list[str] | None = None) -> None:
    res = default_results_dir() / "train"
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", type=Path, default=res, help=f"results folder (default {res})")
    ap.add_argument("--data-dir", type=Path, default=default_data_dir(), help="where train.jsonl / val.jsonl go")
    ap.add_argument("--cache", type=Path, default=None, help="parquet download folder (default <data-dir>/raw)")
    ap.add_argument("--revision", default="main", help="dataset revision on the Hub")
    ap.add_argument("--hidden-dir", type=Path, default=None, help="hidden_eval/ (<id>.txt + manifest.csv) for K6")
    ap.add_argument("--train-parquet", type=Path, default=None, help="local train parquet (skip the download)")
    ap.add_argument("--val-parquet", type=Path, default=None, help="local validation parquet (skip the download)")
    args = ap.parse_args(argv)

    check_phase("setup")
    t0 = time.time()
    args.out.mkdir(parents=True, exist_ok=True)
    args.data_dir.mkdir(parents=True, exist_ok=True)
    if args.train_parquet and args.val_parquet:
        paths = {"train": args.train_parquet, "validation": args.val_parquet}
        revision = "local-file"
    else:
        paths = download_parquet(args.cache or args.data_dir / "raw", args.revision)
        revision = resolve_revision(args.revision)

    data = {}
    for split in ("train", "validation"):
        texts, cats = read_parquet(paths[split])
        if len(texts) != SPLIT_SIZE[split]:
            sys.exit(f"ERROR: {split} has {len(texts)} rows, expected {SPLIT_SIZE[split]}")
        data[split] = (texts, cats)
    train = build_items("train", *data["train"], select_rows(SPLIT_SIZE["train"], PICK["train"]))
    val = build_items("validation", *data["validation"], select_rows(SPLIT_SIZE["validation"], PICK["validation"]))
    dup = duplicate_report(train, val, hidden_hashes(args.hidden_dir))

    keep = ("id", "row", "label", "text", "sha256")
    write_jsonl(args.data_dir / "train.jsonl", [{k: it[k] for k in keep} for it in train])
    write_jsonl(args.data_dir / "val.jsonl", [{k: it[k] for k in keep} for it in val])
    meta = {"revision": revision, "n_train_split": len(data["train"][0]), "n_val_split": len(data["validation"][0]),
            "ts_utc": ts_utc()}
    split = build_split(train, val, extra={"dataset_revision": revision,
                                           "counts": {"train": dict(Counter(it["label"] for it in train)),
                                                      "val": dict(Counter(it["label"] for it in val))}})
    verify_split(split)
    (args.out / "split.json").write_text(json.dumps(split, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    (args.out / "DATA-CARD.md").write_text(data_card(train, val, dup, meta), encoding="utf-8")
    (args.out / "prompt.md").write_text(prompt_md(), encoding="utf-8")

    n_hidden = len(dup["train_in_hidden"]) + len(dup["val_in_hidden"])
    print(f"train {len(train)} · val {len(val)} · SEED {SEED} · {time.time() - t0:.1f} s → {args.out}/split.json, "
          f"DATA-CARD.md, prompt.md · data → {args.data_dir}", flush=True)
    if dup["hidden_checked"] and n_hidden:
        print(f"WARNING: {n_hidden} selected rows have the same text as the hidden set (listed in DATA-CARD.md, "
              "not removed)", file=sys.stderr)


if __name__ == "__main__":
    main()
