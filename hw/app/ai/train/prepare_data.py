#!/usr/bin/env python3
"""SiteGate · B09 · M1 — ดาวน์โหลด construction-site-safety รุ่น 28 (YOLO) และเตรียม train / validation

    echo setup > ~/hw/PHASE
    export ROBOFLOW_API_KEY=...   NONCE=...   # STUDENT_TAG=hw-37a-<nonce6> (ถ้าไม่ตั้ง สร้างจาก NONCE)
    python3 ai/train/prepare_data.py

ทำอะไร
  1. ดาวน์โหลด roboflow-universe-projects/construction-site-safety v28 รูปแบบ YOLO ลงโฟลเดอร์ว่างใหม่
  2. ลบโฟลเดอร์ test/ ทิ้งทันทีโดยไม่อ่านไฟล์ข้างใน (ห้ามใช้ Test Set 82 ภาพ)
  3. ตรวจจำนวน: train 2,605 · valid 114 (ไม่ตรง = หยุด)
  4. เขียน data.yaml ใหม่ (มีแค่ train/val · 10 คลาสเดิมตามชื่อ) → ใช้เทรน และคัดลอกไป results/train/data.yaml
  5. เขียน results/train/split.json ({"id","sha256"} ของภาพ) และ results/train/DATA-CARD.md

ไม่มีการสุ่มแบ่งข้อมูล (ใช้ split ของ Dataset ตามโจทย์) · SEED บันทึกไว้ใน DATA-CARD เพื่ออ้างอิง
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
import shutil
import sys
import time
import urllib.request
import zipfile
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from eval_val import (CLASS_KEYS, check_phase, default_results_dir, load_yaml,  # noqa: E402
                      resolve_tag, status_of, truth_from_label_file, ts_utc)

WORKSPACE, PROJECT, VERSION = "roboflow-universe-projects", "construction-site-safety", 28
EXPECTED = {"train": 2605, "valid": 114}
IMG_EXT = {".jpg", ".jpeg", ".png"}


def seed_from_nonce(nonce: str) -> int:
    return int(hashlib.sha256(nonce.encode()).hexdigest()[:8], 16)


def sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# ---------------------------------------------------------------- ดาวน์โหลด
def download(dest: Path, api_key: str, fmt: str) -> Path:
    """คืนโฟลเดอร์ที่มี train/ valid/ data.yaml"""
    dest.mkdir(parents=True, exist_ok=True)
    try:
        from roboflow import Roboflow  # type: ignore
        rf = Roboflow(api_key=api_key)
        ds = rf.workspace(WORKSPACE).project(PROJECT).version(VERSION).download(fmt, location=str(dest),
                                                                               overwrite=True)
        return Path(ds.location)
    except ImportError:
        print("[prepare] ไม่มีแพ็กเกจ roboflow → ใช้ REST API", file=sys.stderr)
    url = f"https://api.roboflow.com/{WORKSPACE}/{PROJECT}/{VERSION}/{fmt}?api_key={api_key}"
    link = None
    for _ in range(60):                       # export อาจต้องรอสร้าง
        with urllib.request.urlopen(url, timeout=60) as r:
            info = json.load(r)
        link = (info.get("export") or {}).get("link")
        if link:
            break
        time.sleep(5)
    if not link:
        sys.exit("ERROR: Roboflow ไม่คืนลิงก์ export")
    zpath = dest.parent / f"{dest.name}.zip"
    urllib.request.urlretrieve(link, zpath)
    with zipfile.ZipFile(zpath) as z:
        for m in z.namelist():                # กัน path traversal จากไฟล์ที่ดาวน์โหลด
            if m.startswith("/") or ".." in Path(m).parts:
                sys.exit(f"ERROR: zip มี path ไม่ปลอดภัย {m!r}")
        z.extractall(dest)
    zpath.unlink()
    return dest


def read_yaml(p: Path) -> dict:
    return load_yaml(p)


# ---------------------------------------------------------------- สรุปข้อมูล
def split_stats(img_dir: Path, names: list[str]) -> dict:
    lbl_dir = img_dir.parent / "labels"
    imgs = sorted(p for p in img_dir.iterdir() if p.suffix.lower() in IMG_EXT)
    boxes, images_with = Counter(), Counter()
    sizes, statuses, entries = Counter(), Counter(), []
    nh_pos = empty = 0
    try:
        from PIL import Image  # type: ignore
    except ImportError:
        Image = None
    for p in imgs:
        entries.append({"id": p.stem, "sha256": sha256_file(p)})
        lp = lbl_dir / f"{p.stem}.txt"
        present = set()
        if lp.exists():
            for line in lp.read_text(encoding="utf-8").splitlines():
                parts = line.split()
                if parts:
                    c = names[int(float(parts[0]))]
                    boxes[c] += 1
                    present.add(c)
        if not present:
            empty += 1
        for c in present:
            images_with[c] += 1
        t = truth_from_label_file(lp, names)
        nh_pos += t["NH"] >= 1
        statuses[status_of(t)] += 1
        if Image is not None:
            with Image.open(p) as im:
                sizes[f"{im.width}x{im.height}"] += 1
    return {"n": len(imgs), "entries": entries, "boxes": boxes, "images_with": images_with,
            "nh_positive": nh_pos, "statuses": statuses, "sizes": sizes, "empty": empty}


def write_data_card(path: Path, tag: str, seed: int, names: list[str], st: dict, yaml_sha: str,
                    dup: int, overlap: int | None, fmt: str) -> None:
    tr, va = st["train"], st["valid"]
    L = [f"<!-- tag: {tag} · ts_utc: {ts_utc()} -->",
         "# DATA-CARD · SiteGate (ข้อ 7 · แทร็ก A)", "",
         "| เรื่อง | ค่า |", "|---|---|",
         f"| tag | `{tag}` |",
         f"| Dataset | [`{PROJECT}`](https://universe.roboflow.com/{WORKSPACE}/{PROJECT}) รุ่น {VERSION} · Roboflow Universe |",
         "| สัญญาอนุญาต | CC BY 4.0 |",
         f"| รูปแบบที่ดาวน์โหลด | `{fmt}` (YOLO txt: `cls cx cy w h` normalized) · ใช้ `ROBOFLOW_API_KEY` |",
         f"| ชุดเทรน | **{tr['n']:,} ภาพ** (Training Set ทั้งหมด · ภาพถูกตัดต่อแบบ Mosaic มาจาก Roboflow) |",
         f"| Validation | **{va['n']:,} ภาพ** (Validation Set ทั้งหมด · ภาพเดี่ยว) · ใช้เลือก checkpoint และ `conf_threshold` |",
         "| Test Set (82 ภาพ) | **ไม่ใช้** · โฟลเดอร์ `test/` ถูกลบทันทีหลังดาวน์โหลดโดยไม่เปิดอ่าน · `data.yaml` ไม่มีคีย์ `test` |",
         "| การแบ่งข้อมูล | ใช้ split ของ Dataset ตามโจทย์ ไม่สุ่มใหม่ |",
         f"| SEED | `{seed}` = int(sha256(NONCE)[:8], 16) · ใช้ในการเทรน (`train.py`) |",
         f"| sha256 ของ `data.yaml` ที่ใช้เทรน | `{yaml_sha}` |",
         f"| ภาพซ้ำกันระหว่าง train กับ val (sha256 ตรงกัน) | {dup} |",
         "| ภาพซ้ำกับชุดวัดผลลับ (manifest.csv) | " +
         ("ยังไม่ได้ตรวจ (ไม่มี manifest)" if overlap is None else f"{overlap}") + " |", "",
         "## ขนาดภาพ", "",
         "| split | ขนาด (จำนวนภาพ) |", "|---|---|",
         f"| train | {', '.join(f'{k}: {v}' for k, v in tr['sizes'].most_common()) or 'ไม่ได้ตรวจ (ไม่มี Pillow)'} |",
         f"| val | {', '.join(f'{k}: {v}' for k, v in va['sizes'].most_common()) or 'ไม่ได้ตรวจ (ไม่มี Pillow)'} |", "",
         "## การกระจายตามคลาส (10 คลาสตาม `data.yaml`)", "",
         "| id | คลาส | ใช้ในโจทย์ | กรอบ train | ภาพ train | กรอบ val | ภาพ val |",
         "|---|---|---|---:|---:|---:|---:|"]
    for i, c in enumerate(names):
        L.append(f"| {i} | `{c}` | {CLASS_KEYS.get(c, '—')} | {tr['boxes'][c]:,} | {tr['images_with'][c]:,} | "
                 f"{va['boxes'][c]:,} | {va['images_with'][c]:,} |")
    L.append(f"| | **รวม** | | **{sum(tr['boxes'].values()):,}** | | **{sum(va['boxes'].values()):,}** | |")
    L += ["", f"ภาพที่ไม่มีกรอบเลย: train {tr['empty']} · val {va['empty']}", "",
          "## ระดับภาพตามตัวชี้วัดของโจทย์", "",
          "| split | ภาพ | บวกจริง (NO-Hardhat ≥ 1) | OK | WARN | ALERT | INVALID |",
          "|---|---:|---:|---:|---:|---:|---:|"]
    for k, s in (("train", tr), ("val", va)):
        L.append(f"| {k} | {s['n']:,} | {s['nh_positive']:,} | {s['statuses']['OK']} | {s['statuses']['WARN']} | "
                 f"{s['statuses']['ALERT']} | {s['statuses']['INVALID']} |")
    L += ["", f"- validation มีภาพบวกจริงเพียง **{va['nh_positive']} ภาพ** จาก {va['n']} · F1 บน validation จึงแกว่งได้มาก "
          f"(ทายผิด 1 ภาพเปลี่ยนค่าได้หลายจุด) ใช้เลือก checkpoint/threshold ได้ แต่ต้องรายงานความไม่แน่นอนใน `COMPARE.md`",
          "- สถานะคำนวณจากเฉลยด้วยกติกา R1–R4 + G7 (`P` = Person · `NH` = NO-Hardhat · `NM` = NO-Mask · `NV` = NO-Safety Vest)",
          "- รายการภาพทั้งหมดพร้อม sha256 อยู่ใน `split.json`", ""]
    path.write_text("\n".join(L), encoding="utf-8")


def main() -> None:
    hw = Path(os.environ.get("HW_HOME", Path.home() / "hw"))
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dest", type=Path, default=hw / "data" / f"{PROJECT}-{VERSION}",
                    help="โฟลเดอร์ Dataset (ต้องว่างหรือยังไม่มี)")
    ap.add_argument("--results", type=Path, default=default_results_dir() / "train")
    ap.add_argument("--format", default="yolov8", help="รูปแบบ export ของ Roboflow (YOLO txt)")
    ap.add_argument("--hidden-manifest", type=Path, default=default_results_dir() / "quality" / "manifest.csv")
    ap.add_argument("--skip-download", action="store_true", help="ใช้ไฟล์ที่ดาวน์โหลดไว้แล้วใน --dest")
    ap.add_argument("--nonce", default=os.environ.get("NONCE"))
    ap.add_argument("--tag", default=None)
    args = ap.parse_args()

    if not args.nonce:
        sys.exit("ERROR: ต้องมี NONCE (env NONCE หรือ --nonce)")
    tag = resolve_tag(args.tag, args.nonce)
    seed = seed_from_nonce(args.nonce)
    check_phase("setup")

    dest = args.dest.resolve()
    if not args.skip_download:
        if dest.exists() and any(dest.iterdir()):
            sys.exit(f"ERROR: {dest} ไม่ว่าง · ลบเองหรือใช้ --skip-download")
        key = os.environ.get("ROBOFLOW_API_KEY")
        if not key:
            sys.exit("ERROR: ไม่มี ROBOFLOW_API_KEY")
        root = download(dest, key, args.format)
    else:
        root = dest
    root = root.resolve()

    # ---- ห้ามใช้ Test Set: ลบทิ้งโดยไม่อ่าน
    test_dir = root / "test"
    if test_dir.exists():
        shutil.rmtree(test_dir)
        print("[prepare] ลบ test/ แล้ว (ไม่ใช้ Test Set)", file=sys.stderr)

    orig_yaml = root / "data.yaml"
    meta = read_yaml(orig_yaml)
    names = meta["names"]
    if isinstance(names, dict):
        names = [names[k] for k in sorted(names, key=int)]
    missing = [c for c in CLASS_KEYS if c not in names]
    if len(names) != 10 or missing:
        sys.exit(f"ERROR: data.yaml ควรมี 10 คลาสและมี {list(CLASS_KEYS)} · ได้ {names}")
    shutil.copy2(orig_yaml, root / "data.roboflow.yaml")

    st = {}
    for split in ("train", "valid"):
        img_dir = root / split / "images"
        if not img_dir.is_dir():
            sys.exit(f"ERROR: ไม่พบ {img_dir}")
        st[split] = split_stats(img_dir, names)
        if st[split]["n"] != EXPECTED[split]:
            sys.exit(f"ERROR: {split} มี {st[split]['n']} ภาพ แต่โจทย์กำหนด {EXPECTED[split]}")
        print(f"[prepare] {split}: {st[split]['n']} ภาพ ✓", file=sys.stderr)

    # ---- data.yaml ที่ใช้เทรน: train/val เท่านั้น ชื่อคลาสตามเดิม
    data_yaml = {"path": str(root), "train": "train/images", "val": "valid/images",
                 "nc": len(names), "names": names}
    # JSON scalar/flow list เป็น YAML ที่ถูกต้อง → ไม่ต้องพึ่ง PyYAML
    text = (f"# tag: {tag} · {PROJECT} v{VERSION} · CC BY 4.0 · ไม่มี test (ห้ามใช้ Test Set)\n"
            + "".join(f"{k}: {json.dumps(v, ensure_ascii=False)}\n" for k, v in data_yaml.items()))
    (root / "data.yaml").write_text(text, encoding="utf-8")
    args.results.mkdir(parents=True, exist_ok=True)
    (args.results / "data.yaml").write_text(text, encoding="utf-8")
    yaml_sha = hashlib.sha256(text.encode()).hexdigest()

    # ---- split.json
    tr_sha = {e["sha256"] for e in st["train"]["entries"]}
    dup = sum(e["sha256"] in tr_sha for e in st["valid"]["entries"])
    overlap = None
    if args.hidden_manifest.exists():
        with args.hidden_manifest.open(encoding="utf-8") as f:
            hidden = {r["sha256"].strip().lower() for r in csv.DictReader(f)}
        mine = tr_sha | {e["sha256"] for e in st["valid"]["entries"]}
        overlap = len(mine & hidden)
        if overlap:
            print(f"WARNING: {overlap} ภาพใน train/val ซ้ำกับชุดวัดผลลับ (K6)", file=sys.stderr)
    split = {"tag": tag, "dataset": f"{WORKSPACE}/{PROJECT}/{VERSION}",
             "train": st["train"]["entries"], "val": st["valid"]["entries"]}
    (args.results / "split.json").write_text(json.dumps(split, ensure_ascii=False, indent=1) + "\n",
                                             encoding="utf-8")
    write_data_card(args.results / "DATA-CARD.md", tag, seed, names, {"train": st["train"], "valid": st["valid"]},
                    yaml_sha, dup, overlap, args.format)
    print(f"[prepare] เสร็จ · data.yaml → {root / 'data.yaml'} · ผล → {args.results} "
          f"(split.json · DATA-CARD.md · data.yaml) · val บวกจริง {st['valid']['nh_positive']} ภาพ",
          file=sys.stderr)


if __name__ == "__main__":
    main()
