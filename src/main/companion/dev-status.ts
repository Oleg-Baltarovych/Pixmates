// `get_dev_status` (SPEC §6.4, plan M4 F4, M4-15): what the model may learn about the user's dev setup — the hooks
// feature and the last Claude Code event kind (with minutes since), the picked repo's branch and dirty count, the CI
// watcher and whether its latest run is red; git is probed only while the watcher is on. Never a path, a file name,
// a session id or slot, a hook payload, a token or a run id. The branch is a name someone else chose (untrusted): the tool host sends the whole value as JSON in a
// `dev-status` data block, and the result taints the turn (`BUILTIN_TOOL_RESULT`).
import type { AgentKind } from '../../core/dev/signals.ts';
import type { GitCi } from './git-ci.ts';

/** The last Claude Code event the hooks route turned into a signal (kind only), wall-clock ms. */
export interface LastAgentEvent {
  readonly kind: AgentKind;
  readonly at: number;
}

/** The tool's value (JSON). Null = unknown or off. */
export interface DevStatus {
  readonly hooks: {
    readonly on: boolean;
    readonly lastEvent: AgentKind | null;
    readonly minutesAgo: number | null;
  };
  readonly git: { readonly repo: boolean; readonly branch: string | null; readonly dirty: number | null };
  readonly ci: { readonly on: boolean; readonly watching: boolean; readonly red: boolean };
}

export interface DevStatusDeps {
  /** The stored dev features (`settings.json` `dev`; structural, so the tool host never reaches the settings store). */
  readonly settings: {
    get(): { readonly dev: { readonly hooks: boolean; readonly ci: boolean; readonly repo: object | null } };
  };
  /** The watcher, once it exists (its runner may be unavailable: undefined). */
  readonly gitCi: () => Pick<GitCi, 'probe' | 'status' | 'hasFailure'> | undefined;
  readonly lastAgent: () => LastAgentEvent | null;
  /** Wall-clock ms. */
  readonly now: () => number;
}

const MS_PER_MINUTE = 60_000;

/**
 * Reads the status now: one `git` probe when the CI watcher is on with a repo picked; nothing else spawns. Never
 * rejects.
 */
export function createDevStatusReader(deps: DevStatusDeps): () => Promise<DevStatus> {
  return async () => {
    const { dev } = deps.settings.get();
    const ci = deps.gitCi();
    const last = dev.hooks ? deps.lastAgent() : null;
    const now = deps.now();
    const age = last === null || last.at > now ? null : Math.floor((now - last.at) / MS_PER_MINUTE);
    let branch: string | null = null;
    let dirty: number | null = null;
    // The repo is read only while the user has the git / CI watcher on (ADR 019): a picked repo alone is not consent.
    if (dev.ci && dev.repo !== null && ci !== undefined) {
      try {
        const probe = await ci.probe();
        if (probe.kind === 'ok') {
          branch = probe.branch;
          dirty = probe.dirty;
        }
      } catch {
        // The runner answers every failure as a result; a throw leaves the fields unknown.
      }
    }
    return {
      hooks: { on: dev.hooks, lastEvent: age === null ? null : (last?.kind ?? null), minutesAgo: age },
      git: { repo: dev.repo !== null, branch, dirty },
      ci: {
        on: dev.ci,
        watching: ci?.status().watching ?? false,
        red: ci?.hasFailure() ?? false,
      },
    };
  };
}
