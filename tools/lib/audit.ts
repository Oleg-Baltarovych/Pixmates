// `pnpm security` (M2-02, M2-01 follow-up; security review m1–m3): what ships is audited at high/critical — the
// production dependencies (shipped in app.asar), the devDependencies Vite bundles into out/renderer (which
// `pnpm audit --prod` cannot see since M2-01) and the Electron runtime. Fail-safe classification: an advisory ships
// when any audit path starts at a shipped root OR its module@version is in the shipped dependency tree (`pnpm ls`), so
// neither a short path list nor a deduped tree hides it. Pure: `tools/security-audit.ts` runs the two fixed commands.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { z } from 'zod';

/** devDependencies whose code or files ship inside out/renderer (Vite bundles them; plan M2-01). */
export const RENDERER_BUNDLED: readonly string[] = [
  'pixi.js',
  'react',
  'react-dom',
  'zustand',
  '@fontsource/tiny5',
  '@fontsource-variable/rubik',
];

/** devDependencies that ship as the runtime itself: electron-builder packs Electron's binaries (security review m1). */
export const SHIPPED_RUNTIME: readonly string[] = ['electron'];

/** Severities that fail `pnpm security` (rules/security.md: no high/critical in what ships). */
const BLOCKING: ReadonlySet<string> = new Set(['high', 'critical']);

const packageJson = z.object({
  dependencies: z.record(z.string(), z.string()).default({}),
  devDependencies: z.record(z.string(), z.string()).default({}),
});

export type PackageJson = z.infer<typeof packageJson>;

/** The dependency lists of `package.json`; throws on a malformed one. */
export function parsePackageJson(raw: unknown): PackageJson {
  return packageJson.parse(raw);
}

const auditReport = z.object({
  advisories: z.record(
    z.string(),
    z.object({
      module_name: z.string(),
      severity: z.string(),
      title: z.string(),
      url: z.string(),
      findings: z.array(z.object({ version: z.string(), paths: z.array(z.string()) })),
    }),
  ),
});

export type AuditReport = z.infer<typeof auditReport>;

/** `pnpm audit --json` output; throws when it is not an audit report (an error response never reads as clean). */
export function parseAuditReport(raw: unknown): AuditReport {
  return auditReport.parse(raw);
}

/** One `pnpm ls --json` package node. `deduped` nodes omit the children pnpm printed at another occurrence. */
interface TreeNode {
  readonly from?: string | undefined;
  readonly version: string;
  /** The package's store directory: one per installed instance, so it identifies a deduped node's full twin. */
  readonly path: string;
  readonly deduped?: boolean | undefined;
  readonly dependencies?: Readonly<Record<string, TreeNode>> | undefined;
}

const treeNode: z.ZodType<TreeNode> = z.lazy(() =>
  z.object({
    from: z.string().optional(),
    version: z.string(),
    path: z.string(),
    deduped: z.boolean().optional(),
    dependencies: z.record(z.string(), treeNode).optional(),
  }),
);

const dependencyTree = z
  .array(
    z.object({
      dependencies: z.record(z.string(), treeNode).default({}),
      optionalDependencies: z.record(z.string(), treeNode).default({}),
      devDependencies: z.record(z.string(), treeNode).default({}),
    }),
  )
  .length(1);

export type DependencyTree = z.infer<typeof dependencyTree>;

/** `pnpm ls --depth Infinity --json` output (one project); throws on anything else. */
export function parseDependencyTree(raw: unknown): DependencyTree {
  return dependencyTree.parse(raw);
}

/** The top-level packages whose dependency trees ship: `dependencies` + {@link RENDERER_BUNDLED} + {@link SHIPPED_RUNTIME}. */
export function shippedRoots(pkg: Pick<PackageJson, 'dependencies'>): string[] {
  return [...Object.keys(pkg.dependencies), ...RENDERER_BUNDLED, ...SHIPPED_RUNTIME];
}

/**
 * `name@version` of every package that ships: the whole production tree (`dependencies`, `optionalDependencies`) plus
 * the subtrees of the devDependencies named in `roots`. A deduped node is expanded from its full twin (same store
 * path) anywhere in the tree; throws when there is none, so an incomplete tree never reads as clean.
 */
