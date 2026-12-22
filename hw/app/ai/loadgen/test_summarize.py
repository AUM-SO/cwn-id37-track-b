#!/usr/bin/env python3
"""Unit tests of summarize.py (known answers) and of the KILLED_PORTS parsing of failover.py.

    python3 -m unittest ai/loadgen/test_summarize.py -v        # or: python3 ai/loadgen/test_summarize.py
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import summarize as S  # noqa: E402
from failover import n_users_from_capacity, parse_kill_output, parse_ports  # noqa: E402

TAG = "hw-37b-01an7l"
T0 = S.ms("2026-12-22T10:00:00.000Z")


def rec(config: str, n: int, run: int, level_start: int, start_ms: int, ttft: int | None = 100,
        dur: int | None = 500, ct: int | None = 16, status: int = 200, broken: bool = False,
        error: str | None = None, user: int = 0) -> dict:
    """one raw line as loadgen.py writes it; times relative to level_start in ms"""
    ts = level_start + start_ms
    tf = None if ttft is None else ts + ttft
    te = None if (dur is None or tf is None) else tf + dur
    return {"tag": TAG, "config": config, "n": n, "run": run, "user": user, "item_id": f"id{start_ms}",
            "level_start": S.iso(level_start), "t_start": S.iso(ts), "t_first": S.iso(tf), "t_end": S.iso(te),
            "status": status, "request_id": "0" * 32, "x_upstream": "127.0.0.1:8001", "completion_tokens": ct,
            "stream_broken": broken, "error": error}


def prep(rows):
    return [S.prepare(dict(r)) for r in rows]


class NearestRank(unittest.TestCase):
    def test_readme_example(self):
        xs = list(range(1, 21))                 # 20 values: p95 = 19th, p5 = 1st
        self.assertEqual(S.nearest_rank(xs, 0.95), 19)
        self.assertEqual(S.nearest_rank(xs, 0.05), 1)
        self.assertEqual(S.nearest_rank([7], 0.95), 7)
        self.assertIsNone(S.nearest_rank([], 0.5))
        self.assertEqual(S.nearest_rank(list(range(1, 101)), 0.95), 95)
        self.assertEqual(S.nearest_rank(list(range(1, 101)), 0.05), 5)

    def test_time_parse(self):
        self.assertEqual(S.ms("2026-12-22T10:00:00.123Z") - T0, 123)
        self.assertEqual(S.iso(T0 + 45), "2026-12-22T10:00:00.045Z")


class Level(unittest.TestCase):
    def build(self):
        ls = T0
        rows = [rec("c1", 1, 1, ls, 2_000)]                       # warm-up: not counted
        rows.append(rec("c1", 1, 1, ls, 70_000))                   # = level_start + 70 s: not counted
        rows.append(rec("c1", 1, 1, ls, 9_999))                    # just before the window: not counted
        # 20 counted successes, ttft 100..2000 ms; ct 16, (t_end - t_first) = 1000 ms -> 15 tok/s ... varied
        for i in range(20):
            dur = 1000 if i else 500                               # one fast stream: 30 tok/s
            rows.append(rec("c1", 1, 1, ls, 10_000 + i * 2_000, ttft=100 * (i + 1), dur=dur))
        return rows

    def test_known_answer(self):
        lv = S.level_summary(prep(self.build()))
        self.assertEqual(lv["requests"], 20)
        self.assertEqual(lv["errors"], 0)
        self.assertEqual(lv["ttft_p95_ms"], 1900)                 # 19th of 100..2000
        self.assertEqual(lv["speed_p5_tps"], 15.0)                # (16-1)/1.0 s, 1st of the sorted 20
        self.assertEqual(lv["throughput_rps"], round(20 / 60, 3))
        self.assertEqual(lv["tokens_per_s"], round(20 * 16 / 60, 3))
        self.assertEqual(lv["error_rate_pct"], 0.0)
        self.assertTrue(lv["pass"])                               # 1900 <= 2000 and 15.0 >= 15.0
        self.assertEqual(lv["sent_total"], 23)

    def test_ttft_over_slo_fails(self):
        rows = self.build()
        rows.append(rec("c1", 1, 1, T0, 50_000, ttft=2001))
        rows.append(rec("c1", 1, 1, T0, 51_000, ttft=2500))       # 22 ok -> p95 = 21st = 2001
        lv = S.level_summary(prep(rows))
        self.assertEqual(lv["ttft_p95_ms"], 2001)
        self.assertFalse(lv["pass"])

    def test_speed_under_slo_fails(self):
        rows = self.build()
        rows.append(rec("c1", 1, 1, T0, 50_500, dur=1001))       # 15/1.001 = 14.985 tok/s
        rows.append(rec("c1", 1, 1, T0, 51_500, dur=1002))       # 15/1.002 = 14.970 tok/s = slowest
        lv = S.level_summary(prep(rows))                           # 22 ok -> p5 = ceil(1.1) = 2nd smallest
        self.assertEqual(lv["speed_p5_tps"], round(15 / 1.001, 3))
        self.assertFalse(lv["pass"])

    def test_every_error_kind(self):
        ls = T0
        ok = [rec("c2", 4, 1, ls, 10_000 + i * 100) for i in range(94)]
        bad = [rec("c2", 4, 1, ls, 20_000, status=503, ttft=None),                 # HTTP not 200
               rec("c2", 4, 1, ls, 20_100, status=0, ttft=None, error="timeout"),  # timeout
               rec("c2", 4, 1, ls, 20_200, broken=True, dur=None),                 # stream ended before [DONE]
               rec("c2", 4, 1, ls, 20_300, ct=1),                                  # completion_tokens < 2
               rec("c2", 4, 1, ls, 20_400, ct=None),                               # no usage chunk
               rec("c2", 4, 1, ls, 20_500, error="sse error event")]
        lv = S.level_summary(prep(ok + bad))
        self.assertEqual(lv["requests"], 100)
        self.assertEqual(lv["errors"], 6)
        self.assertEqual(lv["error_rate_pct"], 6.0)
        self.assertEqual(lv["stream_broken"], 1)
        self.assertEqual(lv["throughput_rps"], round(94 / 60, 3))
        self.assertFalse(lv["pass"])

    def test_error_rate_exactly_one_percent_fails(self):
        ls = T0
        rows = [rec("c2", 8, 1, ls, 10_000 + i * 100) for i in range(99)]
        rows.append(rec("c2", 8, 1, ls, 30_000, status=502, ttft=None))
        lv = S.level_summary(prep(rows))
        self.assertEqual(lv["error_rate_pct"], 1.0)
        self.assertFalse(lv["pass"])                               # < 1 % is required
        rows.append(rec("c2", 8, 1, ls, 30_100))                   # 1 / 101 = 0.99 % -> pass
        self.assertTrue(S.level_summary(prep(rows))["pass"])

    def test_same_as_loadgen_level_stats(self):
        """summarize.py and loadgen.py must give the same statistics for the same records"""
        try:
            import loadgen
        except Exception as exc:                                   # pragma: no cover
            self.skipTest(f"loadgen not importable: {exc}")
        rows = self.build() + [rec("c1", 1, 1, T0, 40_000, status=0, ttft=None, error="x"),
                               rec("c1", 1, 1, T0, 41_000, dur=3)]
        recs = []
        for r in rows:
            x = dict(r)
            x["_t_start_ms"], x["_t_first_ms"], x["_t_end_ms"] = S.ms(r["t_start"]), S.ms(r["t_first"]), S.ms(r["t_end"])
            recs.append(x)
        a = loadgen.level_stats(recs, T0)
        b = S.level_summary(prep(rows))
        for k in ("requests", "errors", "error_rate_pct", "ttft_p95_ms", "speed_p5_tps", "throughput_rps",
                  "tokens_per_s", "stream_broken", "pass"):
            self.assertEqual(a[k], b[k], k)


class Capacity(unittest.TestCase):
    def level(self, cfg, n, run, ls, passed):
        ttft = 300 if passed else 5000
        return [rec(cfg, n, run, ls, 10_000 + i * 500, ttft=ttft, user=i % n) for i in range(40)]

    def test_capacity_uses_run_one(self):
        rows = []
        ls = T0
        for n, ok in ((1, True), (2, True), (4, True), (8, False), (16, False)):
            rows += self.level("c3", n, 1, ls, ok)
            ls += 71_000
        rows += self.level("c3", 8, 2, ls, True)                   # a repeat that passed: must not count
        cfg = S.summarize_config(prep(rows), "c3")
        self.assertEqual(cfg["capacity"], 4)
        self.assertEqual([(lv["n"], lv["run"], lv["pass"]) for lv in cfg["levels"]],
                         [(1, 1, True), (2, 1, True), (4, 1, True), (8, 1, False), (16, 1, False), (8, 2, True)])

    def test_capacity_zero(self):
        cfg = S.summarize_config(prep(self.level("c1", 1, 1, T0, False)), "c1")
        self.assertEqual(cfg["capacity"], 0)
        self.assertEqual(S.summarize_config([], "c2"), {"capacity": 0, "levels": []})

    def test_rehearsal_windows_from_levels_file(self):
        rows = [rec("c2", 1, 1, T0, 1_000 + i * 200) for i in range(10)]   # all inside [1 s, 3 s)
        meta = {("c2", 1, 1): {"warmup_s": 1, "measure_s": 2}}
        lv = S.summarize_config(prep(rows), "c2", levels_meta=meta)["levels"][0]
        self.assertEqual(lv["requests"], 10)
        self.assertEqual(lv["throughput_rps"], 5.0)
        self.assertEqual(lv["measure_s"], 2.0)


class Failover(unittest.TestCase):
    def build(self, run=1, t0=T0):
        r = lambda s, **k: rec("failover", 4, run, t0, s, **k)    # noqa: E731
        return [
            r(1_000), r(5_000), r(29_000, dur=200),                              # 0_30 ok (ends before stop)
            r(20_000, status=0, ttft=None, error="connect"),                     # 0_30, ended? t_end null -> 30_40
            r(29_500, dur=2_000, broken=True),                                   # in flight at stop -> 30_40, broken
            r(28_000, dur=4_000),                                                # in flight at stop, ok -> 30_40
            r(31_000, status=502, ttft=None),                                    # 30_40 error
            r(35_000), r(39_999),                                                # 30_40 ok
            r(40_000), r(60_000), r(89_999),                                     # 40_90 ok
            r(90_000, status=0, ttft=None),                                      # >= 90 s: outside
        ]

    def test_windows(self):
        timeline = {"t0_utc": S.iso(T0), "stop_utc": S.iso(T0 + 30_100)}
        fo = S.summarize_failover(prep(self.build()), timeline)
        self.assertEqual(fo["n_users"], 4)
        self.assertEqual((fo["requests_0_30"], fo["requests_30_40"], fo["requests_40_90"]), (3, 6, 3))
        self.assertEqual((fo["errors_0_30"], fo["errors_30_40"], fo["errors_40_90"]), (0, 3, 0))
        self.assertEqual((fo["stream_broken_0_30"], fo["stream_broken_30_40"], fo["stream_broken_40_90"]), (0, 1, 0))
        self.assertTrue(fo["pass"])
        self.assertEqual(fo["stop_offset_s"], 30.1)

    def test_error_after_40_fails_and_first_run_used(self):
        rows = self.build()
        t0b = T0 + 600_000
        rows += self.build(run=2, t0=t0b) + [rec("failover", 4, 2, t0b, 50_000, status=502, ttft=None)]
        rows.append(rec("failover", 4, 1, T0, 45_000, status=0, ttft=None, error="timeout"))
        timeline = {"t0_utc": S.iso(t0b), "stop_utc": S.iso(t0b + 30_000)}   # timeline of run 2 (overwritten)
        fo = S.summarize_failover(prep(rows), timeline)
        self.assertEqual(fo["run"], 1)
        self.assertEqual(fo["runs_in_file"], [1, 2])
        self.assertIsNone(fo["stop_utc"])                                     # timeline is not of run 1
        self.assertEqual(fo["errors_40_90"], 1)
        self.assertFalse(fo["pass"])
        fo2 = S.summarize_failover(prep(rows), timeline, run=2)
        self.assertEqual((fo2["errors_40_90"], fo2["stop_offset_s"]), (1, 30.0))

    def test_n_users(self):
        self.assertEqual([n_users_from_capacity(c) for c in (0, 1, 2, 3, 64, 129)], [1, 1, 1, 1, 32, 64])


class KilledPorts(unittest.TestCase):
    def test_one_port(self):
        out = "[cluster] kill-gpu 1: SIGKILL ...\nKILLED_GPU=1 KILLED_UTC=2026-12-22T10:00:30.123Z KILLED_PORTS=8002\n"
        self.assertEqual(parse_kill_output(out), ("2026-12-22T10:00:30.123Z", ["8002"]))

    def test_several_ports_every_form(self):
        t = "2026-12-22T10:00:30.123Z"
        for ports in ('8002,8003,8004', '8002 8003 8004', '"8002 8003 8004"', '"8002,8003, 8004"', "'8002 8003 8004'",
                      '8002, 8003 ,8004', '8002 8003 8004 '):
            with self.subTest(ports=ports):
                out = f"KILLED_GPU=1 KILLED_UTC={t} KILLED_PORTS={ports}"
                self.assertEqual(parse_kill_output(out), (t, ["8002", "8003", "8004"]))

    def test_quoted_one_port_and_trailing_words(self):
        t = "2026-12-22T10:00:30.123Z"
        self.assertEqual(parse_kill_output(f'KILLED_GPU=1 KILLED_UTC={t} KILLED_PORTS="8002"'), (t, ["8002"]))
        self.assertEqual(parse_kill_output(f"KILLED_UTC={t} KILLED_PORTS=8002 8003 done"), (t, ["8002", "8003"]))

    def test_last_line_wins_and_missing(self):
        out = ("KILLED_GPU=1 KILLED_UTC=2026-12-22T10:00:30.000Z KILLED_PORTS=8002\n"
               "KILLED_GPU=1 KILLED_UTC=2026-12-22T10:05:30.000Z KILLED_PORTS=8002,8003\n")
        self.assertEqual(parse_kill_output(out), ("2026-12-22T10:05:30.000Z", ["8002", "8003"]))
        self.assertIsNone(parse_kill_output("[cluster] ERROR: no running vLLM process of gpu1"))

    def test_parse_ports(self):
        self.assertEqual(parse_ports("8002"), ["8002"])
        self.assertEqual(parse_ports(" 8002 ,8002, 8003 "), ["8002", "8003"])
        with self.assertRaises(ValueError):
            parse_ports("8002 gpu1")


class EndToEnd(unittest.TestCase):
    def test_cli_writes_summary(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            rows, ls = [], T0
            for cfg in S.CONFIGS:
                for n, ok in ((1, True), (2, True), (4, False), (8, False)):
                    rows += Capacity().level(cfg, n, 1, ls, ok)
                    ls += 71_000
            t0 = ls + 5_000
            rows += Failover().build(t0=t0)
            (d / "loadgen_raw.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")
            (d / "failover_timeline.json").write_text(json.dumps(
                {"tag": TAG, "t0_utc": S.iso(t0), "stop_utc": S.iso(t0 + 30_100), "restart_utc": None,
                 "stopped_upstreams": ["127.0.0.1:8002"], "n_users": 4}), encoding="utf-8")
            p = subprocess.run([sys.executable, str(HERE / "summarize.py"), "--raw", str(d / "loadgen_raw.jsonl")],
                               capture_output=True, text=True, env={**os.environ, "HW_HOME": str(d)})
            self.assertEqual(p.returncode, 0, p.stderr)
            out = json.loads((d / "summary.json").read_text(encoding="utf-8"))
            self.assertEqual(out["tag"], TAG)
            self.assertEqual([out[c]["capacity"] for c in S.CONFIGS], [2, 2, 2])
            lv = out["c1"]["levels"][0]
            for k in ("n", "run", "requests", "error_rate_pct", "throughput_rps", "pass", "ttft_p95_ms",
                      "speed_p5_tps", "tokens_per_s"):
                self.assertIn(k, lv)
            fo = out["failover"]
            for k in ("n_users", "errors_0_30", "errors_30_40", "errors_40_90", "pass", "stream_broken_0_30",
                      "stream_broken_30_40", "stream_broken_40_90"):
                self.assertIn(k, fo)
            self.assertEqual((fo["errors_30_40"], fo["stream_broken_30_40"], fo["pass"]), (3, 1, True))
            self.assertEqual(fo["n_users_expected"], 1)            # capacity c3 = 2 -> max(1, 1)
            self.assertIn("WARNING: failover ran 4 users", p.stderr)
            self.assertEqual(out["slo"]["ttft_p95_ms_le"], 2000)


if __name__ == "__main__":
    unittest.main(verbosity=2)
