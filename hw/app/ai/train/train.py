#!/usr/bin/env python3
"""SiteGate · B09 · M2 — Fine-tune YOLO11s 10 คลาส (construction-site-safety v28) ภายในงบเวลา

    echo train > ~/hw/PHASE
    export NONCE=...                       # STUDENT_TAG=hw-37a-<nonce6> (ถ้าไม่ตั้ง สร้างจาก NONCE)
    python3 ai/train/train.py              # ค่าเริ่มต้น: yolo11s.pt · 50 epoch · imgsz 640 · batch 32 · GPU 0

สิ่งที่ทำ (ทั้งหมดเขียนลง ~/hw/results/train/ ขณะรัน)
  * SEED = int(sha256(NONCE)[:8], 16) → seed ของ random / numpy / torch / Ultralytics (deterministic)
  * train-log.csv  1 บรรทัดต่อ 1 optimizer step: tag,ts_utc,step,epoch,train_loss,lr,gpu_mem_mb
  * val-log.csv    1 บรรทัดต่อ 1 epoch:        tag,ts_utc,epoch,step,val_loss,val_metric (mAP50 บน validation)
  * weights/baseline.pt = checkpoint เมื่อจบ epoch 3 (นับ epoch แรกเป็น 1) ของการเทรนครั้งเดียวกันนี้
  * weights/best.pt     = checkpoint ที่ fitness บน validation ดีที่สุด (Ultralytics: 0.1·mAP50 + 0.9·mAP50-95)
  * งบเวลา: ทั้งสคริปต์ต้องจบก่อน --budget-min (ค่าเริ่มต้น 55 นาที นับจากเริ่มสคริปต์)
      - หลังแต่ละ epoch ประเมินเวลาเฉลี่ยต่อ epoch แล้วปรับจำนวน epoch (ลด หรือขยายกลับได้ไม่เกิน --epochs
        ก่อนเข้าช่วง close_mosaic) และตั้ง LR schedule ใหม่ให้จบตามจำนวนใหม่
      - ตาข่ายนิรภัย: ถ้าเวลาเหลือน้อยกว่า --hard-reserve-s ระหว่าง epoch → หยุดทันที (validate + save แล้วจบ)
  * เลือก conf_threshold 1 ค่าจาก Validation Set เท่านั้น: กวาด 0.10–0.90 (ทีละ 0.05) ด้วย best.pt
      เกณฑ์: f1_no_hardhat สูงสุด → status_agreement สูงสุด → ค่ากลางของช่วงที่เสมอกัน
  * train-config.json · model-card.json · curves.png

ไม่ใช้ Test Set (data.yaml จาก prepare_data.py ไม่มีคีย์ test) · ไม่ใช้ best.pt ของบทเรียน
ใช้ GPU ใบเดียว (gpus = 1) เพราะ callback ของ Ultralytics ไม่ถูกส่งเข้า DDP subprocess
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
import random
import shutil
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from eval_val import (answer_from_boxes, check_phase, compute_metrics,  # noqa: E402
                      default_results_dir, resolve_tag, ts_utc, val_items)

BASE_MODEL = "yolo11s.pt"
TRAIN_LOG_COLS = ["tag", "ts_utc", "step", "epoch", "train_loss", "lr", "gpu_mem_mb"]
VAL_LOG_COLS = ["tag", "ts_utc", "epoch", "step", "val_loss", "val_metric"]
CONF_GRID = [round(0.10 + 0.05 * i, 2) for i in range(17)]          # 0.10 … 0.90


def seed_from_nonce(nonce: str) -> int:
    return int(hashlib.sha256(nonce.encode()).hexdigest()[:8], 16)


def sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def log(msg: str) -> None:
    print(f"[train {ts_utc()}] {msg}", file=sys.stderr, flush=True)


# ====================================================================== callback ของ Ultralytics
class RunLogger:
    """เขียน train-log.csv ต่อ optimizer step · val-log.csv ต่อ epoch · baseline.pt · คุมงบเวลา"""

    def __init__(self, args, tag: str, t0: float, out: Path, wdir: Path):
        self.args, self.tag, self.t0, self.out, self.wdir = args, tag, t0, out, wdir
        self.budget_s = args.budget_min * 60.0
        self.step = 0
        self.batch_losses: list[float] = []
        self.stepped = False
        self.in_final = False
        self.best_epoch = None
        self.best_metrics: dict = {}
        self.epochs_done = 0
        self.baseline_saved = False
        self.stop_reason = None
        self.cut_epoch = None                                # epoch ที่ถูกหยุดกลางคัน (ไม่ครบทุก batch)
        self.epoch_plan: list[dict] = []
        self.trainer = None
        self.tf = (out / "train-log.csv").open("w", newline="", encoding="utf-8")
        self.vf = (out / "val-log.csv").open("w", newline="", encoding="utf-8")
        self.tw, self.vw = csv.writer(self.tf), csv.writer(self.vf)
        self.tw.writerow(TRAIN_LOG_COLS)
        self.vw.writerow(VAL_LOG_COLS)
        self.tf.flush()
        self.vf.flush()

    # ---------------------------------------------------------------- helpers
    def elapsed(self) -> float:
        return time.time() - self.t0

    @staticmethod
    def _lr(trainer) -> float:
        groups = trainer.optimizer.param_groups
        for g in groups:                              # กลุ่ม weight (ไม่ใช่ bias ที่ warmup จาก 0.1)
            if g.get("param_group") == "weight":
                return float(g["lr"])
        return float(groups[-1]["lr"])

    @staticmethod
    def _gpu_mem_mb() -> int:
        import torch
        return int(round(torch.cuda.memory_reserved() / 2**20)) if torch.cuda.is_available() else 0

    # ---------------------------------------------------------------- callbacks
    def on_train_start(self, trainer) -> None:
        self.trainer = trainer
        orig_step, orig_final = trainer.optimizer_step, trainer.final_eval

        def optimizer_step_logged():
            orig_step()
            self.stepped = True

        def final_eval_flagged():
            self.in_final = True
            orig_final()

        trainer.optimizer_step = optimizer_step_logged      # นับ optimizer step จริง (รวม gradient accumulation)
        trainer.final_eval = final_eval_flagged            # final_eval เรียก on_fit_epoch_end ซ้ำ → ไม่เขียน val-log
        log(f"เริ่มลูปเทรน · เตรียมข้อมูล/โมเดลใช้ไป {self.elapsed():.0f} s · epochs {trainer.epochs} · "
            f"batch {trainer.batch_size} · accumulate {trainer.accumulate}")

    def on_train_batch_end(self, trainer) -> None:
        li = trainer.loss_items
        if li is not None:                                   # 8.4: dict {box, cls, dfl} · 8.3: tensor
            self.batch_losses.append(sum(float(v) for v in li.values()) if isinstance(li, dict)
                                     else float(li.sum()))
        if self.stepped:
            self.stepped = False
            self.step += 1
            loss = sum(self.batch_losses) / len(self.batch_losses) if self.batch_losses else float("nan")
            self.batch_losses = []
            self.tw.writerow([self.tag, ts_utc(), self.step, trainer.epoch + 1, f"{loss:.6f}",
                              f"{self._lr(trainer):.8g}", self._gpu_mem_mb()])
            self.tf.flush()
        # ตาข่ายนิรภัย: เวลาใกล้หมด → หยุดกลาง epoch (Ultralytics จะ validate + save แล้วจบ)
        if not trainer.stop and self.elapsed() > self.budget_s - self.args.hard_reserve_s:
            trainer.stop = True
            self.cut_epoch = trainer.epoch + 1
            self.stop_reason = f"hard stop กลาง epoch {trainer.epoch + 1} ที่ {self.elapsed():.0f} s"
            log("⚠ " + self.stop_reason)

    def on_model_save(self, trainer) -> None:
        if trainer.epoch + 1 == self.args.baseline_epoch and not self.baseline_saved:
            if self.cut_epoch == self.args.baseline_epoch:  # baseline ต้องเป็น "จบ epoch 3" เต็ม epoch เท่านั้น
                log(f"⚠ ไม่บันทึก baseline.pt: epoch {self.cut_epoch} ถูกหยุดกลางคัน (ไม่ใช่จบ epoch)")
                return
            from ultralytics.utils.torch_utils import strip_optimizer
            dst = self.wdir / "baseline.pt"
            shutil.copy2(trainer.last, dst)                  # last.pt ณ จบ epoch 3
            strip_optimizer(dst)                             # ใช้ EMA weights แบบเดียวกับ best.pt
            self.baseline_saved = True
            log(f"บันทึก baseline.pt (จบ epoch {self.args.baseline_epoch}) → {dst}")

    def on_fit_epoch_end(self, trainer) -> None:
        if self.in_final:                                    # final_eval ของ best.pt
            self.best_metrics = {k: float(v) for k, v in (trainer.metrics or {}).items()
                                 if isinstance(v, (int, float))}
            return
        epoch = trainer.epoch + 1
        m = trainer.metrics or {}
        val_loss = sum(float(v) for k, v in m.items() if k.startswith("val/"))
        val_metric = float(m.get("metrics/mAP50(B)", float("nan")))
        self.vw.writerow([self.tag, ts_utc(), epoch, self.step, f"{val_loss:.6f}", f"{val_metric:.6f}"])
        self.vf.flush()
        if trainer.fitness is not None and trainer.best_fitness == trainer.fitness:
            self.best_epoch = epoch
        self.epochs_done = epoch
        self._replan(trainer, epoch)
        log(f"epoch {epoch}/{trainer.epochs} · step {self.step} · val_loss {val_loss:.4f} · mAP50 {val_metric:.4f} · "
            f"best epoch {self.best_epoch} · ใช้ไป {self.elapsed() / 60:.1f}/{self.args.budget_min} นาที")

    def _replan(self, trainer, epoch: int) -> None:
        """ปรับจำนวน epoch ให้จบทันงบเวลา (เหมือนโหมด time ของ Ultralytics แต่นับเวลาทั้งสคริปต์)"""
        if trainer.stop:
            return
        now = time.time()
        mean_ep = (now - trainer.train_time_start) / max(epoch - trainer.start_epoch, 1)
        left = self.budget_s - self.elapsed() - self.args.reserve_s
        can_more = max(int(left // (mean_ep * 1.05)), 0)
        self.epoch_plan.append({"epoch": epoch, "mean_epoch_s": round(mean_ep, 1), "can_more": can_more,
                                "planned_epochs": trainer.epochs})
        new_epochs = min(epoch + can_more, self.args.epochs)   # ไม่เกินแผนที่ผู้ใช้ตั้ง
        if new_epochs > trainer.epochs and epoch >= trainer.epochs - self.args.close_mosaic:
            return                                             # ปิด mosaic ไปแล้ว ไม่ขยายแผนกลับ
        if trainer.epochs <= new_epochs < trainer.epochs + 2:
            return                                             # hysteresis: ขยายเมื่อได้เพิ่ม ≥ 2 epoch (ลดได้เสมอ)
        # epoch แรกมี overhead (cudnn benchmark ฯลฯ) ทำให้ลดแผนเกินจริงได้ → ยอมขยายกลับเมื่อเวลาต่อ epoch ลดลง
        if new_epochs < self.args.min_epochs:
            log(f"⚠ งบเวลาพอแค่ {new_epochs} epoch (< {self.args.min_epochs}) · ลด batch/imgsz หรือใช้ GPU ที่เร็วขึ้น")
        if new_epochs <= epoch:
            trainer.stop = True
            self.stop_reason = f"หมดงบเวลาหลัง epoch {epoch}"
            log("⚠ " + self.stop_reason)
            return
        log(f"ปรับแผน: {trainer.epochs} → {new_epochs} epoch (เฉลี่ย {mean_ep:.1f} s/epoch)")
        trainer.epochs = trainer.args.epochs = new_epochs
        trainer._setup_scheduler()
        trainer.scheduler.last_epoch = trainer.epoch          # LR schedule ใหม่ต่อจาก epoch ปัจจุบัน

    def close(self) -> None:
        self.tf.close()
        self.vf.close()


# ====================================================================== เลือก conf_threshold จาก validation
def predict_boxes(weights: Path, items: list[dict], imgsz: int, device: str, batch: int) -> list[list[dict]]:
    from ultralytics import YOLO
    model = YOLO(str(weights))
    out = []
    for i in range(0, len(items), batch):
        chunk = [str(it["image"]) for it in items[i:i + batch]]
        for r in model.predict(chunk, conf=0.10, imgsz=imgsz, device=device, verbose=False):
            names = r.names
            out.append([{"cls": names[int(c)], "conf": round(float(s), 4),
                         "xyxy": [round(float(v), 1) for v in xy]}
                        for c, s, xy in zip(r.boxes.cls.tolist(), r.boxes.conf.tolist(), r.boxes.xyxy.tolist())])
    return out


def sweep(boxes: list[list[dict]], items: list[dict]) -> list[dict]:
    rows = []
    for thr in CONF_GRID:
        m = compute_metrics([{"answer": answer_from_boxes(b, thr), "truth": it["truth"]}
                             for b, it in zip(boxes, items)])
        rows.append({"conf": thr, **{k: m[k] for k in ("f1_no_hardhat", "recall_no_hardhat",
                                                      "precision_no_hardhat", "status_agreement", "TP", "FP", "FN")}})
    return rows


def choose_threshold(rows: list[dict]) -> float:
    best_f1 = max(r["f1_no_hardhat"] for r in rows)
    tied = [r for r in rows if r["f1_no_hardhat"] == best_f1]
    best_sa = max(r["status_agreement"] for r in tied)
    tied = [r["conf"] for r in tied if r["status_agreement"] == best_sa]
    return sorted(tied)[len(tied) // 2]                     # ค่ากลางของช่วงที่เสมอ (ทนต่อความแกว่งกว่า)


# ====================================================================== curves.png
def plot_curves(out: Path, tag: str, baseline_epoch: int, best_epoch: int | None) -> None:
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    surface, ink, ink2, grid = "#fcfcfb", "#0b0b0b", "#52514e", "#e4e3df"
    c1, c2 = "#2a78d6", "#eb6834"                          # categorical slot 1 · 2
    with (out / "train-log.csv").open(encoding="utf-8") as f:
        tl = list(csv.DictReader(f))
    with (out / "val-log.csv").open(encoding="utf-8") as f:
        vl = list(csv.DictReader(f))
    steps = [int(r["step"]) for r in tl]
    tloss = [float(r["train_loss"]) for r in tl]
    ep_of = [int(r["epoch"]) for r in tl]
    epochs = [int(r["epoch"]) for r in vl]
    vloss = [float(r["val_loss"]) for r in vl]
    vmet = [float(r["val_metric"]) for r in vl]
    ep_mean = []
    for e in epochs:                                        # train loss เฉลี่ยต่อ epoch เพื่อเทียบกับ val loss
        xs = [l for l, ee in zip(tloss, ep_of) if ee == e]
        ep_mean.append(sum(xs) / len(xs) if xs else float("nan"))

    plt.rcParams.update({"font.size": 10, "axes.edgecolor": grid, "axes.labelcolor": ink2, "xtick.color": ink2,
                         "ytick.color": ink2, "axes.titlecolor": ink, "axes.titlesize": 11})
    fig, ax = plt.subplots(1, 3, figsize=(15, 4.4), facecolor=surface)
    for a in ax:
        a.set_facecolor(surface)
        a.grid(True, color=grid, linewidth=0.8)
        a.spines[["top", "right"]].set_visible(False)

    a = ax[0]
    a.plot(steps, tloss, color=c1, linewidth=1, alpha=0.35)
    if len(tloss) >= 5:
        k = max(5, len(tloss) // 50)
        sm = [sum(tloss[max(0, i - k + 1):i + 1]) / len(tloss[max(0, i - k + 1):i + 1]) for i in range(len(tloss))]
        a.plot(steps, sm, color=c1, linewidth=2)
    a.set_title("Train loss per optimizer step")
    a.set_xlabel("step")
    a.set_ylabel("loss (box + cls + dfl)")

    a = ax[1]
    a.plot(epochs, ep_mean, color=c1, linewidth=2, marker="o", markersize=4, label="train (epoch mean)")
    a.plot(epochs, vloss, color=c2, linewidth=2, marker="o", markersize=4, label="validation")
    if epochs:
        a.annotate("train", (epochs[-1], ep_mean[-1]), xytext=(6, 0), textcoords="offset points", color=ink2,
                   va="center")
        a.annotate("val", (epochs[-1], vloss[-1]), xytext=(6, 0), textcoords="offset points", color=ink2,
                   va="center")
    a.legend(frameon=False, labelcolor=ink2, loc="upper right")
    a.set_title("Loss per epoch")
    a.set_xlabel("epoch")
    a.set_ylabel("loss (box + cls + dfl)")

    a = ax[2]
    a.plot(epochs, vmet, color=c1, linewidth=2, marker="o", markersize=4)
    for e, lab in ((baseline_epoch, "baseline"), (best_epoch, "best")):
        if e in epochs:
            y = vmet[epochs.index(e)]
            a.axvline(e, color=ink2, linewidth=0.8, linestyle="--")
            a.annotate(f"{lab} (epoch {e})\n{y:.3f}", (e, y), xytext=(4, -28), textcoords="offset points",
                       color=ink, fontsize=9)
    a.set_title("Validation mAP50 per epoch")
    a.set_xlabel("epoch")
    a.set_ylabel("mAP50 (10 classes)")
    a.set_ylim(0, 1)

    fig.suptitle(f"{tag} · YOLO11s fine-tune · construction-site-safety v28", color=ink, fontsize=12)
    fig.tight_layout()
    fig.savefig(out / "curves.png", dpi=110, facecolor=surface)
    plt.close(fig)


# ====================================================================== main
def main() -> None:
    t0 = time.time()
    hw = Path(os.environ.get("HW_HOME", Path.home() / "hw"))
    res = default_results_dir() / "train"
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data", type=Path, default=res / "data.yaml", help="data.yaml จาก prepare_data.py")
    ap.add_argument("--out", type=Path, default=res, help="โฟลเดอร์ผล (results/train)")
    ap.add_argument("--runs", type=Path, default=hw / "runs", help="โฟลเดอร์งานของ Ultralytics (ไม่ commit)")
    ap.add_argument("--model", default=BASE_MODEL, help="โมเดลตั้งต้น (COCO) ห้ามใช้ best.pt ของบทเรียน")
    ap.add_argument("--epochs", type=int, default=50, help="จำนวน epoch ที่วางแผน (ลดอัตโนมัติถ้าไม่ทันงบเวลา)")
    ap.add_argument("--min-epochs", type=int, default=10)
    ap.add_argument("--baseline-epoch", type=int, default=3)
    ap.add_argument("--imgsz", type=int, default=640)
    ap.add_argument("--batch", type=int, default=32)
    ap.add_argument("--nbs", type=int, default=64, help="nominal batch size ของ Ultralytics (accumulate = nbs/batch)")
    ap.add_argument("--optimizer", default="AdamW")
    ap.add_argument("--lr0", type=float, default=0.001)
    ap.add_argument("--lrf", type=float, default=0.01)
    ap.add_argument("--weight-decay", type=float, default=0.0005)
    ap.add_argument("--warmup-epochs", type=float, default=2.0)
    ap.add_argument("--close-mosaic", type=int, default=5)
    ap.add_argument("--patience", type=int, default=100)
    ap.add_argument("--device", default="0", help="GPU ใบเดียว เช่น 0 (หรือ cpu สำหรับทดสอบ)")
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--cache", default="ram", help="ram | disk | false")
    ap.add_argument("--budget-min", type=float, default=55.0, help="ทั้งสคริปต์ต้องจบภายในกี่นาที")
    ap.add_argument("--reserve-s", type=float, default=240.0, help="เวลาที่กันไว้สำหรับ final eval + เลือก threshold")
    ap.add_argument("--hard-reserve-s", type=float, default=180.0, help="หยุดกลาง epoch เมื่อเวลาเหลือน้อยกว่านี้")
    ap.add_argument("--nonce", default=os.environ.get("NONCE"))
    ap.add_argument("--tag", default=None)
    ap.add_argument("--overwrite", action="store_true", help="ยอมเขียนทับ train-log.csv เดิม")
    args = ap.parse_args()

    # ---------------------------------------------------------------- ตรวจก่อนเริ่ม
    if not args.nonce:
        sys.exit("ERROR: ต้องมี NONCE (env NONCE หรือ --nonce)")
    tag = resolve_tag(args.tag, args.nonce)
    seed = seed_from_nonce(args.nonce)
    if "," in str(args.device):
        sys.exit("ERROR: ใช้ GPU ใบเดียว (callback ไม่ทำงานใน DDP)")
    if args.epochs < args.min_epochs:
        sys.exit(f"ERROR: --epochs ต้อง ≥ {args.min_epochs}")
    if Path(args.model).name not in {BASE_MODEL, "yolo11s.yaml"} and not os.environ.get("ALLOW_OTHER_BASE"):
        sys.exit(f"ERROR: โมเดลตั้งต้นต้องเป็น {BASE_MODEL} (โจทย์ข้อ 7 แทร็ก A)")
    data_text = args.data.read_text(encoding="utf-8")
    if any(line.split(":")[0].strip() == "test" for line in data_text.splitlines()):
        sys.exit("ERROR: data.yaml มีคีย์ test · ห้ามใช้ Test Set (รัน prepare_data.py ใหม่)")
    check_phase("train")
    out = args.out
    out.mkdir(parents=True, exist_ok=True)
    if (out / "train-log.csv").exists() and not args.overwrite:
        sys.exit(f"ERROR: มี {out / 'train-log.csv'} อยู่แล้ว · ใช้ --overwrite ถ้าตั้งใจเทรนใหม่")
    wdir = out / "weights"
    wdir.mkdir(parents=True, exist_ok=True)
    for f in ("baseline.pt", "best.pt"):
        (wdir / f).unlink(missing_ok=True)

    # ---------------------------------------------------------------- seed ทุกไลบรารี
    import numpy as np
    import torch
    import ultralytics
    from ultralytics import YOLO
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    os.environ["PYTHONHASHSEED"] = str(seed)
    log(f"tag {tag} · SEED {seed} · ultralytics {ultralytics.__version__} · torch {torch.__version__} · "
        f"cuda {torch.cuda.is_available()}")

    config = {
        "tag": tag, "base_model": BASE_MODEL, "method": "finetune", "seed": seed,
        "epochs": None, "epochs_planned": args.epochs, "min_epochs": args.min_epochs,
        "batch_size": args.batch, "nominal_batch_size": args.nbs, "learning_rate": args.lr0,
        "lr_final_factor": args.lrf, "optimizer": args.optimizer, "weight_decay": args.weight_decay,
        "warmup_epochs": args.warmup_epochs, "close_mosaic": args.close_mosaic, "image_size": args.imgsz,
        "gpus": 1, "device": str(args.device), "conf_threshold": None, "nms_iou": 0.7, "raw_min_conf": 0.10,
        "selected_checkpoint": None, "baseline_checkpoint": f"baseline.pt (จบ epoch {args.baseline_epoch})",
        "dataset": "roboflow-universe-projects/construction-site-safety v28 (train 2,605 · valid 114 · ไม่ใช้ test)",
        "data_yaml_sha256": hashlib.sha256(data_text.encode()).hexdigest(),
        "time_budget_min": args.budget_min, "deterministic": True,
        "framework": f"ultralytics {ultralytics.__version__} · torch {torch.__version__}",
        "status": "training", "started_utc": ts_utc(t0),
    }
    (out / "train-config.json").write_text(json.dumps(config, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    # ---------------------------------------------------------------- เทรน
    logger = RunLogger(args, tag, t0, out, wdir)
    model = YOLO(args.model)
    for ev in ("on_train_start", "on_train_batch_end", "on_model_save", "on_fit_epoch_end"):
        model.add_callback(ev, getattr(logger, ev))
    try:
        model.train(
            data=str(args.data), epochs=args.epochs, imgsz=args.imgsz, batch=args.batch, nbs=args.nbs,
            device=args.device, workers=args.workers, seed=seed, deterministic=True,
            optimizer=args.optimizer, lr0=args.lr0, lrf=args.lrf, weight_decay=args.weight_decay,
            warmup_epochs=args.warmup_epochs, close_mosaic=args.close_mosaic, patience=args.patience,
            cache=False if str(args.cache).lower() in {"false", "0", "no"} else args.cache,
            project=str(args.runs.resolve()), name=f"train-{tag}", exist_ok=False,
            val=True, save=True, plots=False, amp=True, verbose=True,
        )
    finally:
        logger.close()
    trainer = logger.trainer
    train_end = time.time()
    log(f"เทรนจบ {logger.epochs_done} epoch ใน {(train_end - t0) / 60:.1f} นาที · {logger.stop_reason or 'ครบแผน'}")

    best_src = Path(trainer.best) if Path(trainer.best).exists() else Path(trainer.last)
    shutil.copy2(best_src, wdir / "best.pt")
    if not logger.baseline_saved:
        log(f"⚠ ไม่มี baseline.pt (เทรนไม่ถึง epoch {args.baseline_epoch})")
    if logger.epochs_done < args.min_epochs:
        log(f"⚠ เทรนได้ {logger.epochs_done} epoch < {args.min_epochs} ตามที่โจทย์กำหนด")

    # ---------------------------------------------------------------- เลือก conf_threshold จาก validation
    items = val_items(args.data, out / "split.json" if (out / "split.json").exists() else None)
    trained_boxes = predict_boxes(wdir / "best.pt", items, args.imgsz, args.device, 16)
    rows_tr = sweep(trained_boxes, items)
    thr = choose_threshold(rows_tr)
    rows_bl = None
    if logger.baseline_saved:
        rows_bl = sweep(predict_boxes(wdir / "baseline.pt", items, args.imgsz, args.device, 16), items)
    pick_tr = next(r for r in rows_tr if r["conf"] == thr)
    pick_bl = next(r for r in rows_bl if r["conf"] == thr) if rows_bl else None
    log(f"conf_threshold = {thr} · val f1_no_hardhat trained {pick_tr['f1_no_hardhat']:.3f}"
        + (f" · baseline {pick_bl['f1_no_hardhat']:.3f}" if pick_bl else "")
        + f" · status_agreement {pick_tr['status_agreement']:.1f}")

    # ---------------------------------------------------------------- train-config.json · model-card.json · curves.png
    config.update({
        "epochs": logger.epochs_done,
        "epochs_final_plan": trainer.epochs,
        "conf_threshold": thr,
        "conf_selection": {
            "split": "validation (114 ภาพ) เท่านั้น", "weights": "best.pt",
            "rule": "f1_no_hardhat สูงสุด → status_agreement สูงสุด → ค่ากลางของช่วงที่เสมอ",
            "n_val": len(items), "n_val_positive": sum(it["truth"]["NH"] >= 1 for it in items),
            "trained": rows_tr, "baseline_same_grid": rows_bl,
        },
        "selected_checkpoint": f"best.pt (epoch {logger.best_epoch} · fitness บน validation = "
                               f"0.1·mAP50 + 0.9·mAP50-95 สูงสุด)",
        "best_epoch": logger.best_epoch,
        "stop_reason": logger.stop_reason or "ครบจำนวน epoch ตามแผน",
        "epoch_replan": logger.epoch_plan,
        "train_steps": logger.step,
        "status": "done", "finished_utc": ts_utc(),
    })
    (out / "train-config.json").write_text(json.dumps(config, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    files = []
    for name in ("best.pt", "baseline.pt"):
        p = wdir / name
        if p.exists():
            files.append({"name": name, "sha256": sha256_file(p), "bytes": p.stat().st_size})
    card = {
        "tag": tag, "base_model": BASE_MODEL, "train_seconds": round(train_end - t0, 1),
        "best_epoch": logger.best_epoch, "files": files,
        "epochs": logger.epochs_done, "baseline_epoch": args.baseline_epoch, "seed": seed,
        "image_size": args.imgsz, "conf_threshold": thr, "classes": 10,
        "val_best_metrics": {k: round(v, 4) for k, v in logger.best_metrics.items()},
        "val_f1_no_hardhat_at_threshold": {"trained": pick_tr["f1_no_hardhat"],
                                           "baseline": pick_bl["f1_no_hardhat"] if pick_bl else None},
        "dataset": "construction-site-safety v28 (CC BY 4.0)", "ts_utc": ts_utc(),
    }
    (out / "model-card.json").write_text(json.dumps(card, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    try:
        plot_curves(out, tag, args.baseline_epoch, logger.best_epoch)
    except Exception as e:  # กราฟพังต้องไม่ทำให้ผลการเทรนหาย
        log(f"⚠ วาด curves.png ไม่สำเร็จ: {e}")
    total = time.time() - t0
    log(f"เสร็จ · {total / 60:.1f} นาที (งบ {args.budget_min}) · ผล → {out}")
    if total > args.budget_min * 60:
        log("⚠ เกินงบเวลา · ตรวจช่วง train ใน heartbeat (ต้อง ≤ 60 นาที)")


if __name__ == "__main__":
    main()
