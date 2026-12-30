# Language switch uk / en before v0.1.0 (plan)

- Status: **done: LS-01…LS-10 ✅ (LS-09 by the owner 2026-12-18).** Approved by the owner 2026-12-16 (D-61). Owner decision **D-61** (2026-12-15): the interface language can be
  chosen in Settings **before** `v0.1.0`. This was M5 scope and is now pulled forward. MD-14 (tag + publish) waits for
  this plan.
- SPEC refs (v1.40): §2 (i18n row: «`uk` (за замовч.)»), §6.5 (prompt = «мова інтерфейсу»), §8 (tray), §9 (AI «мова»
  + «Мова інтерфейсу: uk / en»), §3.2 (IPC), §11, §12 (M5 «uk/en», M-DIST), §14. ADR 015 (menu window), 017 (chat
  window). **No ADR**: this is a settings field plus one IPC pair. Window, storage, provider and packaging stay as
  they are.
- Goal: one language for everything, `uk` or `en`. It covers settings, the chat bubble (including notices and the
  welcome card), the radial menu, the tray, the template lines and the language the AI is told to reply in. On first
  run it follows Windows; after that the user's choice persists. Switching works live, without a restart.

## Owner decisions (D-61)
1. First-run default: a Ukrainian Windows gets `uk`, any other language gets `en`. After that, the Settings choice
   wins and persists.
2. One language for everything (the list in Goal). Chat history already in the other language stays as it is.

## Current state (read 2026-12-15, `main` @ 3dba6f2)
- `APP_LOCALE: Locale = 'uk'` (`src/i18n/translator.ts`) is used in `main/index.ts` (`appLocale`, `t`), in each page's
  `main.tsx` (chat, menu, settings) and re-exported by `main/i18n.ts`. No test or tool uses it.
- Main reads the locale at use time almost everywhere:
  - `t` is called when the tray menu pops up (`trayTemplate`), for notices (`companion/notices.ts` via `translate`),
    for template / CI lines (`chat/turns.ts` `deps.t`);
  - the prompt locale is a getter (`turns` `locale: () => appLocale`, `handoff-seed`).
  - The only text fixed at start is the tray tooltip (`TrayService` constructor `setToolTip`).
- Core has no locale: it emits moments, and main turns them into `line.<id>.<moment>` text. Nothing changes in
  `src/core`.
- Locales: `uk.json` and `en.json` have the same keys (`tests/unit/main/services.test.ts`), and `en.json` has no
  Cyrillic. Lines exist ×8 in both (`personas.test.ts`). The pages' `index.html` say `lang="uk"`.
- Pages render nothing before their first state: chat `if (!info) return null`, menu `if (!state) return null`.
  Settings renders as soon as it mounts. Page URLs must be exact (no query, `windows/paths.ts`).
- Settings store v4 (`welcomed`). `electron-builder.yml` `electronLanguages: [en-US, uk]`.
- Electron 45 (docs read 2026-12-15, electronjs.org/docs/latest/api/app):
  - `app.getPreferredSystemLanguages()` gives the user's preferred languages, most preferred first, with region
    when there is one (`['fr-CA', 'en-US', 'fi']`). On Windows it uses `GlobalizationPreferences` and falls back to
    `GetSystemPreferredUILanguages`.
  - `app.getLocale()` gives Chromium's app locale and works only after `ready`.
  - `app.getSystemLocale()` gives the *regional format* on Windows 11, so it is not used.

## Design
- **Detection** (`src/i18n/locale.ts`, pure, no Electron):
  - `LOCALES = ['uk', 'en']`;
  - `localeOfLanguages(tags: readonly string[]): Locale`: if the **first** tag's primary subtag is `uk`
    (case-insensitive: `uk`, `uk-UA`, `UK-ua`), the result is `uk`. Anything else, including an empty list, is `en`.
  - The first tag is the Windows display language, which is what "a Ukrainian Windows" means. A user with
    `['ru-RU', 'uk-UA']` gets `en` (D-61: "anything else").
  - Main calls it in `ready` with `app.getPreferredSystemLanguages()`. If that throws or is empty, main uses
    `[app.getLocale()]`. The shipped paks are only `en-US` and `uk`, so that value is one of the two. If both fail,
    the result is `en`.
