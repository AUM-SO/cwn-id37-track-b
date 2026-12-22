#!/usr/bin/env python3
"""VoiceOfCustomer · B13 · unit tests of run_eval.py / score.py without any network.

    python3 -m unittest ai/eval/test_eval.py -v      (or: python3 ai/eval/test_eval.py)
"""
from __future__ import annotations

import contextlib
import csv
import hashlib
import io
import json
import math
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import run_eval  # noqa: E402
import score  # noqa: E402
from common.nonce import NONCE, STUDENT_TAG, order  # noqa: E402
from common.prompt import SYSTEM_PROMPT  # noqa: E402
from loadgen import load_items  # noqa: E402

TAG = STUDENT_TAG


def completion(label: str, conf: int, filler: float = -0.0001) -> bytes:
    """a vLLM-style reply like mock-ai/server.py builds it"""
    lp = 0.0 if conf >= 100 else math.log((conf + 0.5) / 100)
    toks = [('{"', filler), ("label", filler), ('":', filler), (' "', filler), (label, lp), ('"}', filler)]
    return json.dumps({
        "id": "chatcmpl-x", "object": "chat.completion", "model": "voc",
        "choices": [{"index": 0, "finish_reason": "stop",
                     "message": {"role": "assistant", "content": "".join(t for t, _ in toks)},
                     "logprobs": {"content": [{"token": t, "logprob": v, "top_logprobs": []} for t, v in toks]}}],
        "usage": {"prompt_tokens": 50, "completion_tokens": len(toks), "total_tokens": 50 + len(toks)},
    }, ensure_ascii=False).encode("utf-8")


def quiet():
    stack = contextlib.ExitStack()
    stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
    stack.enter_context(contextlib.redirect_stderr(io.StringIO()))
    return stack


def rid(i: int) -> str:
    return hashlib.md5(f"r{i}".encode()).hexdigest()


T0 = 1_766_400_000_000          # 2025-12-22T10:40:00.000Z


def record(i: int, label: str = "neg", conf: int = 80, model: str = "trained", port: int = 8001, **kw) -> dict:
    rec = run_eval.make_record(TAG, f"id{i:02d}", model, status=200, request_id=rid(i),
                               x_upstream=f"127.0.0.1:{port}", t_send_ms=T0 + i * 100, t_recv_ms=T0 + i * 100 + 40,
                               body=completion(label, conf), error=None)
    rec.update(kw)
    return rec


def log_for(rows: list[dict]) -> dict:
    out = {}
    for r in rows:
        if r["request_id"]:
            out[r["request_id"]] = [{"msec": score.parse_iso_ms(r["t_recv"]) / 1000, "upstream": r["x_upstream"],
                                     "status": str(r["status"])}]
    return out


def good_rows(n: int = 8, model: str = "trained") -> list[dict]:
    labels = ["neg", "pos", "neu", "q"]
    return [record(i, labels[i % 4], 40 + i * 7, model=model, port=8001 + i % 2) for i in range(n)]


