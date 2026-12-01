// M2-02 (M2-01 follow-up) + M2-02 security review m1–m3: `pnpm security` audits what ships — the production
// dependencies (app.asar), the devDependencies Vite bundles into out/renderer (pixi.js, react, react-dom, the fonts) and
// the Electron runtime — at high/critical. An advisory is shipped when any of its audit paths starts at a shipped root
// or its module@version is in the shipped dependency tree (`pnpm ls`), so a wrong path list cannot hide it.
// Advisories reachable only through dev tooling (eslint, vitest, …) are reported by CI's non-blocking full audit.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseAuditReport,
  parseDependencyTree,
  parsePackageJson,
  RENDERER_BUNDLED,
  SHIPPED_RUNTIME,
  shippedFindings,
  shippedModules,
  shippedRoots,
  unauditedImports,
} from '../../../tools/lib/audit.ts';

const root = join(import.meta.dirname, '..', '..', '..');
const fixtures = join(root, 'tests', 'fixtures', 'audit');
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
const pkg = parsePackageJson(readJson(join(root, 'package.json')));

const advisory = (id: number, module_name: string, severity: string, paths: string[], version = '1.0.0') => ({
  id,
  module_name,
  severity,
  title: `${module_name} issue`,
  url: `https://github.com/advisories/GHSA-${String(id)}`,
  findings: [{ version, paths }],
});

const report = (...advisories: ReturnType<typeof advisory>[]) => ({
  advisories: Object.fromEntries(advisories.map((a) => [String(a.id), a])),
  metadata: { vulnerabilities: {} },
});

/** A `pnpm ls --json` node (the real keys; see tests/fixtures/audit/pnpm-ls.json). */
const node = (name: string, version: string, dependencies?: Record<string, unknown>, deduped = false) => ({
  from: name,
  version,
  resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
  path: `C:\\repo\\node_modules\\.pnpm\\${name}@${version}\\node_modules\\${name}`,
  ...(dependencies === undefined ? {} : { dependencies }),
  ...(deduped ? { deduped: true, dedupedDependenciesCount: 1 } : {}),
});

const tree = (dependencies: Record<string, unknown>, devDependencies: Record<string, unknown> = {}) =>
  parseDependencyTree([
    { name: 'pixmates', version: '0.0.0', path: 'C:\\repo', private: true, dependencies, devDependencies },
  ]);

describe('shippedFindings by audit path', () => {
  const roots = ['zod', 'ai', 'react', 'pixi.js'];
  const none = new Set<string>();

  it('flags a high or critical advisory reached from a shipped root, through any of its paths', () => {
    const found = shippedFindings(
      parseAuditReport(
        report(
          advisory(1, 'cross-spawn', 'critical', ['.>eslint>cross-spawn', '.>ai>x>cross-spawn']),
          advisory(2, 'scheduler', 'high', ['.>react>scheduler']),
          advisory(3, 'zod', 'high', ['.>zod']),
        ),
      ),
      roots,
      none,
    );
    expect(found).toEqual([
      {
        module: 'cross-spawn',
        severity: 'critical',
        title: 'cross-spawn issue',
        url: 'https://github.com/advisories/GHSA-1',
        via: '.>ai>x>cross-spawn',
      },
      {
        module: 'scheduler',
        severity: 'high',
        title: 'scheduler issue',
        url: 'https://github.com/advisories/GHSA-2',
        via: '.>react>scheduler',
      },
      {
        module: 'zod',
        severity: 'high',
        title: 'zod issue',
        url: 'https://github.com/advisories/GHSA-3',
        via: '.>zod',
      },
    ]);
  });

  it('ignores dev-only paths and anything below high', () => {
    const found = shippedFindings(
      parseAuditReport(
        report(
          advisory(1, 'cross-spawn', 'critical', ['.>eslint>cross-spawn', '.>typescript-eslint>eslint>cross-spawn']),
          advisory(2, 'minimatch', 'moderate', ['.>ai>minimatch']),
          advisory(3, 'x', 'low', ['.>zod>x']),
          // A root whose name only starts like a shipped one is not it.
          advisory(4, 'y', 'high', ['.>reactive>y', '.>zod-extra>y']),
        ),
      ),
      roots,
      none,
    );
    expect(found).toEqual([]);
  });

  it('an empty report is clean; a malformed one is refused, never read as clean', () => {
    expect(shippedFindings(parseAuditReport({ advisories: {}, metadata: {} }), roots, none)).toEqual([]);
    expect(() => parseAuditReport({ error: { code: 'ERR_PNPM_AUDIT_BAD_RESPONSE' } })).toThrow();
    expect(() => parseAuditReport({ advisories: { 1: { module_name: 'x' } } })).toThrow();
  });
});

