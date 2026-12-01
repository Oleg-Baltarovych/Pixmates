// M2-02 (M2-01 follow-up): `pnpm security` audits what ships — the production dependencies (app.asar) and the
// devDependencies Vite bundles into out/renderer (pixi.js, react, react-dom, the fonts) — at high/critical. Advisories
// reachable only through dev tooling (eslint, vitest, …) are reported by CI's non-blocking full audit instead.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseAuditReport, RENDERER_BUNDLED, shippedFindings, shippedRoots } from '../../../tools/lib/audit.ts';

const root = join(import.meta.dirname, '..', '..', '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
};

const advisory = (id: number, module_name: string, severity: string, paths: string[]) => ({
  id,
  module_name,
  severity,
  title: `${module_name} issue`,
  url: `https://github.com/advisories/GHSA-${String(id)}`,
  findings: [{ version: '1.0.0', paths }],
});

const report = (...advisories: ReturnType<typeof advisory>[]) => ({
  advisories: Object.fromEntries(advisories.map((a) => [String(a.id), a])),
  metadata: { vulnerabilities: {} },
});

describe('shippedFindings', () => {
  const roots = ['zod', 'ai', 'react', 'pixi.js'];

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
    );
    expect(found).toEqual([
      {
        module: 'cross-spawn',
        severity: 'critical',
        title: 'cross-spawn issue',
        url: 'https://github.com/advisories/GHSA-1',
        path: '.>ai>x>cross-spawn',
      },
      {
        module: 'scheduler',
        severity: 'high',
        title: 'scheduler issue',
        url: 'https://github.com/advisories/GHSA-2',
        path: '.>react>scheduler',
      },
      {
        module: 'zod',
        severity: 'high',
        title: 'zod issue',
        url: 'https://github.com/advisories/GHSA-3',
        path: '.>zod',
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
    );
    expect(found).toEqual([]);
  });

  it('an empty report is clean; a malformed one is refused, never read as clean', () => {
    expect(shippedFindings(parseAuditReport({ advisories: {}, metadata: {} }), roots)).toEqual([]);
    expect(() => parseAuditReport({ error: { code: 'ERR_PNPM_AUDIT_BAD_RESPONSE' } })).toThrow();
    expect(() => parseAuditReport({ advisories: { 1: { module_name: 'x' } } })).toThrow();
  });
});

describe('shippedRoots', () => {
  it('= the production dependencies + the renderer-bundled devDependencies', () => {
    expect(shippedRoots(pkg)).toEqual([...Object.keys(pkg.dependencies), ...RENDERER_BUNDLED]);
  });

  it('every renderer-bundled name is a devDependency', () => {
    for (const name of RENDERER_BUNDLED) expect(Object.keys(pkg.devDependencies)).toContain(name);
  });

  // A new library imported by a renderer or preload must be audited: it is either a dependency or listed as bundled.
  it('covers every package a renderer or preload imports', () => {
    const files = ['src/renderer', 'src/preload'].flatMap((dir) =>
      readdirSync(join(root, dir), { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile() && /\.(ts|tsx|css)$/.test(e.name))
        .map((e) => join(e.parentPath, e.name)),
    );
    const specifiers = files.flatMap((file) => {
      const text = readFileSync(file, 'utf8');
      return [...text.matchAll(/(?:from|import)\s*['"]([^'".][^'"]*)['"]|url\(\s*['"](@[^'"]+)['"]/g)].flatMap((m) => {
        const spec = m[1] ?? m[2];
        return spec === undefined ? [] : [spec];
      });
    });
    const packages = new Set(
      specifiers.map((s) => (s.startsWith('@') ? s.split('/').slice(0, 2).join('/') : (s.split('/')[0] ?? s))),
    );
    // `electron` is the runtime itself (preloads import contextBridge / ipcRenderer from it), not a shipped package.
    packages.delete('electron');
    expect(packages.size).toBeGreaterThan(0);
    const roots = shippedRoots(pkg);
    for (const name of packages) expect(roots).toContain(name);
  });
});