class MakeRecordTest(unittest.TestCase):
    def test_ok_reply(self):
        r = record(1, "neg", 85)
        self.assertEqual(list(r), list(score.FIELDS))
        self.assertEqual(r["answer"], {"label": "neg", "conf_pct": 85})
        self.assertIsNone(r["error"])
        self.assertEqual([t["token"] for t in r["raw"]["logprobs"]], ["neg"])
        self.assertEqual(r["raw"]["completion_tokens"], 6)
        self.assertEqual(r["raw"]["text"], '{"label": "neg"}')
        self.assertRegex(r["t_send"], score.ISO_MS)

    def test_http_error_keeps_line(self):
        r = run_eval.make_record(TAG, "a", "baseline", status=500, request_id=rid(2), x_upstream="127.0.0.1:8002",
                                 t_send_ms=T0, t_recv_ms=T0 + 5, body=None, error="HTTP 500: poison")
        self.assertIsNone(r["answer"])
        self.assertEqual(r["status"], 500)
        self.assertEqual(r["raw"], {"text": None, "logprobs": [], "completion_tokens": None})

    def test_unparseable_reply(self):
        body = json.dumps({"choices": [{"message": {"content": "I think it is negative"}}],
                           "usage": {"completion_tokens": 7}}).encode()
        r = run_eval.make_record(TAG, "a", "trained", status=200, request_id=rid(3), x_upstream="127.0.0.1:8001",
                                 t_send_ms=T0, t_recv_ms=T0 + 5, body=body, error=None)
        self.assertIsNone(r["answer"])
        self.assertIn("not parseable", r["error"])
        self.assertEqual(r["raw"]["text"], "I think it is negative")
        self.assertEqual(r["status"], 200)

    def test_no_logprobs_is_error(self):
        doc = json.loads(completion("pos", 90))
        del doc["choices"][0]["logprobs"]
        r = run_eval.make_record(TAG, "a", "trained", status=200, request_id=rid(4), x_upstream="127.0.0.1:8001",
                                 t_send_ms=T0, t_recv_ms=T0, body=json.dumps(doc).encode(), error=None)
        self.assertIsNone(r["answer"])
        self.assertIsNotNone(r["error"])

    def test_request_body(self):
        body = json.loads(run_eval.request_bytes("ส่งของช้ามาก", "baseline"))
        self.assertEqual(body["model"], "base")
        self.assertIs(body["stream"], False)
        self.assertEqual(body["temperature"], 0)
        self.assertIs(body["logprobs"], True)
        self.assertEqual(body["top_logprobs"], 1)
        self.assertEqual(body["messages"][0]["content"], SYSTEM_PROMPT)
        self.assertEqual(json.loads(run_eval.request_bytes("x" * 600, "trained"))["model"], "voc")
        self.assertEqual(len(json.loads(run_eval.request_bytes("x" * 600, "trained"))["messages"][1]["content"]), 500)


class RunItemsTest(unittest.TestCase):
    def test_order_concurrency_once(self):
        class It:
            def __init__(self, i):
                self.id, self.text = f"id{i:02d}", "t"
        items = [It(i) for i in range(23)]
        calls, active, peak, lock = [], [0], [0], threading.Lock()

        def ask_one(item):
            with lock:
                calls.append(item.id)
                active[0] += 1
                peak[0] = max(peak[0], active[0])
            time.sleep(0.02 if int(item.id[2:]) % 3 else 0.05)        # replies come back out of order
            with lock:
                active[0] -= 1
            k = int(item.id[2:])
            return record(k, conf=10 + k, port=8001 + k % 2) | {"id": item.id}
        buf = io.StringIO()
        st = run_eval.run_items(items, ask_one, buf, concurrency=4)
        lines = [json.loads(x) for x in buf.getvalue().splitlines()]
        self.assertEqual([r["id"] for r in lines], [it.id for it in items])       # one line per id, in ORDER
        self.assertEqual(sorted(calls), sorted(it.id for it in items))           # each sent exactly once
        self.assertEqual(len(calls), len(set(calls)))
        self.assertEqual(calls[:4], [it.id for it in items[:4]])                 # taken in ORDER
        self.assertEqual(peak[0], 4)
        self.assertEqual(st["per_upstream"], {"127.0.0.1:8001": 12, "127.0.0.1:8002": 11})

    def test_client_crash_becomes_error_line(self):
        class It:
            id, text = "boom", "t"

        def ask_one(item):
            raise RuntimeError("bug")
        ask_one.fixed = {"tag": TAG, "model": "trained"}
        buf = io.StringIO()
        run_eval.run_items([It()], ask_one, buf)
        r = json.loads(buf.getvalue())
        self.assertEqual((r["id"], r["tag"], r["model"], r["answer"], r["status"]), ("boom", TAG, "trained", None, 0))
        self.assertIn("client", r["error"])


