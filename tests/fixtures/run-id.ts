import type { WatchedRunId } from '../../src/core/dev/ci.ts';

/**
 * A run id for engine tests that feed `ci` signals directly. Test-only: in the app only `ciStep` mints one, from a
 * parsed `run list` row; the engine's `validate.ts` still rejects a bad id, which some tests pass on purpose.
 */
// Test-only mint (see above): a plain number cast to the brand.
export const runId = (id: number): WatchedRunId => id as WatchedRunId;
