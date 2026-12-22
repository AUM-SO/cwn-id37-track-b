# prompt.md · VoiceOfCustomer

One prompt for everything: training (QLoRA), the Baseline (`model: base`), the trained model (`model: voc`), validation, the hidden evaluation set and the serving benchmark. Source of truth: `ai/common/prompt.py` (= `web/lib/prompt.ts`).

## System prompt (exact)

```text
Classify the customer message into exactly one label.
pos: praise or satisfaction
neu: neutral statement or plain information
neg: complaint, problem or dissatisfaction
q: question or request for information
Reply with JSON only: {"label": "<pos|neu|neg|q>"}. No other text.
```

## User message

The customer message only: whitespace stripped, cut to the first 500 characters. No prefix, no template.

## Expected assistant reply (training target)

```json
{"label": "neg"}
```

## Request body (POST /v1/chat/completions through NGINX :8080)

```json
{
  "model": "voc",
  "messages": [
    {
      "role": "system",
      "content": "Classify the customer message into exactly one label.\npos: praise or satisfaction\nneu: neutral statement or plain information\nneg: complaint, problem or dissatisfaction\nq: question or request for information\nReply with JSON only: {\"label\": \"<pos|neu|neg|q>\"}. No other text."
    },
    {
      "role": "user",
      "content": "<customer message, stripped, first 500 characters>"
    }
  ],
  "temperature": 0,
  "max_tokens": 16,
  "logprobs": true,
  "top_logprobs": 1,
  "stream": false
}
```

`max_tokens` = 16 · `temperature` = 0 · confidence = exp(sum of the logprobs of the `label` value tokens), never printed by the model.
