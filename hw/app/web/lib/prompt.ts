/**
 * System prompt for /v1/chat/completions — one copy per language:
 *   web/lib/prompt.ts (this file) and ai/common/prompt.py must be byte-identical
 *   (checked by web/tests/prompt.test.ts and ai/common/test_answer.py).
 * The model answers only {"label": "..."}; confidence comes from logprobs (lib/answer.ts).
 */

export const SYSTEM_PROMPT =
  'Classify the customer message into exactly one label.\n' +
  'pos: praise or satisfaction\n' +
  'neu: neutral statement or plain information\n' +
  'neg: complaint, problem or dissatisfaction\n' +
  'q: question or request for information\n' +
  'Reply with JSON only: {"label": "<pos|neu|neg|q>"}. No other text.';

export const DEFAULT_MODEL = 'voc';
export const MAX_TOKENS = 16;

export interface ChatRequest {
  model: string;
  messages: { role: 'system' | 'user'; content: string }[];
  temperature: number;
  max_tokens: number;
  logprobs: boolean;
  top_logprobs: number;
  stream: boolean;
}

/** Request body sent through NGINX (DESIGN §5). `text` is the line as stored (mock prefix kept). */
export function buildChatRequest(text: string, model: string = DEFAULT_MODEL): ChatRequest {
  return {
    model,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: text },
    ],
    temperature: 0,
    max_tokens: MAX_TOKENS,
    logprobs: true,
    top_logprobs: 1,
    stream: false,
  };
}