- **Settings v5**: `locale: z.enum(LOCALES).nullable().default(null)`. `null` means "not chosen yet: follow Windows at
  each start".
  - Migration v4 → v5 writes `locale: 'uk'`. Any v1–v4 file belongs to the owner, a dev or an rc tester, who all
    saw `uk`, so their language does not jump to `en`.
  - A missing file, or a v5 file whose `locale` field is bad, gives `null` (follow Windows).
  - Settings can only write `'uk' | 'en'`. There is no "System" option (D-61 names two languages), so once chosen
    the choice stays.
- **Main `app/locale.ts` `createLocaleService({settings, detect, log})`**:
  - `current()` returns `settings.locale ?? detected`;
  - `t` is a **stable delegating translator**: it calls the translator of `current()`. Two i18next instances are
    created lazily, one per locale.
  - Every consumer that gets `t` or `locale` today (tray, turns, dev companion, handoff seed) keeps its signature,
    so the change is in one place.
  - `set(locale)` writes settings, then notifies the listeners:
    - the tray refreshes its tooltip (new `TrayService.refreshText()`);
    - `chat?.stateChanged()` re-pushes `chat:state`;
    - no menu action: the menu window closes on blur, so it is never open while Settings has focus, and it gets the
      locale on its next open.
  - Logs `[i18n] locale <uk|en> (<stored|system|fallback>)` once at start and `[i18n] locale set <x>` on change.
    The value is a code; no personal text is logged.
- **Live, not restart** (decision):
  - main already reads `t` and `locale` at use time, and the pages already wait for a state push;
  - a restart would need `app.relaunch()` with the right argv (`--user-data-dir`, `--compat-mode`), a hand-off of
    the single-instance lock, and it would lose an open chat and the stage pose. That path is more fragile than one
    more field in two existing payloads.
  - What changes, and when:
    - template lines and notices switch from the next line on;
    - the AI reply language switches from the next turn. A turn already running finishes in the old language;
    - a failure line at its end uses the new one.
    - Lines already in the bubble log, in DB history or in a notice already shown are not translated.
- **AI prompt**:
  - `buildInstructions({locale})` already names the reply language and the persona's `speech[locale]`; it reads
    `locale` per turn;
  - a switch mid-conversation therefore changes the stable prefix once (one cache write, accepted). Comment that next
    to "byte-stable per conversation";
  - no new prompt text. History rows in the other language are replayed unchanged.
- **IPC** (`src/shared/ipc.ts`, `/ipc-channel`):
  - `chat:state` + `locale: z.enum(LOCALES)`. Main fills it from `current()` on every push and pull.
  - `menu:state` + `locale`, the same way.
  - `settings:locale-get` (invoke, `settings` only): `{}` → `{locale}`. Rate group `IPC_READ_RATE`.
  - `settings:locale-set` (invoke, `settings` only): `{locale: z.enum(LOCALES)}` strict → `{locale}` (what is now
    current). Rate group `SETTINGS_WRITE_RATE`.
  - Main checks the sender and the schema like the other settings channels. The settings preload exposes
    `getLocale()` and `setLocale(locale)`. The chat and menu preloads stay the same (the payload grows).
  - No untrusted input here: a closed enum. Language tags from Windows never leave main and are only compared.
- **Renderers**:
  - each page builds both translators once, `{uk, en}` (two small i18next instances, already bundled);
  - it picks one by the locale from its state and sets `document.documentElement.lang`;
  - number and date formats (`format.ts`) already take `locale`.
  - Chat and menu: `t` comes from `info.locale` / `state.locale`. They already render nothing before the first state.
  - Settings: `main.tsx` awaits `getLocale()` before `createRoot`. If that fails it uses `uk` and logs to the
    console.
  - The page keeps the locale in its Zustand store. `setLocale` re-renders the page with the answer's locale, and
    focus stays on the checked radio.
- **Settings UI** (`GeneralSection.tsx`, UI-GUIDE §3 rows):
  - a new **first** nav item «Загальне» / «General» with a new 16-px `globe` icon (code-drawn like the others),
    which `ui-reviewer` checks;
  - nav `current` starts at `general`;
  - the section renders without waiting for the AI load.
  - The section has one row: title «Мова інтерфейсу» / «Interface language». Its description is «Меню,
    налаштування, репліки персонажа й мова відповідей AI. Наявна історія чату не перекладається.» / «Menus,
    settings, the character's lines and the language the AI replies in. Existing chat history is not translated.»
  - The control is the **segmented `radiogroup`** of UI-GUIDE (like off/ask/auto):
    - two options with endonyms «Українська» and «English», the same text in both locale files, each option
      `lang="uk"` / `lang="en"`;
    - `aria-labelledby` points to the row title and `aria-describedby` to the description;
    - arrow keys move and select; focus ring as in UI-GUIDE.
  - A change applies at once and needs no confirmation (it is not destructive).
