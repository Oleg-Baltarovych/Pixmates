# 003. LLM layer on Vercel AI SDK, character-first output

- Status: Accepted
- Date: 2026-11-22

## Context
SPEC v1 planned three hand-written provider adapters (Anthropic, OpenAI-compatible, Ollama) with streaming and tool calling. That is weeks of work with no visible result. The valuable part is the agent layer (SPEC §6): persona, context, memory, tools and budget, and letting the AI drive the character's body.

## Decision
Use Vercel AI SDK 7 (`ai`) with `@ai-sdk/anthropic`, `@ai-sdk/openai-compatible` and `ai-sdk-ollama`, behind our own `AIService` in `src/main/ai/`.
- Responses use structured output `{ say, emotion, action? }`, validated with zod against the character's manifest. Models without structured output fall back to a validated `[emotion]` tag.
- Tools are read-only or in-app actions, at most 4 steps per turn.
- Proactive speech uses character line templates first; the LLM optionally rephrases them within a daily token budget.
- An eval suite guards quality (`evals/`, `pnpm eval`).

## Alternatives considered
- Hand-written adapters: full control, high cost, more bugs in streaming and tool-call parsing.
- Claude Agent SDK: built for coding agents with file/shell tools. Wrong fit and too heavy for a read-only companion.

## Consequences
- Positive: one API for streaming, tools and structured output across providers; local-first via Ollama.
- Negative: depends on a fast-moving SDK. Pin exact versions and read the docs bundled in `node_modules/ai/docs` (ai-sdk skill), not memory.
- Follow-ups: `ai-reviewer` agent, `/ai-tool` and `/prompt-eval` skills.

## Addendum (2026-12-01, M2 plan, D-42)
- **Model instances only.** `ai` 7 depends on `@ai-sdk/gateway`, and a plain string model id resolves through the
  global default provider, which is the Vercel AI Gateway (network to a third party). Pixmates always passes provider
  model instances (`anthropic(modelId)`, Ollama, OpenAI-compatible) built in `main/ai/providers.ts`. A string id is
  rejected by the service (unit test).
- The AI layer runs in a lazy Electron utility process that is ended after a long chat-idle period (ADR 017). Secrets,
  the DB, the clipboard and tool execution stay in main.
- Step caps per SPEC §6.4: ≤ 4 with built-in tools only, ≤ 6 when MCP tools are offered (ADR 013).

## Addendum (2026-12-02, M2-14 review)
- **Cloud model ids change only with an app update.** The Anthropic presets pin one model id each
  (`content/providers.ts`), and their dated prices are tied to that id; the user cannot type another one. When the
  provider retires a pinned model, its 404 maps to the `model-unavailable` failure and the character says the
  `modelUnavailable` line (update Pixmates or pick another option in settings), never a «try again».
- **Escape hatch:** the advanced OpenAI-compatible preset takes any model id and base URL (no price shown), so a user
  is never stuck between a retired model and the next release.
