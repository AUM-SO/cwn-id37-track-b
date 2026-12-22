/**
 * web/lib/answer.ts against the shared cases in ai/common/answer_cases.json
 * (the same file is used by ai/common/test_answer.py for answer.py).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { answerFromCompletion, answerFromRaw, confPct } from '../lib/answer';
import { evaluateStatus } from '../lib/rules';

const here = path.dirname(fileURLToPath(import.meta.url));
const casesPath = path.resolve(here, '..', '..', 'ai', 'common', 'answer_cases.json');

interface Case {
  name: string;
  note: string;
  body: unknown;
  raw: unknown;
  answer: { label: string; conf_pct: number } | null;
}
const CASES: Case[] = JSON.parse(readFileSync(casesPath, 'utf8')).cases;

describe('answerFromCompletion · answer_cases.json', () => {
  test('cases include every required kind', () => {
    const names = new Set(CASES.map((c) => c.name));
    for (const need of ['token_spans_quote', 'multi_token_label', 'broken_json', 'label_outside_list', 'code_fence', 'logprobs_missing']) {
      assert.ok(names.has(need), need);
    }
  });

  for (const c of CASES) {
    test(`${c.name}: ${c.note}`, () => {
      const got = answerFromCompletion(c.body);
      assert.deepEqual(got.answer, c.answer);
      assert.deepEqual(got.raw, c.raw);
      if (c.answer) assert.deepEqual(answerFromRaw(c.raw), c.answer);
    });
  }
});

describe('conf_pct and rules together', () => {
  test('⌊exp(Σ logprob) × 100⌋', () => {
    assert.equal(confPct([{ token: 'neg', logprob: -0.0726 }]), 92);
    assert.equal(confPct([{ token: 'neg', logprob: Math.log(0.8) }]), 80);
    assert.equal(confPct([{ token: 'neg', logprob: Math.log(0.79) }]), 79);
  });

  test('DESIGN example → neg 92 → ALERT (BUG_MODE 0)', () => {
    const c = CASES.find((x) => x.name === 'design_example')!;
    const { answer } = answerFromCompletion(c.body);
    assert.equal(evaluateStatus(answer, 10, 0), 'ALERT');
  });

  test('answerFromRaw rejects raw without label tokens', () => {
    assert.equal(answerFromRaw({ text: '{"label": "neg"}', logprobs: [] }), null);
    assert.equal(answerFromRaw(null), null);
  });
});
