// Test helper (M4-15): the tool host's dev tool deps — all off, or recording fakes a test steers.
import { vi } from 'vitest';
import type { CiFailureText } from '../../../src/main/ai/ci-log.ts';
import type { DevToolDeps } from '../../../src/main/ai-host/tools.ts';
import type { DevStatus } from '../../../src/main/companion/dev-status.ts';
import type { CreateDraftResult } from '../../../src/main/companion/handoffs.ts';

export const DEV_STATUS_OFF: DevStatus = {
  hooks: { on: false, lastEvent: null, minutesAgo: null },
  git: { repo: false, branch: null, dirty: null },
  ci: { on: false, watching: false, red: false },
};

/** Dev deps whose values a test sets through `state`; each call is recorded. */
export function fakeDevTools() {
  const state: { failure: CiFailureText | null; status: DevStatus; draft: CreateDraftResult } = {
    failure: null,
    status: DEV_STATUS_OFF,
    draft: { ok: true, draftId: 'draft-1' },
  };
  const dev = {
    ciFailure: vi.fn(() => Promise.resolve(state.failure)),
    status: vi.fn(() => Promise.resolve(state.status)),
    drafts: {
      create: vi.fn<DevToolDeps['drafts']['create']>(() => state.draft),
      cancel: vi.fn<DevToolDeps['drafts']['cancel']>(() => true),
    },
  } satisfies DevToolDeps;
  return { dev, state };
}

/** No dev feature: the plan never offers a dev tool, so none of these is reached. */
export const devToolsOff = (): DevToolDeps => fakeDevTools().dev;
