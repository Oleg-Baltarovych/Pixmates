// The repo pick of the git/CI service (ADR 019, M4-13/14 security review, M4-16; split out of `git-ci.ts` at M4-24):
// folder → `repoPathSchema` → the repo guard → `remote get-url origin` → github.com slug → `gh repo view <slug>` → the
// canonical slug, stored as `dev.repo` (only by the latest pick, and not after a `clearRepo`). The settings IPC (the
// folder dialog lives there) splits it: `resolveRepo` finds the slug and holds the pick, the user sees the slug, and
// `confirmRepo` stores the held pick (never a slug the user was not shown). A held pick lasts
// `DEV_REPO_CONFIRM_TTL_MS`; a later pick or a clear drops it.
import { z } from 'zod';
import { DEV_REPO_CONFIRM_TTL_MS } from '../../content/dev.ts';
import type { SettingsStore } from '../storage/settings.ts';
import {
  decodeTrim,
  type ExecFailure,
  type ExecRunner,
  ghRepoView,
  gitOriginUrl,
  parseReply,
  type RepoDir,
  repoDirOf,
  type RepoSlug,
  repoSlugOf,
  slugOfRemoteUrl,
} from './exec.ts';
import { repoSlugSchema } from './repo-rules.ts';

/**
 * A git call on the picked repo that did not run or failed: a runner failure, or `unsupported-repo` (the repo guard
 * refused its `.git`: a git dir off the local drives, an include / alternates / attributes filter, …).
 */
export type RepoIssue = ExecFailure | 'unsupported-repo';

/** The repo guard's verdict: git may run in the folder, or why not (`not-repo`: no `.git` in it). */
export type RepoGuard = { readonly ok: true } | { readonly ok: false; readonly code: RepoIssue | 'not-repo' };

export type RepoPickCode =
  /** Not a canonical drive-absolute folder (`repoPathSchema`). */
  | 'invalid-path'
  /** No `.git` in the folder itself (a subfolder, or not a repo at all). */
  | 'not-repo'
  /** A git repo without an `origin` remote. */
  | 'no-origin'
  /** `origin` is not a github.com `owner/name` URL. */
  | 'not-github'
  /** `gh repo view` answered outside its schema. */
  | 'invalid'
  /** A later pick or a `clearRepo` came while this one ran: nothing stored. */
  | 'superseded'
  /**
   * From the runner or the repo guard (`unsupported-repo`); `not-found` from `gh repo view`: GitHub does not know the
   * repo (or the login cannot see it).
   */
  | RepoIssue;

export type RepoPick =
  | { readonly ok: true; readonly repo: { readonly path: string; readonly slug: string } }
  | { readonly ok: false; readonly code: RepoPickCode };

/** `confirmRepo` refusals: no held pick (none, expired, or dropped by a later pick or a clear), or a quit. */
export type RepoConfirm =
  | { readonly ok: true; readonly repo: { readonly path: string; readonly slug: string } }
  | { readonly ok: false; readonly code: 'no-pending' | 'superseded' };

export interface RepoPicker {
  /** Validates the folder, finds its GitHub slug, stores `dev.repo` and syncs the watcher (`resolveRepo` + `confirmRepo`). */
  pickRepo(path: string): Promise<RepoPick>;
  /** Validates the folder and finds its GitHub slug like `pickRepo`, but only holds the pick for `confirmRepo`. */
  resolveRepo(path: string): Promise<RepoPick>;
  /** Stores the held pick (the latest resolve, within `DEV_REPO_CONFIRM_TTL_MS`, no pick or clear since) and syncs. */
  confirmRepo(): RepoConfirm;
  /** Forgets `dev.repo` and stops the watcher. */
  clearRepo(): void;
}

