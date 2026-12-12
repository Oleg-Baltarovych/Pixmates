// `node tools/build-icon.ts` (plan M-DIST MD-01): rewrites only build/icon.ico (generated, git-ignored) from the default
// character as `pnpm sprites` last wrote it to resources/characters/. `pnpm sprites` already does this after building
// the default pack (build-sprites.ts); this entry is for the icon alone. Same pack → same bytes (it prints the hash).
import { DEFAULT_CHARACTER } from '../src/content/stage.ts';
import { writeAppIcon } from './lib/app-icon.ts';
import { parseCli, runCli, wantsHelp } from './lib/cli.ts';

const USAGE = `Usage: node tools/build-icon.ts

Writes build/icon.ico from ${DEFAULT_CHARACTER} in resources/characters/ (run \`pnpm sprites\` first).`;

await runCli(USAGE, () => {
  if (wantsHelp(parseCli({ usage: USAGE, options: {} }, process.argv.slice(2)))) {
    console.log(USAGE);
    return;
  }
  console.log(writeAppIcon());
});
