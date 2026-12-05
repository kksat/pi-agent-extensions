# enmaas-thought-signatures

Fixes `400 Function call is missing a thought_signature` errors when using
Gemini models served through [EnMaaS](https://api.enmaas.devshift.net)'s
OpenAI-compatible gateway.

## Background

Gemini 3+/4 thinking models attach a *thought signature* to every function
call, and Google's backend rejects tool history that doesn't replay it. The
OpenAI Chat Completions protocol has no standard field for these signatures,
so gateways smuggle them through vendor-specific extensions:

| Gateway | Signature location |
|---|---|
| OpenRouter | `reasoning_details: [{type: "reasoning.encrypted", ...}]` on the message |
| EnMaaS | `tool_calls[].extra_content.google.thought_signature` |

Pi's `openai-completions` adapter knows the OpenRouter convention but drops
`extra_content`, so from the second turn of any tool-using conversation
(`gemini-*` models on EnMaaS) the request fails with:

```
Function call is missing a thought_signature in functionCall parts.
This is required for tools to work correctly ...
```

## What it does

1. **Captures** signatures from raw provider stream events
   (`provider_stream_event`) before pi normalizes them away.
2. **Persists** them to `~/.pi/agent/enmaas-thought-signatures.json`
   (tool call id → signature, capped at 5000 entries) so they survive
   restarts and session resume.
3. **Re-injects** them into outgoing payloads (`before_provider_request`)
   as `extra_content.google.thought_signature` on the matching tool calls.

Only chat-completions payloads for `gemini` models are touched; everything
else (including native Gemini/Vertex providers, whose payloads use
`contents`) is a no-op.

## Install

```bash
pi install ~/dev/pi-agent-extensions/packages/enmaas-thought-signatures
```

or reference the package path in `settings.json`:

```json
"packages": [
	"../../dev/pi-agent-extensions/packages/enmaas-thought-signatures"
]
```

Requires an `enmaas` provider entry in `models.json` using
`"api": "openai-completions"`.
