"""Unit tests of the non-GPU parts of ai/train (prepare_data.py · train.py · eval_val.py).

Run:  python3 -m unittest ai/train/test_train.py -v        (standard library only; matplotlib/pyarrow tests
                                                             are skipped when those are not installed)
"""
import contextlib
import hashlib
import io
import json
import math
import os
import random
import re
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "common"))
sys.path.insert(0, str(HERE))

import eval_val as ev  # noqa: E402
import prepare_data as pd  # noqa: E402
import train as tr  # noqa: E402
from nonce import SEED  # noqa: E402
from prompt import LABELS, SYSTEM_PROMPT  # noqa: E402

try:
    import matplotlib  # noqa: F401
    HAVE_MPL = True
except ImportError:
    HAVE_MPL = False
try:
    import pyarrow  # noqa: F401
    HAVE_ARROW = True
except ImportError:
    HAVE_ARROW = False


def fake_split_data(seed=7):
    """Synthetic train/validation columns with the real sizes."""
    rng = random.Random(seed)
    out = {}
    for name, n in pd.SPLIT_SIZE.items():
        texts = [f"  {name} ข้อความ {i} " + "ก" * rng.randint(0, 600) + " " for i in range(n)]
        cats = [rng.choice([0, 1, 1, 1, 2, 2, 3]) for _ in range(n)]
        out[name] = (texts, cats)
    return out


