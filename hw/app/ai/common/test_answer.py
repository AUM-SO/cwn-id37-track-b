"""Tests for ai/common (answer.py · prompt.py · nonce.py).

Run:  python3 -m unittest ai/common/test_answer.py      (or: python3 -m pytest ai/common)
"""
import json
import math
import os
import shutil
import subprocess
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)

import answer  # noqa: E402
import nonce  # noqa: E402
import prompt  # noqa: E402

with open(os.path.join(HERE, "answer_cases.json"), encoding="utf-8") as f:
    CASES = json.load(f)["cases"]


class AnswerCases(unittest.TestCase):
    def test_cases_cover_required_kinds(self):
        names = {c["name"] for c in CASES}
        for need in ("token_spans_quote", "multi_token_label", "broken_json", "label_outside_list",
                     "code_fence", "logprobs_missing"):
            self.assertIn(need, names)

    def test_all_cases(self):
        for c in CASES:
            with self.subTest(c["name"]):
                got = answer.answer_from_completion(c["body"])
                self.assertEqual(got["answer"], c["answer"])
                self.assertEqual(got["raw"], c["raw"])

    def test_answer_from_raw_round_trip(self):
        for c in CASES:
            if c["answer"] is None:
                continue
            with self.subTest(c["name"]):
                self.assertEqual(answer.answer_from_raw(c["raw"]), c["answer"])
        self.assertIsNone(answer.answer_from_raw({"text": '{"label": "neg"}', "logprobs": []}))
        self.assertIsNone(answer.answer_from_raw(None))

    def test_conf_pct(self):
        self.assertEqual(answer.conf_pct([{"token": "neg", "logprob": -0.0726}]), 92)
        self.assertEqual(answer.conf_pct([{"token": "a", "logprob": math.log(0.8)}]), 80)
        self.assertEqual(answer.conf_pct([]), 100)


class Prompt(unittest.TestCase):
    def test_prompt_is_short(self):
        # ≤ 120 tokens: English prose averages ≥ 3 characters per token, 120 tokens ≈ 360+ chars.
        self.assertLess(len(prompt.SYSTEM_PROMPT), 360)
        self.assertLessEqual(len(prompt.SYSTEM_PROMPT.split()), 60)
        for label in prompt.LABELS:
            self.assertIn(f"{label}:", prompt.SYSTEM_PROMPT)
        self.assertIn('{"label":', prompt.SYSTEM_PROMPT)

    def test_request_shape(self):
        r = prompt.build_request("x" * 600)
        self.assertEqual(r["model"], "voc")
        self.assertEqual(r["messages"][0], {"role": "system", "content": prompt.SYSTEM_PROMPT})
        self.assertEqual(len(r["messages"][1]["content"]), 500)
        self.assertEqual((r["temperature"], r["max_tokens"], r["logprobs"], r["top_logprobs"], r["stream"]),
                         (0, 16, True, 1, False))
        self.assertEqual(prompt.build_request("abc", model="base")["model"], "base")

    @unittest.skipUnless(shutil.which("node"), "node not installed")
    def test_prompt_matches_typescript_bytes(self):
        web = os.path.join(APP, "web")
        code = ("const m = await import(" + json.dumps("file://" + os.path.join(web, "lib", "prompt.ts")) + ");"
                "process.stdout.write(Buffer.from(m.SYSTEM_PROMPT, 'utf8'));")
        out = subprocess.run(["node", "--input-type=module", "-e", code], capture_output=True, check=True, cwd=web)
        self.assertEqual(out.stdout, prompt.SYSTEM_PROMPT.encode("utf-8"))


class Nonce(unittest.TestCase):
    def test_seed_and_tag(self):
        self.assertEqual(nonce.SEED, 2152621145)
        self.assertEqual(nonce.STUDENT_TAG, "hw-37b-" + nonce.NONCE[:6])

    def test_order_is_deterministic(self):
        ids = [f"h{i:03d}" for i in range(20)]
        self.assertEqual(nonce.order(ids), nonce.order(list(reversed(ids))))
        self.assertEqual(sorted(nonce.order(ids)), ids)


if __name__ == "__main__":
    unittest.main()
