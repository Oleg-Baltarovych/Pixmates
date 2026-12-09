// Temp folders for tests. Every folder made here is removed when the test file finishes, even if a test threw.
// Import it from a test file (or a fixture used by one): the cleanup hook registers in that file's scope.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const made: string[] = [];

/** Creates `%TEMP%/pixmates-<name>-XXXXXX` and removes it (links unlinked, not followed) after the file's tests. */
export function makeTempDir(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `pixmates-${name}-`));
  made.push(dir);
  return dir;
}

/** Removes every folder made so far. Runs by itself after the file; call it earlier only to free a folder. */
export function cleanTempDirs(): void {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

afterAll(cleanTempDirs);
