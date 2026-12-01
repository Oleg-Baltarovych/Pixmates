// `pnpm security` (M2-02, M2-01 follow-up): what ships is audited at high/critical — the production dependencies
// (shipped in app.asar) and the devDependencies Vite bundles into out/renderer, which `pnpm audit --prod` cannot see
// since M2-01. Pure: `tools/security-audit.ts` runs `pnpm audit --json` and hands the report here.
import { z } from 'zod';

/** devDependencies whose code or files ship inside out/renderer (Vite bundles them; plan M2-01). */
export const RENDERER_BUNDLED: readonly string[] = [
  'pixi.js',
  'react',
  'react-dom',
  '@fontsource/tiny5',
  '@fontsource-variable/rubik',
];

/** Severities that fail `pnpm security` (rules/security.md: no high/critical in what ships). */
const BLOCKING: ReadonlySet<string> = new Set(['high', 'critical']);

const auditReport = z.object({
  advisories: z.record(
    z.string(),
    z.object({
      module_name: z.string(),
      severity: z.string(),
      title: z.string(),
      url: z.string(),
      findings: z.array(z.object({ paths: z.array(z.string()) })),
    }),
  ),
});

export type AuditReport = z.infer<typeof auditReport>;

/** `pnpm audit --json` output; throws when it is not an audit report (an error response never reads as clean). */
export function parseAuditReport(raw: unknown): AuditReport {
  return auditReport.parse(raw);
}

/** The top-level packages whose dependency trees ship: `dependencies` + {@link RENDERER_BUNDLED}. */
export function shippedRoots(pkg: { readonly dependencies: Readonly<Record<string, string>> }): string[] {
  return [...Object.keys(pkg.dependencies), ...RENDERER_BUNDLED];
}

export interface ShippedFinding {
  readonly module: string;
  readonly severity: string;
  readonly title: string;
  readonly url: string;
  /** The first audit path (`.>root>…>module`) that starts at a shipped root. */
  readonly path: string;
}

/** High/critical advisories reachable from a shipped root (paths that start only at dev tooling are skipped). */
export function shippedFindings(report: AuditReport, roots: readonly string[]): ShippedFinding[] {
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
    if (path === undefined) continue;
    found.push({
      module: advisory.module_name,
      severity: advisory.severity,
      title: advisory.title,
      url: advisory.url,
      path,
    });
  }
  return found;
}