class OrderAndItemsTest(unittest.TestCase):
    def test_load_items_in_order(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            ids = [f"x{i}" for i in range(10)]
            rows = []
            for i in ids:
                data = f"[[neg:{50 + len(i)}]] ข้อความ {i}\n".encode()
                (d / f"{i}.txt").write_bytes(data)
                rows.append({"id": i, "sha256": hashlib.sha256(data).hexdigest()})
            with (d / "manifest.csv").open("w", newline="") as f:
                w = csv.DictWriter(f, ["id", "sha256"])
                w.writeheader()
                w.writerows(rows)
            items = load_items(d, d / "manifest.csv", NONCE)
            self.assertEqual([it.id for it in items], order(ids))
            self.assertEqual(order(ids), sorted(ids, key=lambda i: hashlib.sha256(f"{NONCE}:{i}".encode()).hexdigest()))
            self.assertTrue(items[0].text.startswith("[[neg:"))

    def test_refuses_existing_output_and_upstream_url(self):
        with tempfile.TemporaryDirectory() as d:
            out = Path(d) / "predictions.jsonl"
            out.write_text("x\n")
            with self.assertRaises(SystemExit) as cm:
                run_eval.main(["--model", "trained", "--out", str(out), "--hidden-dir", d, "--no-preflight"])
            self.assertIn("already exists", str(cm.exception.code))
            self.assertEqual(out.read_text(), "x\n")
            with self.assertRaises(SystemExit) as cm:
                run_eval.main(["--model", "base", "--url", "http://127.0.0.1:8002/v1/chat/completions",
                               "--out", str(Path(d) / "b.jsonl")])
            self.assertIn("upstream", str(cm.exception.code))


class ScoreCheckTest(unittest.TestCase):
    def check(self, rows, name="predictions.jsonl", log="auto", manifest="auto", any_host=False):
        return score.check_rows(rows, name, manifest_ids=[r["id"] for r in good_rows()] if manifest == "auto" else manifest,
                                tag=TAG, log=log_for(rows) if log == "auto" else log, any_host=any_host, seen_rids={})

    def test_good_file_passes(self):
        rep = self.check(good_rows())
        self.assertTrue(rep["format_ok"], rep["problems"])
        self.assertEqual(rep["request_id_in_log"], 8)
        self.assertEqual(rep["per_upstream"], {"127.0.0.1:8001": 4, "127.0.0.1:8002": 4})

    def test_error_line_is_valid(self):
        rows = good_rows()
        rows[3] = run_eval.make_record(TAG, rows[3]["id"], "trained", status=500, request_id=rid(99),
                                       x_upstream="127.0.0.1:8002", t_send_ms=T0, t_recv_ms=T0 + 3, body=None,
                                       error="HTTP 500: poison")
        rep = self.check(rows)
        self.assertTrue(rep["format_ok"], rep["problems"])
        self.assertEqual(rep["errors"], 1)

    def assertFails(self, rows, needle, **kw):
        rep = self.check(rows, **kw)
        self.assertFalse(rep["format_ok"])
        self.assertTrue(any(needle in p for p in rep["problems"]), rep["problems"])

    def test_missing_and_duplicate_ids(self):
        rows = good_rows()
        self.assertFails(rows[:-1], "missing")
        dup = rows + [dict(rows[0], request_id=rid(50))]
        self.assertFails(dup, "duplicate")

    def test_tag_and_model(self):
        rows = good_rows()
        rows[0]["tag"] = "hw-37x-zzzzzz"
        self.assertFails(rows, "tag")
        self.assertFails(good_rows(model="baseline"), "expected by the file name")

    def test_request_id_rules(self):
        rows = good_rows()
        rows[1]["request_id"] = "ABC"
        self.assertFails(rows, "32 lower-case hex")
        rows = good_rows()
        log = log_for(rows)
        del log[rows[2]["request_id"]]
        self.assertFails(rows, "found 0 time", log=log)
        log = log_for(rows)
        log[rows[2]["request_id"]] *= 2
        self.assertFails(rows, "found 2 time", log=log)
        rows = good_rows()
        rows[4]["request_id"] = None
        self.assertFails(rows, "no request_id")

    def test_upstream_rules(self):
        rows = good_rows()
        rows[0]["x_upstream"] = "127.0.0.1:9001"
        self.assertFails(rows, "not 127.0.0.1:8001")
        rows = good_rows()
        rows[0]["x_upstream"] = "10.0.0.5:8001"
        self.assertFails(rows, "not 127.0.0.1:8001")
        self.assertTrue(self.check(rows, any_host=True)["format_ok"])
        rows = good_rows()
        rows[0]["x_upstream"] = "127.0.0.1:8002, 127.0.0.1:8001"     # NGINX retry: kept as received
        self.assertTrue(self.check(rows)["format_ok"])
        log = log_for(rows)
        log[rows[0]["request_id"]][0]["upstream"] = "127.0.0.1:8001"
        self.assertFails(rows, "$upstream_addr", log=log)

    def test_msec_and_status_against_log(self):
        rows = good_rows()
        log = log_for(rows)
        log[rows[0]["request_id"]][0]["msec"] += 2.5
        self.assertFails(rows, "$msec", log=log)
        log = log_for(rows)
        log[rows[1]["request_id"]][0]["status"] = "502"
        self.assertFails(rows, "in nginx_access.log", log=log)

    def test_times(self):
        rows = good_rows()
        rows[0]["t_send"] = "2026-12-22 10:00:00"
        self.assertFails(rows, "ISO 8601")
        rows = good_rows()
        rows[0]["t_recv"] = "2000-01-01T00:00:00.000Z"
        self.assertFails(rows, "t_recv before t_send", log=None)

    def test_answer_recomputed_from_raw(self):
        rows = good_rows()
        rows[0]["answer"] = {"label": rows[0]["answer"]["label"], "conf_pct": rows[0]["answer"]["conf_pct"] + 1}
        self.assertFails(rows, "recomputed")
        rows = good_rows()
        rows[1]["answer"] = {"label": "q", "conf_pct": 99}
        self.assertFails(rows, "recomputed")
        rows = good_rows()
        rows[2]["raw"]["logprobs"] = []
        self.assertFails(rows, "no logprobs")
        rows = good_rows()
        rows[2]["error"] = "x"
        self.assertFails(rows, "exactly one of answer / error")
        rows = good_rows()
        rows[3]["extra"] = 1
        self.assertFails(rows, "unknown field")

    def test_constant_conf(self):
        rows = [record(i, "neg", 80, port=8001 + i % 2) for i in range(8)]
        self.assertFails(rows, "conf_pct is the same")
        self.assertFails(rows, "logprobs are the same")

    def test_cross_file_request_id_reuse(self):
        a, b = good_rows(model="baseline"), good_rows()
        seen = {}
        log = log_for(a)
        ra = score.check_rows(a, "baseline_predictions.jsonl", manifest_ids=None, tag=TAG, log=log, seen_rids=seen)
        rb = score.check_rows(b, "predictions.jsonl", manifest_ids=None, tag=TAG, log=log, seen_rids=seen)
        self.assertTrue(ra["format_ok"], ra["problems"])
        self.assertFalse(rb["format_ok"])

    def test_access_log_parse(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "nginx_access.log"
            p.write_text(f"{rid(1)}|1766400000.140|127.0.0.1:8001|0.035|0.036|200|POST|/v1/chat/completions|{TAG}\n"
                         f"{rid(2)}|1766400000.240|127.0.0.1:8002, 127.0.0.1:8001|0.035|0.036|200|POST|/v1/chat/completions|{TAG}\n")
            log = score.parse_access_log(p)
            self.assertEqual(log[rid(1)][0], {"msec": 1766400000.14, "upstream": "127.0.0.1:8001", "status": "200"})
            self.assertEqual(log[rid(2)][0]["upstream"], "127.0.0.1:8002, 127.0.0.1:8001")


class MetricsTest(unittest.TestCase):
    def rows_for(self, truth, pred):
        out = []
        for i, (t, pl) in enumerate(zip(truth, pred)):
            r = record(i, pl or "neu", 50 + i)
            if pl is None:
                r["answer"], r["error"] = None, "HTTP 500"
            r["truth"] = {"label": t}
            out.append(r)
        return out

    def test_problem_section6_example(self):
        truth = ["neg", "neg", "neg", "neu", "neu", "pos", "pos", "q"]
        pred = ["neg", "neg", "neu", "neu", "neg", "pos", "neu", "q"]
        m, missing = score.metrics_for(self.rows_for(truth, pred), {})
        self.assertEqual(missing, 0)
        self.assertEqual((m["macro_f1"], m["recall_neg"], m["accuracy_pct"]), (0.683, 0.667, 62.5))

    def test_null_and_unknown_label_are_wrong_not_fp(self):
        truth = ["neg", "pos", "q", "neu"]
        rows = self.rows_for(truth, ["neg", None, "xx", "neu"])
        m, _ = score.metrics_for(rows, {})
        self.assertEqual(m["accuracy_pct"], 50.0)
        self.assertEqual(m["per_class"]["pos"]["fn"], 1)
        self.assertEqual(sum(d["fp"] for d in m["per_class"].values()), 0)
        self.assertEqual(m["errors"], 1)

    def test_truth_files(self):
        with tempfile.TemporaryDirectory() as d:
            j = Path(d) / "t.jsonl"
            j.write_text('{"id": "a", "truth": {"label": "neg"}}\n{"id": "b", "label": "Q "}\n')
            self.assertEqual(score.load_truth(j), {"a": "neg", "b": "q"})
            c = Path(d) / "t.csv"
            c.write_text("id,label\na,pos\nb,neu\n")
            self.assertEqual(score.load_truth(c), {"a": "pos", "b": "neu"})

    def test_main_end_to_end_files(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            base = [record(i, ["neg", "pos", "neu", "q"][i % 4], 30 + i, model="baseline", port=8001 + i % 2)
                    for i in range(8)]
            trained = [record(i + 100, ["neg", "pos", "neu", "q"][i % 4], 60 + i, port=8001 + i % 2) | {"id": f"id{i:02d}"}
                       for i in range(8)]
            (d / "baseline_predictions.jsonl").write_text("".join(json.dumps(r) + "\n" for r in base))
            (d / "predictions.jsonl").write_text("".join(json.dumps(r) + "\n" for r in trained))
            with (d / "manifest.csv").open("w") as f:
                f.write("id,sha256\n" + "".join(f"id{i:02d},\n" for i in range(8)))
            with (d / "nginx_access.log").open("w") as f:
                for r in base + trained:
                    f.write(f"{r['request_id']}|{score.parse_iso_ms(r['t_recv']) / 1000:.3f}|{r['x_upstream']}|0.03|0.04|"
                            f"200|POST|/v1/chat/completions|{TAG}\n")
            truth = d / "truth.jsonl"
            truth.write_text("".join(json.dumps({"id": f"id{i:02d}", "label": ["neg", "pos", "neu", "q"][i % 4]}) + "\n"
                                     for i in range(8)))
            out = d / "report.json"
            with quiet():
                rc = score.main([str(d / "baseline_predictions.jsonl"), str(d / "predictions.jsonl"), "--manifest",
                                 str(d / "manifest.csv"), "--access-log", str(d / "nginx_access.log"), "--truth",
                                 str(truth), "--out", str(out), "--tag", TAG])
            rep = json.loads(out.read_text())
            self.assertEqual(rc, 0, rep)
            self.assertEqual(rep["files"][1]["metrics"]["macro_f1"], 1.0)
            self.assertEqual(rep["macro_f1_gain"], 0.0)
            with quiet():
                rc = score.main([str(d / "predictions.jsonl"), "--manifest", str(d / "manifest.csv"),
                                 "--access-log", str(d / "missing.log"), "--tag", TAG])
            self.assertEqual(rc, 1)                        # K7 cannot be checked -> FAIL


if __name__ == "__main__":
    unittest.main(verbosity=2)
