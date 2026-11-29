import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';

// The main-process import boundaries in eslint.config.js (rules/main.md, ADR 008): only storage/db.ts imports SQLite,
// and the db.ts override keeps the other main patterns (a later config object replaces the rule's options).
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
// Virtual paths: the project service cannot type them, and these rules are syntactic.
const eslint = new ESLint({ cwd: root, overrideConfig: tseslint.configs.disableTypeChecked });

async function boundaryTags(code: string, file: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: path.join(root, file) });
  if (!result) throw new Error('ESLint returned no result');
  return result.messages.map(
    (message) => /boundary\[([a-z-]+)\]/u.exec(message.message)?.[1] ?? `other:${message.ruleId ?? 'fatal'}`,
  );
}

const SQLITE_IMPORTS = [
  "import { DatabaseSync } from 'node:sqlite'; export { DatabaseSync };",
  "import type { StatementSync } from 'node:sqlite'; export type { StatementSync };",
  "import Database from 'better-sqlite3'; export { Database };",
];

describe('ESLint main boundary', () => {
  it.each(SQLITE_IMPORTS)('%s outside storage/db.ts → boundary[no-sqlite]', async (line) => {
    for (const file of ['src/main/__lint-fixture__.ts', 'src/main/storage/__lint-fixture__.ts']) {
      expect(await boundaryTags(`${line}\n`, file)).toEqual(['no-sqlite']);
    }
  });

  it('storage/db.ts may import node:sqlite and still may not import renderer code', async () => {
    const db = 'src/main/storage/db.ts';
    expect(await boundaryTags("import { DatabaseSync } from 'node:sqlite';\nexport { DatabaseSync };\n", db)).toEqual(
      [],
    );
    expect(await boundaryTags("import { x } from '../../renderer/x.ts';\nexport { x };\n", db)).toEqual([
      'no-renderer',
    ]);
  });
});
