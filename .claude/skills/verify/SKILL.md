---
name: verify
description: Definition-of-Done gate — run typecheck/test/lint (+ mock evals, perf and screenshots when relevant) and walk the Definition-of-Done checklist.
---
1. Find the changed files (`git diff --name-only main...HEAD` + uncommitted).
2. Run `pnpm check` (typecheck → test → lint → format:check, stops at the first failure). Quote failures verbatim. Do not "fix" by weakening or skipping tests.
3. If `src/main/ai/`, `src/main/ai-host/`, `src/core/ai/`, `src/core/tools/`, `src/main/companion/`, `src/content/` or `evals/` changed: run `pnpm eval -- --provider=mock`. All deterministic checks must pass.
4. If `src/renderer/stage/`, `src/main/sensors/`, `src/main/windows/` or any always-on service changed: run `/perf` (`--ai-load` for AI changes, `--dev` for `src/main/companion/`). Is the result within `perfBudget` (`tools/lib/perf-args.ts`): CPU < 2 % (< 3 % with `--compat-mode`, D-48), private-bytes sum avg ≤ 280 MB idle / ≤ 350 MB `--ai-load` (D-46) / ≤ 295 MB `--dev` (D-53)?
5. If `assets-src/` or `src/renderer/stage/` changed visually: take stage screenshots over light and dark wallpapers and look at them.
6. DoD checklist. Answer each item yes / no / n.a. with evidence: `file:line`, test name, eval case, perf report or screenshot path.
   - AC from the plan met.
   - Core logic tested test-first; core stays pure (no hook warnings).
   - No magic numbers in logic (content keys).
   - IPC: zod contract + main validation + contract test for new channels.
   - Hardening intact (no `electron-hardening` warnings); untrusted input validated (packs, hook/MCP payloads, LLM output).
   - AI: tools read-only, injection eval cases present, budget respected.
   - i18n keys in `uk` + `en`.
   - DB migration + fixture if the schema changed.
   - Perf budget respected for always-on changes; resources disposed.
   - Security: `pnpm security` has no high/critical in what ships; new deps justified; no secrets; no protected characters.
   - No `any` / `@ts-ignore` without a comment.
   - SPEC/ADR updated if behaviour changed; `docs/CONTEXT.md` updated.
7. Output: a table of checks + a DoD table + verdict **DONE** or **NOT DONE** (with what is missing).