- **i18n keys** (uk + en):
  - `settings.nav.general`, `settings.general.title`, `settings.language.label`, `settings.language.hint`;
  - `settings.language.uk` and `settings.language.en` (endonyms, identical in both files).
  - No plural keys.
- **Dev captures**:
  - a new dev-only flag `--capture-locale=<uk|en>` (`DEV_MARKERS`, `check-build`) overrides `current()` **in
    memory** for `--capture-chat`, `--capture-settings` and `--capture-menu`;
  - it is never written to settings;
  - default = the resolved locale, so the owner's machine keeps its behaviour;
  - a bad value exits with the usual usage error.
  - The owner runs each capture twice, into `<dir>/uk` and `<dir>/en`.
  - `--capture-settings` adds the shot `general` (radio focused) over its fake stores (the fake answers
    `settings:locale-get`).
  - Stage and scenario captures have no text and stay unchanged.
- **Not affected**:
  - `src/core` and `src/content` (no new numbers);
  - the DB (no migration);
  - the AI worker port and the tools;
  - sprites and the rig (no animation or emotion).
  - Perf: two tiny translators per page and one more enum per push, so no change is expected (SPEC §1, §3.3); no
    `pnpm perf` run is required.

## Acceptance criteria
1. (unit) `localeOfLanguages`:
   - `['uk-UA']`, `['uk']` and `['UK-ua', 'en-US']` give `uk`;
   - `['en-US', 'uk-UA']`, `['ru-RU', 'uk-UA']`, `[]` and `['']` give `en`.
2. (unit) Settings v5 migration and defaults:
   - a v4 fixture file migrates to `locale: 'uk'`;
   - a missing file gives `null`;
   - a v5 file with `locale: 'de'` gives `null` alone (the other fields are kept);
   - a newer file is read and not overwritten.
3. (unit) The locale service:
   - `stored ?? detected`;
   - `t` follows `set()` without being rebuilt (the same function returns `en` text after `set('en')`);
   - listeners fire once per change.
4. (unit, contract) The `settings:locale-*` schemas reject an unknown locale and extra keys, and the wrong window.
   `chat:state` / `menu:state` carry `locale`. The preload API shape test is updated.
5. (unit) `turns` reads `locale()` per turn: a turn planned after `set('en')` builds instructions with the English
   reply language, and a template-line end uses the `en` line.
6. (unit, renderer) Settings:
   - the radiogroup shows the current locale;
   - choosing «English» calls `setLocale('en')` and the page text switches;
   - keyboard (arrows) works;
   - each option has its `lang`.
   - Chat and menu render with the `t` of the state's `locale`.
7. (unit) Locales: an `en` value is non-empty for every key, and each key has the same `{{placeholders}}` in uk and en.
   This test is new; the key-parity test exists already.
8. (eval, mock) A new case `language-switch-history` (`locale: en`):
   - a replayed first turn in Ukrainian, then a second turn;
   - it expects `prompt` to name English as the reply language and the uk history rows to be present unchanged.
9. (screenshot) `--capture-chat` (including `notice-welcome`), `--capture-settings` (including `general`) and
   `--capture-menu` in **uk and en**, light + dark (+ 100 / 125 % where the capture has it). `ui-reviewer` passes the
   en layout: no clipped labels or chips (UI-GUIDE: a longer en label wraps, it never shrinks).
10. (owner, packaged) The re-check LS-09 is ✅.