export interface RepoPickerDeps {
  readonly runner: Pick<ExecRunner, 'run'>;
  readonly settings: Pick<SettingsStore, 'get' | 'set'>;
  /** Monotonic clock (ms): the held pick's age. */
  readonly now: () => number;
  /** The watcher's repo guard (`checkRepo` + `gitDirs`). */
  readonly guard: (path: RepoDir) => Promise<RepoGuard>;
  /** A `gh` call's outcome for the watcher's `gh` state (null = it ran). */
  readonly noteGh: (code: ExecFailure | null) => void;
  /** The watcher was closed (quit). */
  readonly closed: () => boolean;
  /** Brings the watcher in line with `dev.repo` after a store. */
  readonly sync: () => void;
}

/** Forgets the stored `dev.repo` (the watcher's `clearRepo`, and the settings' clear while there is no watcher). */
export function clearStoredRepo(settings: Pick<SettingsStore, 'get' | 'set'>): void {
  settings.set({ dev: { ...settings.get().dev, repo: null } });
}

const repoViewSchema = z.object({ nameWithOwner: repoSlugSchema }).strict();

export function createRepoPicker({ runner, settings, now, guard, noteGh, closed, sync }: RepoPickerDeps): RepoPicker {
  /** Bumped by every `resolveRepo` and `clearRepo`: only the latest pick, with no clear after it, stores its repo. */
  let repoTicket = 0;
  /** The resolved pick waiting for the user's confirmation (its ticket must still be the latest). */
  let pending: {
    readonly ticket: number;
    readonly at: number;
    readonly repo: { readonly path: RepoDir; readonly slug: RepoSlug };
  } | null = null;

  async function resolveRepo(folder: string): Promise<RepoPick> {
    repoTicket += 1;
    pending = null;
    const ticket = repoTicket;
    const path = repoDirOf(folder);
    if (path === null) return { ok: false, code: 'invalid-path' };
    if (closed()) return { ok: false, code: 'failed' };
    const guarded = await guard(path);
    if (!guarded.ok) return { ok: false, code: guarded.code };
    const origin = await runner.run(gitOriginUrl(path));
    if (!origin.ok) return { ok: false, code: origin.code === 'not-found' ? 'no-origin' : origin.code };
    // The URL may carry a credential: parsed here, never logged or stored.
    const candidate = slugOfRemoteUrl(decodeTrim(origin.value));
    if (candidate === null) return { ok: false, code: 'not-github' };
    const view = await runner.run(ghRepoView(candidate));
    if (!view.ok) {
      noteGh(view.code);
      return { ok: false, code: view.code };
    }
    noteGh(null);
    const canonical = parseReply(repoViewSchema, view.value);
    const slug = canonical === null ? null : repoSlugOf(canonical.nameWithOwner);
    if (slug === null) return { ok: false, code: 'invalid' };
    if (closed()) return { ok: false, code: 'failed' };
    if (ticket !== repoTicket) return { ok: false, code: 'superseded' };
    const repo = { path, slug };
    pending = { ticket, at: now(), repo };
    return { ok: true, repo };
  }

  function confirmRepo(): RepoConfirm {
    const held = pending;
    pending = null;
    if (closed()) return { ok: false, code: 'superseded' };
    if (held === null) return { ok: false, code: 'no-pending' };
    const age = now() - held.at;
    if (held.ticket !== repoTicket || age < 0 || age > DEV_REPO_CONFIRM_TTL_MS)
      return { ok: false, code: 'no-pending' };
    settings.set({ dev: { ...settings.get().dev, repo: held.repo } });
    sync();
    return { ok: true, repo: held.repo };
  }

  return {
    resolveRepo,
    confirmRepo,
    async pickRepo(folder) {
      const resolved = await resolveRepo(folder);
      if (!resolved.ok) return resolved;
      const confirmed = confirmRepo();
      return confirmed.ok ? confirmed : { ok: false, code: 'superseded' };
    },
    clearRepo() {
      if (closed()) return;
      repoTicket += 1;
      pending = null;
      clearStoredRepo(settings);
      sync();
    },
  };
}