export function shippedModules(tree: DependencyTree, roots: readonly string[]): Set<string> {
  const [project] = tree;
  if (project === undefined) throw new Error('pnpm ls: no project');
  const full = new Map<string, TreeNode>();
  const index = (deps: Readonly<Record<string, TreeNode>>): void => {
    for (const child of Object.values(deps)) {
      if (child.deduped !== true && !full.has(child.path)) full.set(child.path, child);
      if (child.dependencies !== undefined) index(child.dependencies);
    }
  };
  index(project.dependencies);
  index(project.optionalDependencies);
  index(project.devDependencies);

  const shipped = new Set<string>();
  const seen = new Set<string>();
  const walk = (name: string, entry: TreeNode): void => {
    if (seen.has(entry.path)) return;
    seen.add(entry.path);
    shipped.add(`${entry.from ?? name}@${entry.version}`);
    const expanded = entry.deduped === true ? full.get(entry.path) : entry;
    if (expanded === undefined)
      throw new Error(`pnpm ls: deduped ${entry.from ?? name}@${entry.version} has no full entry`);
    for (const [childName, child] of Object.entries(expanded.dependencies ?? {})) walk(childName, child);
  };
  const wanted = new Set(roots);
  for (const [name, entry] of Object.entries({ ...project.dependencies, ...project.optionalDependencies }))
    walk(name, entry);
  for (const [name, entry] of Object.entries(project.devDependencies)) if (wanted.has(name)) walk(name, entry);
  return shipped;
}

export interface ShippedFinding {
  readonly module: string;
  readonly severity: string;
  readonly title: string;
  readonly url: string;
  /** The first audit path (`.>root>…>module`) that starts at a shipped root, else the shipped module@version. */
  readonly via: string;
}

/** High/critical advisories that ship: an audit path from a shipped root, or the module@version in `modules`. */
export function shippedFindings(
  report: AuditReport,
  roots: readonly string[],
  modules: ReadonlySet<string>,
): ShippedFinding[] {
  const shipped = new Set(roots);
  const found: ShippedFinding[] = [];
  for (const advisory of Object.values(report.advisories)) {
    if (!BLOCKING.has(advisory.severity)) continue;
    const path = advisory.findings
      .flatMap((f) => f.paths)
      .find((p) => {
        const [dot, top] = p.split('>');
        return dot === '.' && top !== undefined && shipped.has(top);
      });
    const inTree = advisory.findings.map((f) => `${advisory.module_name}@${f.version}`).find((id) => modules.has(id));
    const via = path ?? (inTree === undefined ? undefined : `${inTree} (in the shipped dependency tree)`);
    if (via === undefined) continue;
    found.push({
      module: advisory.module_name,
      severity: advisory.severity,
      title: advisory.title,
      url: advisory.url,
      via,
    });
  }
  return found;
}

/** Bare package specifiers in static, re-export, side-effect and dynamic imports, and CSS `url('@scope/…')`. */
const SPECIFIER = /(?:\bfrom|\bimport)\s*\(?\s*['"]([^'"./][^'"]*)['"]|url\(\s*['"](@[^'"]+)['"]/g;

const packageOf = (specifier: string): string =>
  specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : (specifier.split('/')[0] ?? specifier);

/**
 * Every package `src` imports that `pnpm security` would not audit (security review m2), as `<file>: <package> (…)`.
 * `src/main` runs from app.asar, so it may import only `dependencies`, `node:` built-ins and `electron`; every other
 * file (renderer, preload, shared, core, content) may also import {@link RENDERER_BUNDLED} and {@link SHIPPED_RUNTIME}.
 */
export function unauditedImports(srcDir: string, pkg: Pick<PackageJson, 'dependencies'>): string[] {
  const deps = new Set(Object.keys(pkg.dependencies));
  const bundled = new Set([...deps, ...RENDERER_BUNDLED, ...SHIPPED_RUNTIME]);
  const problems: string[] = [];
  const files = readdirSync(srcDir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.(ts|tsx|css)$/.test(e.name))
    .map((e) => join(e.parentPath, e.name))
    .sort();
  for (const path of files) {
    const file = relative(srcDir, path).replaceAll('\\', '/');
    const inMain = file.startsWith('main/');
    for (const match of readFileSync(path, 'utf8').matchAll(SPECIFIER)) {
      const specifier = match[1] ?? match[2];
      if (specifier === undefined) continue;
      const name = packageOf(specifier);
      if (inMain) {
        if (!deps.has(name) && name !== 'electron' && !name.startsWith('node:')) {
          problems.push(`${file}: ${name} (main: not in dependencies)`);
        }
      } else if (!bundled.has(name)) {
        problems.push(`${file}: ${name} (not in dependencies or RENDERER_BUNDLED)`);
      }
    }
  }
  return problems;
}