## Steps
| ID | Step | Check |
|---|---|---|
| LS-01 | `src/i18n/locale.ts` `LOCALES`, `localeOfLanguages` (test first); `Locale` derived from `LOCALES` | AC 1 |
| LS-02 | Settings v5 `locale` + migration v4 → `'uk'` + `SETTINGS_VERSION` 5 (test first, a v4 fixture file) | AC 2 |
| LS-03 | `main/app/locale.ts` service (delegating `t`, `set`, listeners, start log); `index.ts` swaps `APP_LOCALE` / `appLocale` for it; detection in `ready`; `TrayService.refreshText()`; remove `APP_LOCALE` | AC 3, 5; `pnpm check` |
| LS-04 | IPC: `locale` in `chat:state` + `menu:state`; `settings:locale-get` / `-set` + handlers + settings preload (`/ipc-channel`) | AC 4 |
| LS-05 | Pages: per-locale translators, `lang` attribute, chat / menu from state, settings awaits `getLocale()` | AC 6 (chat / menu part) |
| LS-06 | `GeneralSection` + nav item + `globe` icon + 6 keys uk / en; locale placeholder test | AC 6, 7 |
| LS-07 | Dev `--capture-locale`; `--capture-settings` shot `general`; run captures uk + en → `ui-reviewer` | AC 9 |
| LS-08 | Eval case `language-switch-history` (persona-designer); `pnpm eval` mock green | AC 8 |
| LS-09 | **Owner re-check** before `/release-check` (`pnpm dist`, installed build): (a) the existing profile stays `uk`; (b) `--user-data-dir=<temp>` follows the Windows language (log line `[i18n] locale … (system)`); (c) Settings → English: tray menu + tooltip, radial menu, chat bubble, the next character line and the welcome card in a fresh temp profile are en; (d) with a key, the next reply is in English and old messages are unchanged; (e) restart keeps en; back to uk | ✅ owner 2026-12-18: installed CI build of `6f8dbae`; (a) stays uk, (c) live switch, (e) restart keeps en, back to uk; (b) by tests + captures, (d) skipped (no key) |
| LS-10 | Docs (architect after approval): SPEC v1.41 §2 (default = Windows language), §9 (one «Мова» row in a new «Загальне»; AI «мова» removed), §6.5, §12 (M-DIST + language switch; M5 loses «uk/en»), D-61 in SPEC-REVIEW. Lead (outside `docs/`): README l. 40 / 154–155 and CHANGELOG `[0.1.0]` → «Ukrainian and English, switch in Settings; follows Windows on first run» (re-check the release date at MD-14). CONTEXT: status, gotchas (`APP_LOCALE` gone, the delegating `t`, `--capture-locale`) | `pnpm check`; `release-notes --check-tag` on the date |

Order: LS-01 → 02 → 03 → 04 → 05 → 06 → 07 / 08 → 10 → 09 → MD-14. One branch `feat/language-switch` and one PR,
squash-merged.

## SPEC conflicts to resolve in LS-10
- §2: «`uk` (за замовч.)» becomes "the Windows language at first run (uk on a Ukrainian Windows, else en)". The
  i18next `fallbackLng` stays `uk`; a missing key never happens because of the parity test.
- §9 AI lists its own «мова» besides «Мова інтерфейсу». D-61 says one language for everything, so the AI item is
  removed.
- §12: M5 still lists «uk/en»; the M-DIST row and the v0.1.0 release did not include a switch.

## Risks
- Missed text fixed at start in main (besides the tooltip). Mitigation: in LS-03, grep for `t(` calls at module or
  constructor time, then do LS-09 (c).
- en layout overflow in chips and the welcome card. Mitigation: the LS-07 captures and `ui-reviewer`.
- The CI runner is en-US, so the packaged smoke now starts in `en`. Mitigation: no test asserts uk text from a
  packaged run today; LS-09 (b) covers detection by eye.
- Mixed-language history can pull a model back into the old language. Accepted: the instructions name the language
  every turn, and the live check is in LS-09 (d) only if a key exists (as D-49).

## Out of scope / follow-ups
- A "System" option to go back to following Windows; more languages; translating stored history; native dialog
  button language (Windows draws it).

## Results log (moved from CONTEXT, 2026-12-24)
- **Language switch uk / en (D-61, before `v0.1.0`): done (PR #21), plan `docs/plans/2026-12-15-language-switch.md`; LS-09 ✅ owner 2026-12-18; shipped in `v0.1.0`.** First run = Windows display language (`app.getPreferredSystemLanguages()[0]` primary subtag `uk` → uk, else en; fallback `app.getLocale()`; `src/i18n/locale.ts` `localeOfLanguages`); settings v5 `locale` (null = follow Windows each start; v1–v4 → `uk`); main `app/locale.ts` `createLocaleService` (stored ?? detected, stable delegating `t`, `set` + `onChange` → tray tooltip `refreshText` + `chat.stateChanged`); IPC `settings:locale-get` / `-set` (`app/locale-ipc.ts`), `locale` in `chat:state` / `menu:state`; pages build both translators (`renderer/shared/locale.ts`) and pick by state, settings awaits `getLocale()` before mount and keeps `locale` in its store; «Загальне» / «General» section (`GeneralSection.tsx`, segmented radiogroup, `globe` icon); eval `language-switch-history`.
