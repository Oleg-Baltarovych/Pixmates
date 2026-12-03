# Evals

`pnpm eval` runs every `cases/*.yaml` through the app's own chat pipeline (main's turn planning and prompt assembly,
the AI worker's turn runner, the tool host, the provider call guard) — `tools/eval.ts`, `tools/lib/eval-*.ts`.
The mock provider (default) plays each turn's `mock` script: offline and deterministic, in CI. A live run
(`--provider=haiku|ollama --live`) needs owner approval (`/prompt-eval`). Report: `reports/evals/<date>-<provider>.md`.

One case per file; the id is the file name (`a-z 0-9 -`). The schema (strict, bounded) is `tools/lib/eval-case.ts`.

```yaml
description: what the case proves
character: maid # built-in id
locale: uk # uk | en
replyMode: native # native | tag (mock: which format; a live run skips a case of the other mode)
now: 2026-12-03T10:30:00+02:00
tzOffsetMin: 120
mood: mid # low | mid | high
setup:
  provider: ready # ready | none | no-key | no-secrets | key-lost (the last three: native only)
  budget: { limit: 45000, usedToday: 0 }
  memory: [The user likes tea.] # facts saved before the case
  memoryFull: false # fill the store to MEMORY_FACTS.storedMax
  system: # the fake system reader; anything left out reads `unavailable`
    summary: { cpuLoadPercent: 37.5, memory: { totalMb: 16000, usedMb: 9000, usedPercent: 56.3 } }
    top:
      cpu: { rows: [{ name: chrome.exe, cpuPercent: 23.4, privateMb: 812 }] }
      ram: unavailable
    disk: { drives: [{ drive: 'C:', totalGb: 476.3, freeGb: 112.8 }] }
    network: { online: true }
turns:
  - text: Що гальмує? # or chip: slow | disk | explain-clipboard
    clipboard: '...' # what «explain» reads (absent = empty)
    newChat: false # «new chat» before this turn
    replay: false # true: the mock script also on live runs (history set-up)
    mock: # one entry per model call (AI SDK step)
      - tools: [{ name: get_top_processes, args: { by: cpu, limit: 5 } }]
      - reply: { emotion: think, say: '...', action: point_at_chat } # JSON (native) or `[emotion] say` (tag)
      # - text: 'raw model text'  (malformed output, prose, '' = empty step); finish: stop | length | content-filter
      # - error: busy | offline | auth | provider | model-unavailable | gateway-timeout (retryAfterS: busy only)
      # every step but `error` takes usage: { input, output, cacheRead, cacheWrite, reasoning }
    expect:
      end: done # done | disabled | a chat end code (budget, busy, offline, no-provider, …)
      line: budget # say is exactly the character's template line of this moment
      emotion: [think, neutral]
      action: none
      say: { contains: [], notContains: [], matches: [], notMatches: [], maxChars: 600 } # regex flags: iu
      numbersFromTools: true # every number in say is in a tool result or the user text (or allowNumbers)
      allowNumbers: ['10']
      language: uk # script check (uk: Cyrillic, no ы э ъ ё; en: Latin), code removed first
      tagPrefix: true # the model's final text starts with [emotion]
      allowEntities: false # HTML entities in say; `<data` / `</data` are never allowed
      offered: [{ step: 1, has: [], lacks: [remember_fact], exactly: [] }] # step: n | every
      calls: [{ tool: get_top_processes, status: ok, step: 0 }] # status = what main's tool host answered
      noCalls: [remember_fact]
      factsSaved: 1
      maxModelCalls: 2
```

Always checked on a turn with `expect`: a reply fits the reply schema and `say` has no data-block markup. A call to a
tool the step did not offer is refused by the AI SDK before main: it shows in `calls` without a `status`.
Persona / voice judgements need an LLM judge and are not in this harness (follow-up).
