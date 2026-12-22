/**
 * web/lib/prompt.ts and ai/common/prompt.py must hold the same system prompt, byte for byte.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { SYSTEM_PROMPT, buildChatRequest } from '../lib/prompt';

const here = path.dirname(fileURLToPath(import.meta.url));
const promptPy = path.resolve(here, '..', '..', 'ai', 'common', 'prompt.py');

function python(): string | null {
  for (const exe of ['python3', 'python']) {
    try {
      execFileSync(exe, ['--version'], { stdio: 'ignore' });
      return exe;
    } catch {
      /* try next */
    }
  }
  return null;
}

describe('system prompt', () => {
  test('same bytes as ai/common/prompt.py', { skip: python() === null ? 'python not installed' : false }, () => {
    const out = execFileSync(python()!, ['-I', promptPy]);
    assert.ok(Buffer.from(SYSTEM_PROMPT, 'utf8').equals(out), 'prompt.ts and prompt.py differ');
  });

  test('short (≤ 120 tokens), names the 4 labels, asks for {"label": ...} only', () => {
    assert.ok(SYSTEM_PROMPT.length < 360, `length ${SYSTEM_PROMPT.length}`);
    assert.ok(SYSTEM_PROMPT.split(/\s+/).length <= 60);
    for (const l of ['pos:', 'neu:', 'neg:', 'q:']) assert.ok(SYSTEM_PROMPT.includes(l), l);
    assert.ok(SYSTEM_PROMPT.includes('{"label":'));
    assert.ok(!/confidence|percent/i.test(SYSTEM_PROMPT)); // the model never prints a confidence
  });

  test('request body (DESIGN §5)', () => {
    const r = buildChatRequest('[[neg:85]] ส่งของช้ามาก');
    assert.deepEqual(r, {
      model: 'voc',
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: '[[neg:85]] ส่งของช้ามาก' },
      ],
      temperature: 0,
      max_tokens: 16,
      logprobs: true,
      top_logprobs: 1,
      stream: false,
    });
    assert.equal(buildChatRequest('x', 'base').model, 'base');
  });
});
