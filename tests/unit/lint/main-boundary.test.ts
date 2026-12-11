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

  // M2-02 security review m4: the Vercel AI gateway (a string-id model over the network with env credentials) is never
  // imported, in main or anywhere else; model instances come from the provider packages only (ADR 003 addendum).
  it.each([
    ["import { gateway } from 'ai';\nexport { gateway };\n", 'src/main/ai/__lint-fixture__.ts'],
    ["import { createGateway as g } from 'ai';\nexport { g };\n", 'src/main/ai/__lint-fixture__.ts'],
    ["import { createGateway } from '@ai-sdk/gateway';\nexport { createGateway };\n", 'src/main/__lint-fixture__.ts'],
    ["import { gateway } from 'ai';\nexport { gateway };\n", 'src/main/storage/db.ts'],
    ["import { gateway } from 'ai';\nexport { gateway };\n", 'tools/__lint-fixture__.ts'],
  ])('%s in %s → boundary[no-gateway]', async (code, file) => {
    expect(await boundaryTags(code, file)).toEqual(['no-gateway']);
  });

  it('other ai imports stay allowed in main', async () => {
    expect(
      await boundaryTags(
        "import { streamText } from 'ai';\nexport { streamText };\n",
        'src/main/ai/__lint-fixture__.ts',
      ),
    ).toEqual([]);
  });

  // ADR 019 §2: `companion/exec.ts` is the only spawn site in the app.
  it.each([
    ["import { spawn } from 'node:child_process';\nexport { spawn };\n", 'src/main/__lint-fixture__.ts'],
    ["import { execFile } from 'child_process';\nexport { execFile };\n", 'src/main/companion/__lint-fixture__.ts'],
    ["import { spawn } from 'node:child_process';\nexport { spawn };\n", 'src/main/storage/db.ts'],
    ["import { fork } from 'node:child_process';\nexport { fork };\n", 'src/main/ai-host/__lint-fixture__.ts'],
  ])('%s in %s → boundary[no-child-process]', async (code, file) => {
    expect(await boundaryTags(code, file)).toEqual(['no-child-process']);
  });

  // M4-13 security review: the same module without an import declaration.
  it.each([
    ["export const cp = await import('node:child_process');"],
    ["export const cp = await import('child_process');"],
    ['export const cp = await import(`node:child_process`);'],
    [
      "import { createRequire } from 'node:module';",
      "export const cp: unknown = createRequire(import.meta.url)('child_process');",
    ],
    [
      "import { createRequire } from 'node:module';",
      'const load = createRequire(import.meta.url);',
      "export const cp: unknown = load('node:child_process');",
    ],
    ["export const cp = process.getBuiltinModule('node:child_process');"],
    ['declare const require: (id: string) => unknown;', 'export const cp = require(`child_process`);'],
  ])('%s … in src/main → boundary[no-child-process]', async (...code) => {
    const source = `${code.join('\n')}\n`;
    for (const file of ['src/main/ai/__lint-fixture__.ts', 'src/main/companion/exec.ts', 'src/main/storage/db.ts']) {
      expect(await boundaryTags(source, file)).toEqual(['no-child-process']);
    }
  });

  // Repo-guard security re-review: Node's internal bindings reach spawn / fs natives without a module name.
  it.each([
    "export const b: unknown = process.binding('spawn_sync');",
    "export const b: unknown = process._linkedBinding('x');",
    "export const b: unknown = process['binding']('fs');",
    "export const b: unknown = process['_linkedBinding']('x');",
  ])('%s in src/main → boundary[no-process-binding]', async (line) => {
    for (const file of ['src/main/ai/__lint-fixture__.ts', 'src/main/companion/exec.ts', 'src/main/storage/db.ts']) {
      expect((await boundaryTags(`${line}\n`, file)).filter((tag) => tag.startsWith('no-'))).toEqual([
        'no-process-binding',
      ]);
    }
  });

  it('other process calls stay allowed in main', async () => {
    const code = 'export const up = process.uptime();\nexport const m = process.memoryUsage();\n';
    expect(await boundaryTags(code, 'src/main/__lint-fixture__.ts')).toEqual([]);
  });

  it('a dynamic import of another module stays allowed in main', async () => {
    const code = "export const m = await import('node:module');\nexport { m as n };\n";
    expect(await boundaryTags(code, 'src/main/__lint-fixture__.ts')).toEqual([]);
  });

  it('companion/exec.ts may import child_process and still may not import SQLite or renderer code', async () => {
    const exec = 'src/main/companion/exec.ts';
    expect(await boundaryTags("import { spawn } from 'node:child_process';\nexport { spawn };\n", exec)).toEqual([]);
    expect(await boundaryTags("import { DatabaseSync } from 'node:sqlite';\nexport { DatabaseSync };\n", exec)).toEqual(
      ['no-sqlite'],
    );
    expect(await boundaryTags("import { x } from '../../renderer/x.ts';\nexport { x };\n", exec)).toEqual([
      'no-renderer',
    ]);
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
