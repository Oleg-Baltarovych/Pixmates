// Release notes + tag check for `.github/workflows/release.yml` (M-DIST MD-04, ADR 020 §3/§5). Logic and usage:
// tools/lib/release-notes.ts. Reads package.json + CHANGELOG.md from the repo root; relative --sums / --out are from cwd.
import { join } from 'node:path';
import { runReleaseNotes } from './lib/release-notes.ts';

process.exitCode = runReleaseNotes(
  process.argv.slice(2),
  process.env,
  { root: join(import.meta.dirname, '..'), cwd: process.cwd() },
  {
    log: (line) => {
      console.log(line);
    },
    error: (line) => {
      console.error(line);
    },
  },
);