describe('shippedModules + shippedFindings by tree membership (fail-safe)', () => {
  it('the whole production tree ships, plus the subtrees of the shipped dev roots only', () => {
    const modules = shippedModules(
      tree(
        { zod: node('zod', '4.0.0'), ai: node('ai', '7.0.0', { 'json-schema': node('json-schema', '0.4.0') }) },
        {
          react: node('react', '19.0.0', { scheduler: node('scheduler', '0.27.0') }),
          eslint: node('eslint', '10.0.0', { 'cross-spawn': node('cross-spawn', '7.0.6') }),
        },
      ),
      ['react'],
    );
    expect([...modules].sort()).toEqual([
      'ai@7.0.0',
      'json-schema@0.4.0',
      'react@19.0.0',
      'scheduler@0.27.0',
      'zod@4.0.0',
    ]);
  });

  it('a deduped shipped node is expanded from wherever pnpm printed its children', () => {
    const modules = shippedModules(
      tree(
        { ai: node('ai', '7.0.0', { 'cross-spawn': node('cross-spawn', '7.0.6', undefined, true) }) },
        {
          eslint: node('eslint', '10.0.0', {
            'cross-spawn': node('cross-spawn', '7.0.6', { which: node('which', '2.0.2') }),
          }),
        },
      ),
      [],
    );
    expect(modules).toEqual(new Set(['ai@7.0.0', 'cross-spawn@7.0.6', 'which@2.0.2']));
  });

  it('a deduped node whose children are printed nowhere fails, never reads as clean', () => {
    expect(() =>
      shippedModules(tree({ ai: node('ai', '7.0.0', { x: node('x', '1.0.0', undefined, true) }) }), []),
    ).toThrow(/x@1\.0\.0/);
  });

  it('flags an advisory whose module@version ships even when every audit path names a dev root', () => {
    const found = shippedFindings(
      parseAuditReport(report(advisory(1, 'cross-spawn', 'critical', ['.>eslint>cross-spawn'], '7.0.6'))),
      ['ai'],
      new Set(['ai@7.0.0', 'cross-spawn@7.0.6']),
    );
    expect(found).toEqual([
      {
        module: 'cross-spawn',
        severity: 'critical',
        title: 'cross-spawn issue',
        url: 'https://github.com/advisories/GHSA-1',
        via: 'cross-spawn@7.0.6 (in the shipped dependency tree)',
      },
    ]);
    // Another version of the same module in the shipped tree is not this finding.
    expect(
      shippedFindings(
        parseAuditReport(report(advisory(1, 'cross-spawn', 'critical', ['.>eslint>cross-spawn'], '7.0.6'))),
        ['ai'],
        new Set(['cross-spawn@7.0.7']),
      ),
    ).toEqual([]);
  });

  // The real output shape of `pnpm audit --json` / `pnpm ls --depth Infinity --json` from pnpm 12.21 (trimmed; local
  // paths replaced): the eslint chain's critical cross-spawn is dev-only, the moderate minimatch is below the bar.
  it('parses the real pnpm 12 outputs; the dev-only critical stays out', () => {
    const audit = parseAuditReport(readJson(join(fixtures, 'pnpm-audit.json')));
    expect(Object.values(audit.advisories).map((a) => [a.module_name, a.severity])).toEqual([
      ['minimatch', 'moderate'],
      ['cross-spawn', 'critical'],
    ]);
    const lsTree = parseDependencyTree(readJson(join(fixtures, 'pnpm-ls.json')));
    const roots = ['@ai-sdk/anthropic', '@ai-sdk/openai-compatible', 'zod', 'react'];
    const modules = shippedModules(lsTree, roots);
    expect(modules).toContain('@ai-sdk/provider@4.0.39');
    expect(modules).toContain('react@19.3.1');
    expect([...modules].some((m) => m.startsWith('cross-spawn@') || m.startsWith('eslint@'))).toBe(false);
    expect(shippedFindings(audit, roots, modules)).toEqual([]);
  });

  it('refuses a tree that is not pnpm ls output', () => {
    expect(() => parseDependencyTree({ error: 'x' })).toThrow();
    expect(() => parseDependencyTree([])).toThrow();
    expect(() => parseDependencyTree([{ name: 'p', dependencies: { a: { version: '1' } } }])).toThrow();
  });
});

