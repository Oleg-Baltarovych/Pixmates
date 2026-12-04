// Production-build guard (M1-02 security review M1): dev-only main code (`src/main/dev/*`, dev switches) must be
// tree-shaken out of `out/main` by the build-time gate (`src/main/app/dev-build.ts`). Two independent checks, so a
// leak is caught even if a bundler default starts stripping comments or mangling names:
// - shape: the production main bundle is `index.js` + the AI worker entry `ai-worker.js` + their one named shared
//   chunk (ADR 017 §3); any other file (a chunk emitted for an ungated `import()`) fails;
// - text: rolldown keeps a `// src/main/<path>.ts` comment per bundled module, the dev switch names are string
//   literals, and the dev modules' exported names survive in a chunk's export list.
// Plus (D-41, ADR 017): only `ai-worker.js` may import the AI SDK packages; in `index.js` they could never be unloaded.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/** The only files a production `out/main` may contain (paths relative to it, `/`-separated). */
export const MAIN_BUNDLE_FILES: readonly string[] = [
  'index.js',
  'ai-worker.js',
  // The worker port contract (`src/shared/ai-worker.ts`), imported by both entries (named in electron.vite.config.ts),
  // with the shared modules it imports (its bounds in `shared/limits.ts` and what that file imports), and core
  // `ai/turn.ts` (the per-step tool rules both sides apply, M2-16) and `shared/cost.ts` (the worker's usage mapping,
  // main's usage meter, M2-16 review).
  'chunks/ai-contract.js',
];

/** The one main-build file allowed to import the AI SDK (ADR 017 §2). */
const AI_WORKER_BUNDLE = 'ai-worker.js';

/** A static or dynamic import of `ai`, `@ai-sdk/*` or `ai-sdk-ollama` (each with any subpath) in emitted ESM. */
const AI_SDK_IMPORT =
  /(?:\bfrom|\bimport)\s*\(?\s*["'](?:ai(?:\/[^"']*)?|@ai-sdk\/[^"']+|ai-sdk-ollama(?:\/[^"']*)?)["']/;

/** Text that only dev-only code puts into a main bundle. */
export const DEV_MARKERS = [
  '// src/main/dev/',
  'capture-stage',
  'dev-windows',
  'capture-poses',
  'dev-switches',
  'capture-menu',
  'capture-scenario',
  'capture-chat',
  'capture-settings',
  // Exported names of src/main/dev/capture.ts.
  'captureStageForDev',
  'captureSwitchesForDev',
  'DEV_SWITCHES',
  'devSwitchCount',
  'composeShot',
  'CAPTURE_BACKDROPS',
  // Exported names of src/main/dev/capture-menu.ts (M1-31) and capture-chat.ts (M2-21).
  'captureMenuForDev',
  'CAPTURE_WALLPAPERS',
  'captureWait',
  'compositeOverWallpaper',
  'captureChatForDev',
  // Exported names of capture-menu.ts for the chat / settings scales (M2-24).
  'CAPTURE_SCALES',
  'zoomToScale',
  // Exported names of src/main/dev/capture-settings.ts (M2-23).
  'captureSettingsForDev',
  // Exported names of src/main/dev/capture-scenario.ts and scenarios.ts (M1-33).
  'captureScenarioForDev',
  'CAPTURE_SCENARIOS',
  'scenarioArg',
  'scenarioPhaseOf',
  'scenarioFolderOf',
  'scenarioStart',
  'scenarioProblems',
  'scenarioIndex',
  'switchHalves',
  'SCENARIO_SEED',
  'CHAT_TURN',
] as const;

/**
 * Every problem under `dir` (recursively; paths relative to `dir`, `/`-separated): `<file>: not in the main bundle`
 * for a file outside {@link MAIN_BUNDLE_FILES}, `<file>: <marker>` for each dev marker it contains, and
 * `<file>: imports the AI SDK …` for an AI SDK import outside `ai-worker.js`.
 */
export function findDevLeaks(dir: string): string[] {
  const hits: string[] = [];
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const file = relative(dir, path).replaceAll('\\', '/');
    if (!MAIN_BUNDLE_FILES.includes(file)) hits.push(`${file}: not in the main bundle`);
    const text = readFileSync(path, 'utf8');
    for (const marker of DEV_MARKERS) if (text.includes(marker)) hits.push(`${file}: ${marker}`);
    if (file !== AI_WORKER_BUNDLE && AI_SDK_IMPORT.test(text)) {
      hits.push(`${file}: imports the AI SDK (only ${AI_WORKER_BUNDLE} may)`);
    }
  }
  return hits;
}
