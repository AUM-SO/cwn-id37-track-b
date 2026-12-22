#!/usr/bin/env python3
"""SiteGate · B09 · M3 — วัด Validation Set (114 ภาพ) ผ่าน NGINX แล้วคำนวณ f1_no_hardhat / status_agreement

ยิงทุกภาพของ validation ไปที่ http://127.0.0.1:8080/v1/detect (NGINX ของระบบแบบที่ 3) เพื่อให้ได้
X-Request-Id / X-Upstream จริง · 1 คำขอต่อ 1 ภาพ · ไม่ส่งซ้ำ · ผลต่อท้ายลง val_predictions.jsonl

รันครั้งละ 1 โมเดล (ระบบ serving โหลดได้ทีละ weights):
    echo eval > ~/hw/PHASE
    # เปิด cluster ด้วย baseline.pt แล้ว
    python3 ai/train/eval_val.py --model baseline
    # เปิด cluster ด้วย best.pt แล้ว
    python3 ai/train/eval_val.py --model trained
    # คำนวณตัวชี้วัดซ้ำจากไฟล์อย่างเดียว
    python3 ai/train/eval_val.py --score-only

ตัวชี้วัด (โจทย์ข้อ 7 หัวข้อ 6): ระดับภาพ · บวกจริง = เฉลยมี NO-Hardhat ≥ 1 · ทายบวก = answer.NH ≥ 1
answer = null นับเป็นทายลบ และสถานะไม่ตรง

ไฟล์นี้ใช้ไลบรารีมาตรฐานของ Python อย่างเดียว · train.py import ฟังก์ชันกติกา/ตัวชี้วัดจากไฟล์นี้
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import datetime as dt
import http.client
import json
import os
import sys
import time
import urllib.parse
import uuid
from decimal import ROUND_HALF_UP, Decimal
from fractions import Fraction
from pathlib import Path

# ---------------------------------------------------------------- ค่าคงที่ของโจทย์
CLASS_KEYS = {"Person": "P", "NO-Hardhat": "NH", "NO-Mask": "NM", "NO-Safety Vest": "NV"}
ANSWER_KEYS = ("P", "NH", "NM", "NV")
RAW_MIN_CONF = 0.10          # raw.boxes ต้องมีทุกกรอบ conf ≥ 0.10
DEFAULT_TAG_PREFIX = "hw-37a-"


# ---------------------------------------------------------------- เวลา / tag / phase
def ts_utc(t: float | None = None) -> str:
    """เวลา UTC ISO 8601 ละเอียดถึงมิลลิวินาที เช่น 2026-12-20T08:15:30.123Z"""
    d = dt.datetime.fromtimestamp(time.time() if t is None else t, tz=dt.timezone.utc)
    return d.strftime("%Y-%m-%dT%H:%M:%S.") + f"{d.microsecond // 1000:03d}Z"


def resolve_tag(tag: str | None, nonce: str | None) -> str:
    """ป้ายเครื่อง hw-37a-<nonce6> · ถ้ายังเป็นค่า placeholder ให้สร้างจาก nonce · ถ้าไม่ตรง nonce = หยุด"""
    tag = (tag or os.environ.get("STUDENT_TAG") or "").strip()
    if (not tag or "NONCE6" in tag) and nonce:
        tag = DEFAULT_TAG_PREFIX + nonce[:6]
    if not tag or "NONCE6" in tag:
        sys.exit("ERROR: ไม่มีป้ายเครื่องจริง · ตั้ง STUDENT_TAG=hw-37a-<nonce6> หรือส่ง --nonce")
    if nonce and not tag.endswith("-" + nonce[:6]):
        sys.exit(f"ERROR: tag {tag!r} ไม่ลงท้ายด้วย nonce6 {nonce[:6]!r} (K2 จะเป็นธงแดง)")
    return tag


def check_phase(expected: str) -> None:
    """เตือน (ไม่หยุด) ถ้า ~/hw/PHASE ไม่ใช่ช่วงที่สคริปต์นี้ควรรัน"""
    p = Path(os.environ.get("HW_HOME", Path.home() / "hw")) / "PHASE"
    if p.exists():
        cur = p.read_text(encoding="utf-8").strip()
        if cur != expected:
            print(f"WARNING: ~/hw/PHASE = {cur!r} แต่สคริปต์นี้ควรรันในช่วง {expected!r} "
                  f"(echo {expected} > {p})", file=sys.stderr)


def default_results_dir() -> Path:
    return Path(os.environ.get("HW_RESULTS", Path(os.environ.get("HW_HOME", Path.home() / "hw")) / "results"))


# ---------------------------------------------------------------- กติกา R1–R4 + G7 (เทียบด้วยจำนวนเต็ม)
def status_of(ans: dict | None) -> str | None:
    """สถานะจาก answer {P, NH, NM, NV} · None เมื่อ answer เป็น null"""
    if ans is None:
        return None
    p, nh, nm, nv = (int(ans[k]) for k in ANSWER_KEYS)
    if p == 0 or p >= 16:                           # R4
        return "INVALID"
    alert = nh >= 1 or nm >= 2 or (nv >= 1 and nv * 100 > 50 * p)   # R1 · R2 · R3
    if alert:
        return "ALERT"
    warn = nm == 1 or (nv >= 1 and nv * 100 <= 50 * p)              # R2 · R3
    return "WARN" if warn else "OK"


def answer_from_boxes(boxes: list[dict], conf_threshold: float) -> dict:
    """answer = จำนวนกรอบที่ conf ≥ conf_threshold ของ 4 คลาสที่โจทย์ใช้ (ยึดชื่อคลาส)"""
    out = {k: 0 for k in ANSWER_KEYS}
    for b in boxes:
        k = CLASS_KEYS.get(b.get("cls"))
        if k is not None and float(b["conf"]) >= conf_threshold:
            out[k] += 1
    return out


def truth_from_label_file(label_path: Path, names: list[str] | dict) -> dict:
    """เฉลยจากไฟล์ label แบบ YOLO (cls cx cy w h) → {P, NH, NM, NV}"""
    if isinstance(names, dict):
        names = [names[i] for i in sorted(names)]
    out = {k: 0 for k in ANSWER_KEYS}
    if label_path.exists():
        for line in label_path.read_text(encoding="utf-8").splitlines():
            parts = line.split()
            if not parts:
                continue
            k = CLASS_KEYS.get(names[int(float(parts[0]))])
            if k is not None:
                out[k] += 1
    return out


def _round_half_up(x: Fraction, places: int) -> float:
    q = Decimal(1).scaleb(-places)
    return float((Decimal(x.numerator) / Decimal(x.denominator)).quantize(q, rounding=ROUND_HALF_UP))


def compute_metrics(rows: list[dict]) -> dict:
    """rows: [{"answer": dict|None, "truth": dict}] → ตัวชี้วัดตามโจทย์ข้อ 7 หัวข้อ 6"""
    tp = fp = fn = agree = errors = 0
    pos = 0
    for r in rows:
        ans, truth = r.get("answer"), r["truth"]
        is_pos = int(truth["NH"]) >= 1
        pred_pos = ans is not None and int(ans["NH"]) >= 1
        pos += is_pos
        tp += is_pos and pred_pos
        fp += (not is_pos) and pred_pos
        fn += is_pos and not pred_pos
        if ans is None:
            errors += 1
        elif status_of(ans) == status_of(truth):
            agree += 1
    n = len(rows)
    frac = lambda a, b: Fraction(a, b) if b else Fraction(0)  # noqa: E731
    return {
        "n": n, "n_positive": pos, "errors": errors, "TP": tp, "FP": fp, "FN": fn,
        "recall_no_hardhat": _round_half_up(frac(tp, tp + fn), 3),
        "precision_no_hardhat": _round_half_up(frac(tp, tp + fp), 3),
        "f1_no_hardhat": _round_half_up(frac(2 * tp, 2 * tp + fp + fn), 3),
        "status_agreement": _round_half_up(frac(agree * 100, n), 1),
    }


# ---------------------------------------------------------------- อ่านชุด validation
def load_yaml_names(data_yaml: Path) -> tuple[Path, list[str], str]:
    """อ่าน data.yaml แบบง่าย (path · val · names) โดยไม่ต้องพึ่ง PyYAML ถ้าไม่มี"""
    d = load_yaml(data_yaml)
    names = d["names"]
    if isinstance(names, dict):
        names = [names[k] for k in sorted(names, key=int)]
    root = Path(d.get("path") or data_yaml.parent)
    if not root.is_absolute():
        root = (data_yaml.parent / root).resolve()
    return root, list(names), d["val"]


def load_yaml(path: Path) -> dict:
    """PyYAML ถ้ามี → parser ของ Ultralytics (8.4 ไม่พึ่ง PyYAML แล้ว) → parser ขั้นต่ำ"""
    text = Path(path).read_text(encoding="utf-8")
    try:
        import yaml  # type: ignore
        return yaml.safe_load(text)
    except ImportError:
        pass
    try:
        from ultralytics.utils import YAML  # type: ignore
        return YAML.load(path)
    except ImportError:
        return _mini_yaml(text)


def _mini_yaml(text: str) -> dict:
    out: dict = {}
    for line in text.splitlines():
        if ":" in line and not line.startswith(" "):
            k, v = line.split(":", 1)
            v = v.strip()
            if v.startswith("["):
                try:
                    v = json.loads(v)
                except ValueError:
                    v = [s.strip().strip("'\"") for s in v.strip("[]").split(",")]
            out[k.strip()] = v.strip("'\"") if isinstance(v, str) else v
    return out


def val_items(data_yaml: Path, split_json: Path | None) -> list[dict]:
    """รายการภาพ validation: [{id, image, truth}] เรียงตาม split.json (ถ้ามี)"""
    root, names, val_rel = load_yaml_names(data_yaml)
    img_dir = (root / val_rel).resolve()
    lbl_dir = img_dir.parent / "labels"
    imgs = {p.stem: p for p in sorted(img_dir.iterdir())
            if p.suffix.lower() in {".jpg", ".jpeg", ".png"}}
    ids = list(imgs)
    if split_json and split_json.exists():
        ids = [e["id"] for e in json.loads(split_json.read_text(encoding="utf-8"))["val"]]
        missing = [i for i in ids if i not in imgs]
        if missing:
            sys.exit(f"ERROR: split.json มี id ที่ไม่พบภาพ {len(missing)} รายการ เช่น {missing[:3]}")
    return [{"id": i, "image": imgs[i], "truth": truth_from_label_file(lbl_dir / f"{i}.txt", names)}
            for i in ids]


# ---------------------------------------------------------------- ยิงคำขอผ่าน NGINX
def _post_image(url: str, api_key: str, image: Path, timeout: float) -> dict:
    u = urllib.parse.urlsplit(url)
    boundary = uuid.uuid4().hex
    ctype = "image/png" if image.suffix.lower() == ".png" else "image/jpeg"
    body = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{image.name}\"\r\n"
            f"Content-Type: {ctype}\r\n\r\n").encode() + image.read_bytes() + f"\r\n--{boundary}--\r\n".encode()
    headers = {"Content-Type": f"multipart/form-data; boundary={boundary}",
               "Authorization": f"Bearer {api_key}", "X-Attempt": "1"}
    conn_cls = http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection
    res: dict = {"status": 0, "request_id": None, "x_upstream": None, "body": None, "error": None}
    res["t_send"] = ts_utc()
    try:
        conn = conn_cls(u.hostname, u.port or (443 if u.scheme == "https" else 80), timeout=timeout)
        conn.request("POST", u.path or "/", body=body, headers=headers)
        r = conn.getresponse()
        data = r.read()
        res["t_recv"] = ts_utc()
        res["status"] = r.status
        res["request_id"] = r.getheader("X-Request-Id")
        res["x_upstream"] = r.getheader("X-Upstream")
        res["body"] = data
        conn.close()
    except Exception as e:  # timeout / connection refused → status 0
        res["t_recv"] = ts_utc()
        res["error"] = f"{type(e).__name__}: {e}"
    return res


def run_model(args, tag: str) -> None:
    items = val_items(args.data, args.split)
    out: Path = args.out
    out.parent.mkdir(parents=True, exist_ok=True)
    if out.exists():
        done = [json.loads(l) for l in out.read_text(encoding="utf-8").splitlines() if l.strip()]
        if any(r.get("model") == args.model for r in done):
            sys.exit(f"ERROR: {out} มีผลของ model={args.model} แล้ว · ห้ามส่งซ้ำ (ลบไฟล์เองถ้าต้องเริ่มใหม่ทั้งรอบ)")

    cfg_thr = None
    cfg_path = out.parent / "train-config.json"
    if cfg_path.exists():
        cfg_thr = json.loads(cfg_path.read_text(encoding="utf-8")).get("conf_threshold")

    api_key = args.api_key or os.environ.get("AI_API_KEY", "")
    if not api_key:
        sys.exit("ERROR: ไม่มี AI_API_KEY")
    print(f"[eval_val] model={args.model} · {len(items)} ภาพ → {args.url} · พร้อมกัน {args.concurrency}",
          file=sys.stderr)

    def work(it: dict) -> dict:
        r = _post_image(args.url, api_key, it["image"], args.timeout)
        line = {"tag": tag, "id": it["id"], "model": args.model, "request_id": r["request_id"],
                "x_upstream": r["x_upstream"], "t_send": r["t_send"], "t_recv": r["t_recv"],
                "status": r["status"], "raw": None, "answer": None, "truth": it["truth"], "error": r["error"]}
        if r["error"] is None and r["status"] != 200:
            line["error"] = f"HTTP {r['status']}"
        if r["error"] is None and r["status"] == 200:
            try:
                body = json.loads(r["body"])
                raw = body["raw"]                       # บันทึกตามที่ได้รับ
                thr = float(raw["conf_threshold"])
                int(raw["imgsz"])
                if any(float(b["conf"]) < RAW_MIN_CONF for b in raw["boxes"]):
                    print(f"WARNING: {it['id']} raw มีกรอบ conf < {RAW_MIN_CONF}", file=sys.stderr)
                ans = answer_from_boxes(raw["boxes"], thr)   # คำนวณซ้ำจาก raw เสมอ (K9)
                if body.get("answer") is not None and {k: int(body["answer"][k]) for k in ANSWER_KEYS} != ans:
                    print(f"WARNING: {it['id']} answer ของ server ไม่ตรงกับที่นับจาก raw → ใช้ค่าจาก raw",
                          file=sys.stderr)
                if cfg_thr is not None and abs(thr - float(cfg_thr)) > 1e-9:
                    print(f"WARNING: {it['id']} conf_threshold {thr} ≠ train-config {cfg_thr}", file=sys.stderr)
                line["raw"], line["answer"] = raw, ans
            except Exception as e:
                line["error"] = f"bad response: {type(e).__name__}: {e}"
        if line["request_id"] is not None and (len(line["request_id"]) != 32 or
                                                any(c not in "0123456789abcdef" for c in line["request_id"])):
            print(f"WARNING: {it['id']} X-Request-Id ไม่ใช่ hex 32 ตัว: {line['request_id']!r}", file=sys.stderr)
        return line

    n_err = 0
    with out.open("a", encoding="utf-8") as f, cf.ThreadPoolExecutor(max_workers=args.concurrency) as ex:
        for i, line in enumerate(ex.map(work, items), 1):   # map คงลำดับตาม split.json
            f.write(json.dumps(line, ensure_ascii=False) + "\n")
            f.flush()
            n_err += line["error"] is not None
            if i % 20 == 0 or i == len(items):
                print(f"[eval_val] {args.model}: {i}/{len(items)} · errors {n_err}", file=sys.stderr)


def score(out: Path, tag: str | None) -> dict:
    rows = [json.loads(l) for l in out.read_text(encoding="utf-8").splitlines() if l.strip()]
    result: dict = {"tag": tag or (rows[0]["tag"] if rows else None), "ts_utc": ts_utc(), "source": out.name}
    for model in ("baseline", "trained"):
        sel = [r for r in rows if r.get("model") == model]
        if not sel:
            continue
        ids = [r["id"] for r in sel]
        if len(ids) != len(set(ids)):
            print(f"WARNING: {model} มี id ซ้ำ", file=sys.stderr)
        thr = {r["raw"]["conf_threshold"] for r in sel if r.get("raw")}
        result[model] = {**compute_metrics(sel), "conf_threshold": sorted(thr)}
    if "baseline" in result and "trained" in result:
        result["f1_gain"] = round(result["trained"]["f1_no_hardhat"] - result["baseline"]["f1_no_hardhat"], 3)
    return result


def main() -> None:
    res = default_results_dir() / "train"
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--model", choices=["baseline", "trained"], help="โมเดลที่ cluster กำลังเสิร์ฟอยู่")
    ap.add_argument("--url", default=os.environ.get("EVAL_URL", "http://127.0.0.1:8080/v1/detect"))
    ap.add_argument("--api-key", default=None, help="ค่าเริ่มต้นอ่านจาก env AI_API_KEY")
    ap.add_argument("--data", type=Path, default=res / "data.yaml")
    ap.add_argument("--split", type=Path, default=res / "split.json")
    ap.add_argument("--out", type=Path, default=res / "val_predictions.jsonl")
    ap.add_argument("--metrics-out", type=Path, default=None, help="ค่าเริ่มต้น <out dir>/val_metrics.json")
    ap.add_argument("--concurrency", type=int, default=4)
    ap.add_argument("--timeout", type=float, default=60.0)
    ap.add_argument("--nonce", default=os.environ.get("NONCE"))
    ap.add_argument("--tag", default=None)
    ap.add_argument("--score-only", action="store_true")
    args = ap.parse_args()

    tag = resolve_tag(args.tag, args.nonce)
    if not args.score_only:
        if not args.model:
            ap.error("--model จำเป็น (baseline หรือ trained) เว้นแต่ใช้ --score-only")
        if urllib.parse.urlsplit(args.url).hostname not in {"127.0.0.1", "localhost"}:
            sys.exit("ERROR: ต้องยิงผ่าน NGINX บนเครื่องที่เช่า (127.0.0.1:8080) เท่านั้น")
        check_phase("eval")
        run_model(args, tag)
    if not args.out.exists():
        sys.exit(f"ERROR: ไม่พบ {args.out}")
    result = score(args.out, tag)
    mpath = args.metrics_out or args.out.parent / "val_metrics.json"
    mpath.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    for model in ("baseline", "trained"):
        if model in result:
            m = result[model]
            print(f"{model:8s} f1_no_hardhat={m['f1_no_hardhat']:.3f} recall={m['recall_no_hardhat']:.3f} "
                  f"precision={m['precision_no_hardhat']:.3f} status_agreement={m['status_agreement']:.1f} "
                  f"(N={m['n']}, บวกจริง={m['n_positive']}, TP={m['TP']} FP={m['FP']} FN={m['FN']}, "
                  f"errors={m['errors']})")
    if "f1_gain" in result:
        print(f"trained − baseline = {result['f1_gain']:+.3f} (เกณฑ์ C2b ≥ +0.050 วัดบนชุดลับ)")
    print(f"→ {mpath}")


if __name__ == "__main__":
    main()
