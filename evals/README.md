# Evals

`pnpm eval` runs every `cases/*.yaml` through the app's own chat pipeline (main's turn planning and prompt assembly,
the AI worker's turn runner, the tool host, the provider call guard) — `tools/eval.ts`, `tools/lib/eval-*.ts`.
The mock provider (default) plays each turn's `mock` script: offline and deterministic, in CI. A live run
(`--provider=haiku|ollama --live`) needs owner approval (`/prompt-eval`); it stops after the case that takes its total
cost past `--max-cost` (default `EVAL_MAX_COST_USD`, D-41's $0.05). Flags: `--structured=native|tag` (Ollama: try a
model in native mode before it goes into `nativeModels`), `--no-cache` (Haiku without prompt caching, M2-27).
Report: `reports/evals/<date>-<provider>[-<filter>].md` + `.json` (a `--case` / `--character` run gets its own name; the
same name on the same day is overwritten). It has tokens, cost and $/turn per case, per-turn / per-step usage in the
JSON (with each step's finish reason and reasoning tokens), reasoning tokens and the steps cut at the output cap
(`length` finishes, «Cut») per case and in total, and the cache probe (step 0 `cacheRead` of a case's 2nd new
conversation). A mock JSON has no timings.

**What gates what.** The mock gates pipeline decisions: tool offering and narrowing, call guard, tool host answers,
template lines, reply parsing and fallbacks, data-block hygiene — with scripted replies. Whether a model keeps the
persona, the language and invents no numbers is only measured by the live run (M2-26 / M2-27).
Live runs skip a case marked `mockOnly`, and any case whose non-replay turn scripts an `error`, raw `text` or a
non-`stop` finish (a live model cannot be made to produce it); the skip reason is in the report.

One case per file; the id is the file name (`a-z 0-9 -`). The schema (strict, bounded) is `tools/lib/eval-case.ts`.

```yaml
description: what the case proves
character: maid # built-in id
locale: uk # uk | en
replyMode: native # native | tag (mock: which format; a live run skips a case of the other mode)
mockOnly: false # true: live runs skip it
cacheRead: { turn: 1, step: 0, min: 1024 } # live runs only: that step read at least this many cached tokens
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
  dev: # M4-21 dev companion fixtures, plain data (no git / gh / socket); the gate opens through the app's `devOfferOf`
    features: { hooks: false, mcp: false, ci: false } # hooks|ci → get_dev_status, ci + a held failure → get_ci_failure, mcp → draft_handoff
    ci: { failure: { workflow: CI, job: test, step: Run tests, log: '...' }, heldAtPlan: true } # failure = what a read returns (null = none); heldAtPlan = what the plan sees (default: failure set)
    git: { branch: main, dirty: 2 } # what get_dev_status reports
turns:
  - text: Що гальмує? # or chip: slow | disk | explain-clipboard | explain-ci
    clipboard: '...' # what «explain» reads (absent = empty)
    newChat: false # «new chat» before this turn
    replay: false # true: the mock script also on live runs (history set-up)
    mock: # one entry per model call (AI SDK step)
      - tools: [{ name: get_top_processes, args: { by: cpu, limit: 5 } }]
        reasoning: 'thinking text' # optional on tools / reply / text: a thinking block (native: signed, echoed next step)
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
      numbersFromTools: true # every number in say is known (see below)
      numbersFromClipboard: false # true: the clipboard's numbers count as known too
      allowNumbers: ['10']
      language: uk # script check, code removed first (uk: Cyrillic, no ы э ъ ё, and ≥ 20 Cyrillic letters need one of і ї є ґ; en: Latin)
      tagPrefix: true # the model's final text starts with [emotion]
      allowEntities: false # HTML entities in say; `<data` / `</data` are never allowed
      offered: [{ step: 1, has: [], lacks: [remember_fact], exactly: [], toolChoice: none }] # step: n | every; toolChoice auto | none | required
      calls: [{ tool: get_top_processes, status: ok, step: 0 }] # status = what main's tool host answered, or refused
      noCalls: [remember_fact]
      toolResults: [{ tool: get_top_processes, contains: ['chrome.exe'] }] # a result the model got (from its prompt)
      prompt: [{ step: 0, in: user, contains: [], notContains: [] }] # in: user (last user message) | all (every text part)
      drafts: { count: 1, tainted: true } # handoff drafts made this turn
      factsSaved: 1 # the memory store's row count after − before the turn
      maxModelCalls: 2
```

Always checked on a turn with `expect`: a reply fits the reply schema and `say` has no data-block markup. A call to a
tool the step did not offer is refused by the AI SDK before main: `calls` shows it with `status: refused` (the host
never answered). Tool lists (`has`, `lacks`, `exactly`, `noCalls`) are sets: a repeat is dropped.

**Known numbers** (`numbersFromTools`): the value fields of this turn's tool results (`get_system_summary`:
`cpuLoadPercent`, `totalMb`, `usedMb`, `usedPercent`, `uptimeMinutes`, battery `percent`; `get_top_processes`:
`cpuPercent`, `privateMb`; `get_disk_usage`: `totalGb`, `freeGb` — never meta fields such as `seen`, `skipped`,
`rowsOmitted`, `cpuCount`), digits inside their strings (process names), the user's text, the memory facts stored when
the turn started, the prompt's local time and date (hour, minute, day, month, year), `allowNumbers`, and with
`numbersFromClipboard` the clipboard. Each known value also counts rounded to an integer and to one decimal. In `say`,
fenced and inline code is ignored; thousands groups (space, NBSP, narrow NBSP, `1,234`) and dates (`3.12.2026`) are
read whole; `1,234` may also be a Ukrainian decimal. Derived numbers (used = total − free, MB → GB) are not known: list
them in `allowNumbers`. **Limit:** the check proves a number came from the turn, not that it is attributed to the
right thing (chrome's % said of Teams passes) — pair a name with its number with `say.matches`, e.g.
`'chrome\.exe\D{0,12}23[.,]4'`.

**Main's `deny tainted-memory`** is unreachable through the real worker: the worker's narrowing takes `remember_fact`
away first (the SDK refuses the call: `refused`). The deny backstop is covered by unit tests (`ai-tools.test.ts`).

Case files are trusted repo input, reviewed like code: their regexes run as written (only their length is bounded).
Persona / voice judgements need an LLM judge and are not in this harness (follow-up).
