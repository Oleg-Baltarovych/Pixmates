// M2-16 review: the AI SDK logs call warnings through `process.emitWarning` / `console.warn` unless the global
// `AI_SDK_LOG_WARNINGS` is `false` (read per call in `ai` 7's `logWarnings`). A warning can quote request settings
// and provider text, and the worker has no log channel of its own, so the worker turns it off (`install-guard.ts`).
// Errors are kept quiet per call instead (`service.ts` passes a no-op `onError`). No Electron.

/** Turns the AI SDK's warning logger off on `scope` (`globalThis` in the worker). */
export function silenceSdkWarnings(scope: { AI_SDK_LOG_WARNINGS?: unknown }): void {
  scope.AI_SDK_LOG_WARNINGS = false;
}