class PrepareData(unittest.TestCase):
    def test_formula(self):
        rows = pd.select_rows(21628, 8000)
        self.assertEqual(rows, sorted(random.Random(SEED).sample(range(21628), 8000)))
        self.assertEqual(len(rows), 8000)
        self.assertEqual(len(set(rows)), 8000)
        val = pd.select_rows(2404, 800)
        self.assertEqual(val, sorted(random.Random(SEED).sample(range(2404), 800)))
        self.assertEqual(SEED, int(hashlib.sha256(b"01an7lyf64w2").hexdigest()[:8], 16))

    def test_ids_hash_and_cut(self):
        self.assertEqual(pd.make_id("train", 123), "train-000123")
        self.assertEqual(pd.make_id("validation", 45), "val-000045")
        self.assertEqual(pd.text_sha256("  สวัสดี \n"), hashlib.sha256("สวัสดี".encode()).hexdigest())
        self.assertEqual(len(pd.clean_text(" " + "ก" * 700)), 500)
        self.assertEqual(pd.clean_text("  ab  "), "ab")

    def test_build_split_and_verify(self):
        data = fake_split_data()
        train = pd.build_items("train", *data["train"], pd.select_rows(21628, 8000))
        val = pd.build_items("validation", *data["validation"], pd.select_rows(2404, 800))
        self.assertEqual((len(train), len(val)), (8000, 800))
        self.assertTrue(all(len(it["text"]) <= 500 for it in train + val))
        self.assertTrue(all(it["label"] in LABELS for it in train))
        sp = pd.build_split(train, val)
        self.assertEqual(sp["seed"], SEED)
        self.assertEqual(set(sp["train"][0]), {"id", "row", "sha256"})
        self.assertRegex(sp["train"][0]["id"], r"^train-\d{6}$")
        self.assertRegex(sp["val"][0]["id"], r"^val-\d{6}$")
        pd.verify_split(sp)
        bad = json.loads(json.dumps(sp))
        bad["train"][0]["row"] += 1
        with self.assertRaises(ValueError):
            pd.verify_split(bad)
        self.assertFalse(sp["test_split_used"])

    def test_bad_category_rejected(self):
        with self.assertRaises(ValueError):
            pd.build_items("train", ["x"], [9], [0])

    def test_duplicates_reported_not_removed(self):
        train = [{"id": "train-000001", "sha256": pd.text_sha256("ซ้ำ"), "text": "ซ้ำ", "chars": 3},
                 {"id": "train-000002", "sha256": pd.text_sha256("ไม่ซ้ำ"), "text": "ไม่ซ้ำ", "chars": 6},
                 {"id": "train-000003", "sha256": pd.text_sha256("ไม่ซ้ำ"), "text": "ไม่ซ้ำ", "chars": 6}]
        val = [{"id": "val-000001", "sha256": pd.text_sha256("ไม่ซ้ำ"), "text": "ไม่ซ้ำ", "chars": 6}]
        with tempfile.TemporaryDirectory() as d:
            Path(d, "h1.txt").write_text(" ซ้ำ\n", encoding="utf-8")
            Path(d, "h2.txt").write_text("อื่น", encoding="utf-8")
            hidden = pd.hidden_hashes(Path(d))
        rep = pd.duplicate_report(train, val, hidden)
        self.assertEqual(rep["train_in_hidden"], [{"id": "train-000001", "hidden_id": "h1"}])
        self.assertEqual(rep["val_in_hidden"], [])
        self.assertEqual(rep["train_internal_extra_copies"], 1)
        self.assertEqual(rep["val_in_train"], 1)
        self.assertEqual(len(train), 3)                       # nothing removed

    def test_data_card_and_prompt_md(self):
        data = fake_split_data()
        train = pd.build_items("train", *data["train"], pd.select_rows(21628, 8000))
        val = pd.build_items("validation", *data["validation"], pd.select_rows(2404, 800))
        rep = pd.duplicate_report(train, val, {})
        card = pd.data_card(train, val, rep, {"revision": "x", "n_train_split": 21628, "n_val_split": 2404,
                                              "ts_utc": "t"})
        self.assertIn("**8,000**", card)
        self.assertIn("**800**", card)
        for lab in LABELS:
            self.assertIn(f"| `{lab}` |", card)
        self.assertIn("`test` not downloaded", card)
        self.assertIn("not checked yet", card)
        md = pd.prompt_md()
        self.assertIn("```text\n" + SYSTEM_PROMPT + "\n```", md)
        self.assertIn('"max_tokens": 16', md)

    @unittest.skipUnless(HAVE_ARROW, "pyarrow not installed")
    def test_main_with_local_parquet(self):
        import pyarrow as pa
        import pyarrow.parquet as pq
        data = fake_split_data()
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            for name, (texts, cats) in data.items():
                pq.write_table(pa.table({"texts": texts, "category": cats}), d / f"{name}.parquet")
            with contextlib.redirect_stdout(io.StringIO()):
                pd.main(["--out", str(d / "res"), "--data-dir", str(d / "data"),
                         "--train-parquet", str(d / "train.parquet"), "--val-parquet", str(d / "validation.parquet")])
            sp = json.loads((d / "res" / "split.json").read_text(encoding="utf-8"))
            self.assertEqual((len(sp["train"]), len(sp["val"])), (8000, 800))
            items = pd.load_items(d / "data", d / "res" / "split.json", "train")
            self.assertEqual(len(items), 8000)
            self.assertTrue((d / "res" / "DATA-CARD.md").exists() and (d / "res" / "prompt.md").exists())


class Metrics(unittest.TestCase):
    def test_hand_example_from_problem(self):
        truth = ["neg", "neg", "neg", "neu", "neu", "pos", "pos", "q"]
        pred = ["neg", "neg", "neu", "neu", "neg", "pos", "neu", "q"]
        m = ev.compute_metrics(truth, pred)
        self.assertEqual(m["macro_f1"], 0.683)
        self.assertEqual(m["recall_neg"], 0.667)
        self.assertEqual(m["accuracy_pct"], 62.5)

    def test_null_and_unknown_are_fn_only(self):
        m = ev.compute_metrics(["neg", "pos"], [None, "xx"])
        self.assertEqual(m["per_class"]["neg"]["fn"], 1)
        self.assertEqual(sum(d["fp"] for d in m["per_class"].values()), 0)
        self.assertEqual(m["macro_f1"], 0.0)
        self.assertEqual(ev.pred_label({"label": "xx", "conf_pct": 50}), None)
        self.assertEqual(ev.pred_label(None), None)

    def test_macro_only_over_present_classes(self):
        m = ev.compute_metrics(["neg", "neu"], ["neg", "neu"])
        self.assertEqual(m["macro_f1"], 1.0)

    def test_round_half_up(self):
        self.assertEqual(ev.round_half_up(0.6835, 3), 0.684)
        self.assertEqual(ev.round_half_up(62.45, 1), 62.5)


