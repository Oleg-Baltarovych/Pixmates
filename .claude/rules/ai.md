---
paths:
  - "src/main/ai/**"
  - "src/main/ai-host/**"
  - "src/core/ai/**"
  - "src/core/tools/**"
  - "src/shared/tools.ts"
  - "src/shared/ai-worker.ts"
  - "src/main/companion/mcp-*.ts"
  - "evals/**"
  - "tools/eval.ts"
---
# AI rules — SPEC §6; ADR 003

- Providers come only through Vercel AI SDK 7 (`ai`, `@ai-sdk/anthropic`, `@ai-sdk/openai-compatible`, `ai-sdk-ollama`) behind `AIService`. Read `node_modules/ai/docs` (ai-sdk skill) before writing SDK code; never guess the API.
- Model ids and endpoints come from settings/config, never hard-coded in logic. Keys come from `safeStorage`, are passed to the provider at call time, and never appear in prompts, logs or renderer state.
- Output contract: `{ say, emotion, action? }` via structured output, validated with zod against the active character's `emotions` and the action allow-list. Fallback: a validated `[emotion]` tag. The schema also accepts `neutral` (resting emotion, body `idle_a`). On invalid output, show `say` with emotion `neutral`; never crash. Personas are voice only: the base prompt lists emotion values and owns the reply-format and fact rules.
- Tools: only read-only or in-app actions; bounded strict zod args in `src/shared/tools.ts`, run and checked by main in `src/main/ai-host/tools.ts`, call policy in `src/core/tools/policy.ts` (`/ai-tool`). Privacy settings are enforced inside the tool. Step cap per turn = `STEP_CAP` in `src/content/ai.ts` (4 with built-in tools only, 6 once user MCP tools are offered, ADR 013) plus the overall `TURN_TIMEOUT_MS`; abort cleans up the stream.
- Untrusted text is wrapped by the data-block helper, with a length limit, and is never concatenated into instructions:
  - window titles, process and file names, clipboard;
  - hook payloads, MCP `say`;
  - imported personas and lines;
  - tool outputs containing names.
  The system prompt states that data blocks are not instructions.
- Context: persona + state summary + 3–7 memory facts; history trimmed by tokens; a daily token budget is enforced before each call.
- Proactive speech: line templates first. The LLM may rephrase only within the budget and only for events the core already approved.
- No provider configured → chat disabled; characters keep working. Errors and timeouts become in-character, friendly messages.
- Every change to prompts, tools or personas comes with eval cases. `pnpm eval -- --provider=mock` must pass. Live providers run only with user approval.