describe('shippedRoots', () => {
  it('= the production dependencies + the renderer-bundled devDependencies + the Electron runtime', () => {
    expect(shippedRoots(pkg)).toEqual([...Object.keys(pkg.dependencies), ...RENDERER_BUNDLED, ...SHIPPED_RUNTIME]);
    expect(SHIPPED_RUNTIME).toEqual(['electron']);
  });

  it('every renderer-bundled and runtime name is a devDependency', () => {
    for (const name of [...RENDERER_BUNDLED, ...SHIPPED_RUNTIME])
      expect(Object.keys(pkg.devDependencies)).toContain(name);
  });

  it('package.json is parsed, not cast', () => {
    expect(() => parsePackageJson({ dependencies: { zod: 4 } })).toThrow();
    expect(parsePackageJson({ name: 'x' })).toEqual({ dependencies: {}, devDependencies: {} });
  });
});

describe('unauditedImports (every package src/ imports is audited)', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function srcTree(files: Record<string, string>): string {
    dir = mkdtempSync(join(tmpdir(), 'pixmates-audit-src-'));
    for (const [name, text] of Object.entries(files)) {
      const path = join(dir, name);
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, text);
    }
    return dir;
  }

  const fakePkg = {
    dependencies: { zod: '4.0.0', ai: '7.0.0' },
    devDependencies: { react: '19.0.0', eslint: '10.0.0' },
  };

  it('main may import dependencies, node: built-ins and electron only', () => {
    const src = srcTree({
      'main/ok.ts':
        "import { z } from 'zod';\nimport { join } from 'node:path';\nimport { app } from 'electron';\nexport type { X } from 'ai/internal';\n",
      'main/bad.ts': "import React from 'react';\nconst m = await import('eslint');\nimport 'left-pad';\n",
    });
    expect(unauditedImports(src, fakePkg)).toEqual([
      'main/bad.ts: react (main: not in dependencies)',
      'main/bad.ts: eslint (main: not in dependencies)',
      'main/bad.ts: left-pad (main: not in dependencies)',
    ]);
  });

  it('renderer, preload, shared and the rest may also import the renderer-bundled devDependencies and electron', () => {
    const src = srcTree({
      'renderer/ok.tsx': "import { createRoot } from 'react-dom/client';\nimport { z } from 'zod';\n",
      'renderer/ok.css': "@font-face { src: url('@fontsource/tiny5/files/x.woff2'); }\n",
      'preload/ok.ts': "import { contextBridge } from 'electron';\n",
      'shared/bad.ts':
        "import { x } from '@scope/unlisted/deep';\nconst y = import(\"vitest\");\nimport { join } from 'node:path';\n",
    });
    expect(unauditedImports(src, fakePkg)).toEqual([
      'shared/bad.ts: @scope/unlisted (not in dependencies or RENDERER_BUNDLED)',
      'shared/bad.ts: vitest (not in dependencies or RENDERER_BUNDLED)',
      'shared/bad.ts: node:path (not in dependencies or RENDERER_BUNDLED)',
    ]);
  });

  it('the real src/ imports only audited packages', () => {
    const found = unauditedImports(join(root, 'src'), pkg);
    expect(found).toEqual([]);
  });
});