def completion(label, lp=-0.1):
    toks = [("{\"", -0.0001), ("label", -0.0001), ("\":", -0.0001), (" \"", -0.0001), (label, lp), ("\"}", -0.0001)]
    return {"choices": [{"message": {"content": "".join(t for t, _ in toks)},
                         "logprobs": {"content": [{"token": t, "logprob": v} for t, v in toks]}}],
            "usage": {"completion_tokens": 7}}


class FakeVLLM(BaseHTTPRequestHandler):
    calls = []

    def log_message(self, *a):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        FakeVLLM.calls.append((self.headers.get("Authorization"), body))
        text = body["messages"][1]["content"]
        if "broken" in text:
            out, code = {"choices": [{"message": {"content": "not json"}}]}, 200
        elif "fail" in text:
            out, code = {"error": "boom"}, 500
        else:
            out, code = completion("neg" if body["model"] == "voc" else "neu"), 200
        data = json.dumps(out).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("X-Request-Id", "%032x" % random.getrandbits(128))
        self.send_header("X-Upstream", "127.0.0.1:8001")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class EvalVal(unittest.TestCase):
    def test_record_schema(self):
        res = {"status": 200, "request_id": "a" * 32, "x_upstream": "127.0.0.1:8002", "body": completion("neg"),
               "error": None, "t_send": 1.0, "t_recv": 1.5}
        r = ev.make_record("hw-37b-01an7l", {"id": "val-000001", "label": "neg"}, "trained", res)
        self.assertEqual(set(r), {"tag", "id", "model", "request_id", "x_upstream", "t_send", "t_recv", "status",
                                  "raw", "answer", "truth", "error"})
        self.assertEqual(r["answer"], {"label": "neg", "conf_pct": 90})
        self.assertEqual(r["truth"], {"label": "neg"})
        self.assertRegex(r["t_send"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")
        self.assertIsNone(r["error"])
        bad = dict(res, status=503, body=None, error="HTTP 503: x")
        r = ev.make_record("hw-37b-01an7l", {"id": "val-000001", "label": "neg"}, "baseline", bad)
        self.assertIsNone(r["answer"])
        self.assertEqual(r["status"], 503)

    def test_end_to_end_with_fake_server(self):
        srv = ThreadingHTTPServer(("127.0.0.1", 0), FakeVLLM)
        th = threading.Thread(target=srv.serve_forever, daemon=True)
        th.start()
        FakeVLLM.calls = []
        try:
            with tempfile.TemporaryDirectory() as d:
                d = Path(d)
                (d / "data").mkdir()
                items = [{"id": f"val-{i:06d}", "row": i, "label": lab, "text": txt,
                          "sha256": pd.text_sha256(txt)}
                         for i, (lab, txt) in enumerate([("neg", "ส่งช้ามาก"), ("neu", "ถึงแล้ว"),
                                                         ("neg", "broken reply"), ("q", "fail please")])]
                pd.write_jsonl(d / "data" / "val.jsonl", items)
                out = d / "val_predictions.jsonl"
                argv = ["--url", f"http://127.0.0.1:{srv.server_port}", "--data-dir", str(d / "data"),
                        "--split", str(d / "none.json"), "--out", str(out)]
                os.environ["AI_API_KEY"] = "k-test"
                with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                    ev.main(argv)
                    ev.main(argv)                                 # second run: nothing is sent again
                rows = [json.loads(x) for x in out.read_text(encoding="utf-8").splitlines()]
                self.assertEqual(len(rows), 8)
                self.assertEqual(len(FakeVLLM.calls), 8)
                self.assertTrue(all(a == "Bearer k-test" for a, _ in FakeVLLM.calls))
                self.assertEqual({b["model"] for _, b in FakeVLLM.calls}, {"base", "voc"})
                self.assertTrue(all(b["max_tokens"] == 16 and b["temperature"] == 0 for _, b in FakeVLLM.calls))
                self.assertEqual({(r["model"], r["id"]) for r in rows},
                                 {(m, it["id"]) for m in ("baseline", "trained") for it in items})
                errs = {r["id"]: r for r in rows if r["error"]}
                self.assertEqual(set(errs), {"val-000002", "val-000003"})
                self.assertEqual(errs["val-000003"]["status"], 500)
                self.assertTrue(all(re.fullmatch(r"[0-9a-f]{32}", r["request_id"]) for r in rows))
                m = json.loads((d / "val_metrics.json").read_text(encoding="utf-8"))["metrics"]
                # trained answers neg, baseline neu: each gets 1 of the 2 answered right, the 2 errors count as wrong
                self.assertEqual(m["trained"]["accuracy_pct"], 25.0)
                self.assertEqual(m["baseline"]["accuracy_pct"], 25.0)
                self.assertEqual(m["trained"]["errors"], 2)
        finally:
            os.environ.pop("AI_API_KEY", None)
            srv.shutdown()
            srv.server_close()


class FakeTok:
    """Character-level tokenizer with <|im_start|>/<|im_end|> as single tokens and a Qwen-like chat template."""
    SPECIAL = {"<|im_start|>": 1, "<|im_end|>": 2}
    pad_token_id = 0

    def __call__(self, text, add_special_tokens=False):
        ids = []
        for part in re.split(r"(<\|im_start\|>|<\|im_end\|>)", text):
            if part in self.SPECIAL:
                ids.append(self.SPECIAL[part])
            else:
                ids += [ord(c) + 10 for c in part]
        return {"input_ids": ids}

    def apply_chat_template(self, messages, tokenize=False, add_generation_prompt=False):
        s = "".join(f"<|im_start|>{m['role']}\n{m['content']}<|im_end|>\n" for m in messages)
        return s + ("<|im_start|>assistant\n" if add_generation_prompt else "")


class TrainHelpers(unittest.TestCase):
    def test_answer_text_parses(self):
        from answer import label_from_text
        for lab in LABELS:
            self.assertEqual(tr.answer_text(lab), '{"label": "%s"}' % lab)
            self.assertEqual(label_from_text(tr.answer_text(lab)), lab)

    def test_class_weights(self):
        labels = ["neu"] * 540 + ["neg"] * 260 + ["pos"] * 180 + ["q"] * 20
        w = tr.class_weights(labels, cap=4.0)
        self.assertAlmostEqual(max(w.values()) / min(w.values()), 4.0)
        self.assertAlmostEqual(sum(w[x] for x in labels) / len(labels), 1.0)
        self.assertLess(w["neu"], w["neg"])
        self.assertLess(w["neg"], w["pos"])
        self.assertLessEqual(w["pos"], w["q"])
        w2 = tr.class_weights(["neu"] * 10 + ["neg"] * 10, cap=4.0)
        self.assertEqual(w2["q"], 0.0)
        self.assertAlmostEqual(w2["neu"], 1.0)

    def test_length_grouping(self):
        rng = random.Random(1)
        lengths = [rng.randint(20, 500) for _ in range(1000)]
        b = tr.length_grouped_batches(lengths, 16, 42)
        flat = [i for x in b for i in x]
        self.assertEqual(sorted(flat), list(range(1000)))
        self.assertEqual(max(lengths[i] for i in b[0]), max(lengths))
        self.assertEqual(b, tr.length_grouped_batches(lengths, 16, 42))
        self.assertNotEqual(b, tr.length_grouped_batches(lengths, 16, 43))
        grouped = sum(tr.padded_tokens(x, lengths) for x in b)
        rnd = list(range(1000))
        random.Random(0).shuffle(rnd)
        plain = sum(tr.padded_tokens(rnd[i:i + 16], lengths) for i in range(0, 1000, 16))
        self.assertLess(grouped, plain * 0.8)                 # grouping really saves padding

    def test_lr_schedule(self):
        self.assertAlmostEqual(tr.lr_factor(0, 10, 100), 0.1)
        self.assertAlmostEqual(tr.lr_factor(9, 10, 100), 1.0)
        self.assertAlmostEqual(tr.lr_factor(10, 10, 100), 1.0)
        self.assertAlmostEqual(tr.lr_factor(55, 10, 100), 0.5)
        self.assertAlmostEqual(tr.lr_factor(100, 10, 100), 0.0)

    def test_plan_steps(self):
        ends = {10, 20, 30}
        # everything fits: 30 × 1 s + 3 validations × 5 s = 45 s
        self.assertEqual(tr.plan_steps(0, [1.0] * 30, ends, 45.0, 5.0, 30), 30)
        # 40 s: 2 epochs (20 + 10 s) leave 10 s → 5 more steps + the final validation
        self.assertEqual(tr.plan_steps(0, [1.0] * 30, ends, 40.0, 5.0, 30), 25)
        self.assertEqual(tr.plan_steps(0, [1.0] * 30, ends, 3.0, 5.0, 30), 0)
        self.assertEqual(tr.plan_steps(12, [1.0] * 18, ends, 100.0, 5.0, 30), 30)
        self.assertEqual(tr.plan_steps(0, [1.0] * 30, ends, 1000.0, 5.0, 20), 20)

    def test_better(self):
        self.assertTrue(tr.better((0.5, 1.0), None))
        self.assertTrue(tr.better((0.6, 9.0), (0.5, 1.0)))
        self.assertFalse(tr.better((0.5, 1.0), (0.5, 1.0)))
        self.assertTrue(tr.better((0.5, 0.9), (0.5, 1.0)))

    def test_candidate_split(self):
        tok = FakeTok()
        cands = {lab: tok(tr.answer_text(lab) + tr.END_TOKEN)["input_ids"] for lab in LABELS}
        k, first = tr.candidate_split(cands)
        self.assertEqual(k, len('{"label": "'))
        self.assertIsNone(first)                              # char level: neu / neg share "n" → slow path
        words = {lab: [5, 6, 100 + i, 7, 2] for i, lab in enumerate(LABELS)}   # Qwen-like: 1 token per label
        self.assertEqual(tr.candidate_split(words), (2, {lab: 100 + i for i, lab in enumerate(LABELS)}))
        # 'a' and 'b' share the token at k=1 → no single deciding position → slow path
        self.assertEqual(tr.candidate_split({"a": [1, 2, 3], "b": [1, 2, 4], "c": [1, 3]}), (1, None))
        self.assertEqual(tr.candidate_split({"a": [1, 2], "b": [1, 3]}), (1, {"a": 2, "b": 3}))

    def test_build_example_masks_prompt(self):
        tok = FakeTok()
        ex = tr.build_example(tok, "ส่งของช้ามาก", "neg", 1024)
        prompt = tok.apply_chat_template([{"role": "system", "content": SYSTEM_PROMPT},
                                          {"role": "user", "content": "ส่งของช้ามาก"}], add_generation_prompt=True)
        p = tok(prompt)["input_ids"]
        self.assertEqual(ex["input_ids"][:len(p)], p)
        self.assertEqual(ex["prompt_len"], len(p))
        self.assertTrue(all(x == -100 for x in ex["labels"][:len(p)]))
        comp = tok('{"label": "neg"}<|im_end|>')["input_ids"]
        self.assertEqual(ex["labels"][len(p):], comp)
        self.assertEqual(ex["input_ids"][len(p):], comp)
        self.assertEqual(ex["input_ids"][-1], FakeTok.SPECIAL["<|im_end|>"])
        short = tr.build_example(tok, "ก" * 500, "q", len(p) + 100)
        self.assertLessEqual(len(short["input_ids"]), len(p) + 100)
        self.assertGreater(short["cut"], 0)

    def test_tar_is_deterministic(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            (d / "adapter").mkdir()
            (d / "adapter" / "adapter_config.json").write_text('{"r": 16}')
            (d / "adapter" / "adapter_model.safetensors").write_bytes(os.urandom(1000))
            tr.deterministic_tar_gz(d / "adapter", d / "a.tar.gz")
            h1 = tr.sha256_file(d / "a.tar.gz")
            os.utime(d / "adapter" / "adapter_config.json", (1, 1))
            tr.deterministic_tar_gz(d / "adapter", d / "b.tar.gz")
            self.assertEqual(h1, tr.sha256_file(d / "b.tar.gz"))
            import tarfile
            with tarfile.open(d / "a.tar.gz") as t:
                self.assertEqual(t.getnames(), ["adapter/adapter_config.json", "adapter/adapter_model.safetensors"])

    def test_csv_log_flushes(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "train-log.csv"
            lg = tr.CsvLog(p, tr.TRAIN_LOG_COLS)
            lg.row(["hw-37b-01an7l", "2026-12-22T00:00:00.000Z", 1, 1, "0.5", "2e-4", 1000])
            self.assertEqual(p.read_text().splitlines(),
                             ["tag,ts_utc,step,epoch,train_loss,lr,gpu_mem_mb",
                              "hw-37b-01an7l,2026-12-22T00:00:00.000Z,1,1,0.5,2e-4,1000"])
            lg.close()
        self.assertEqual(tr.VAL_LOG_COLS, ["tag", "ts_utc", "epoch", "step", "val_loss", "val_metric"])

    def test_args_defaults_and_checks(self):
        a = tr.parse_args([])
        self.assertEqual((a.epochs, a.rank, a.batch, a.lr, a.max_minutes, a.grad_accum),
                         (3, 16, 16, 2e-4, 45.0, 1))
        self.assertEqual(a.out.name, "train")
        s = tr.parse_args(["--smoke"])
        self.assertEqual(s.out.name, "train-smoke")
        self.assertLessEqual(s.max_minutes, 15)
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            tr.check_args(tr.parse_args(["--rank", "32"]))
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            tr.check_args(tr.parse_args(["--max-minutes", "70"]))

    @unittest.skipUnless(HAVE_MPL, "matplotlib not installed")
    def test_plot_curves(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            tl = tr.CsvLog(d / "train-log.csv", tr.TRAIN_LOG_COLS)
            for s in range(1, 61):
                tl.row(["t", "x", s, 1 + (s - 1) // 20, f"{2 / math.sqrt(s):.4f}", "1e-4", 1])
            tl.close()
            vl = tr.CsvLog(d / "val-log.csv", tr.VAL_LOG_COLS)
            for e, (l, f) in enumerate([(0.5, 0.55), (0.45, 0.6), (0.47, 0.58)], start=1):
                vl.row(["t", "x", e, e * 20, l, f])
            vl.close()
            tr.plot_curves(d, "hw-37b-01an7l", 2, "test")
            self.assertGreater((d / "curves.png").stat().st_size, 10_000)


class NoTrackAWords(unittest.TestCase):
    def test_no_leftover_words(self):
        # words of the old track, assembled so this file itself stays free of them
        words = ["site" + "gate", "ไซ" + "ต์", "hw-" + "37a", "qc" + "99yz", "/v1/" + "detect", "yo" + "lo"]
        bad = re.compile("|".join(re.escape(w) for w in words), re.I)
        for p in sorted(HERE.glob("*.py")):
            if p.name == Path(__file__).name:
                continue
            with self.subTest(p.name):
                self.assertIsNone(bad.search(p.read_text(encoding="utf-8")))


if __name__ == "__main__":
    unittest.main()
