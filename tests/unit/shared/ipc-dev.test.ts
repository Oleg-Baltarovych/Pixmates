// M4-16 [security]: the dev companion contracts (plan M4 Design → Shared → `shared/ipc.ts`): the settings' «Dev
// companion» channels and the chat's notices / handoff cards accept what main and the pages need and refuse malformed,
// oversize or extra fields. The dev token cannot cross: a snippet must carry `TOKEN_MASK` after every `Bearer `, no
// request has a path, slug or token field, and the repo is confirmed with an empty request. Handlers:
// tests/unit/main/companion-settings-ipc.test.ts.
import { describe, expect, expectTypeOf, it } from 'vitest';
import { SAY_MAX } from '../../../src/content/ai.ts';
import { HANDOFF_BODY_MAX, HANDOFF_QUEUE_MAX, MCP_SAY_MAX } from '../../../src/content/dev.ts';
import type { NotifyLevel } from '../../../src/core/dev/signals.ts';
import type { GhState, WatchIssue } from '../../../src/main/companion/git-ci.ts';
import type { RepoConfirm, RepoIssue, RepoPickCode } from '../../../src/main/companion/repo-pick.ts';
import type { TransferCode } from '../../../src/main/companion/handoffs.ts';
import type { ConnectionCheck } from '../../../src/main/companion/connection-file.ts';
import type { ViaStatus } from '../../../src/main/companion/dev-events.ts';
import type { CompanionStatus, RotateResult } from '../../../src/main/companion/lifecycle.ts';
import { REPO_PATH_MAX, REPO_SLUG_MAX } from '../../../src/main/companion/repo-rules.ts';
import type { DevTokenState } from '../../../src/main/storage/secrets.ts';
import { devSnippets, TOKEN_MASK } from '../../../src/shared/dev-config.ts';
import { TOKEN_VIAS } from '../../../src/shared/claude-code.ts';
import {
  CHANNEL,
  CHAT_CHIPS,
  CLAUDE_CODE_FILE_STATES,
  CLAUDE_CODE_MCP_PORTS,
  DEV_SNIPPETS,
  BUBBLE_CHIPS,
  DEV_CONFIRM_CODES,
  DEV_PICK_CODES,
  DEV_REPO_ISSUES,
  DEV_ROTATE_CODES,
  DEV_TOKEN_STATES,
  DEV_WATCH_ISSUES,
  GH_STATES,
  HANDOFF_TRANSFER_CODES,
  IPC,
  LIMITS_DEV,
  NOTIFY_LEVEL_VALUES,
  type DevView,
  type ResponseOf,
} from '../../../src/shared/ipc.ts';

const accepts = (schema: { safeParse(v: unknown): { success: boolean } }, value: unknown): boolean =>
  schema.safeParse(value).success;

/** A token-shaped value (43 base64url characters; entropy 0, as in the other dev tests). */
const TOKEN = 'a'.repeat(43);
const DRAFT = '0b6f3c1e-2a4d-4c8e-9f10-7d2b5a6c8e91';
const masked = devSnippets(43_117, TOKEN_MASK);
if (masked.kind !== 'ready') throw new Error('masked snippets');
const real = devSnippets(43_117, TOKEN);
if (real.kind !== 'ready') throw new Error('real snippets');

type DeepWritable<T> = T extends readonly (infer U)[]
  ? DeepWritable<U>[]
  : T extends object
    ? { -readonly [K in keyof T]: DeepWritable<T[K]> }
    : T;
type Codes<T> = T extends { readonly ok: false; readonly code: infer C } ? C : never;

const view = (over: Partial<DevView> = {}): DevView => ({
  hooks: true,
  mcp: true,
  ci: true,
  notices: false,
  server: { kind: 'listening', port: 43_117 },
  token: 'available',
  gh: 'ok',
  watching: true,
  repo: { path: 'C:\\src\\pixmates', slug: 'octo/pixmates', branch: 'feat/m4' },
  issue: null,
  lastEventAt: 1_765_000_000_000,
  snippets: { kind: 'ready', hooks: masked.hooks, mcpAdd: masked.mcpAdd },
  copyAgain: false,
  handoffs: [{ id: 1, title: 'Fix the date test', createdAt: 1_765_000_000_000, tainted: true }],
  claudeCode: { file: 'written', mcpPort: 'default', last: { at: 1_765_000_000_000, via: 'plugin' }, both: false },
  ...over,
});

describe('type parity with main (M4-16)', () => {
  it('the codes and states are main’s own', () => {
    expectTypeOf<(typeof HANDOFF_TRANSFER_CODES)[number]>().toEqualTypeOf<TransferCode>();
    expectTypeOf<Codes<ResponseOf<'chat:handoff-transfer'>>>().toEqualTypeOf<TransferCode>();
    expectTypeOf<(typeof GH_STATES)[number]>().toEqualTypeOf<GhState>();
    expectTypeOf<(typeof DEV_TOKEN_STATES)[number]>().toEqualTypeOf<DevTokenState>();
    expectTypeOf<(typeof DEV_REPO_ISSUES)[number]>().toEqualTypeOf<RepoIssue>();
    expectTypeOf<(typeof DEV_WATCH_ISSUES)[number]>().toEqualTypeOf<NonNullable<WatchIssue>>();
    expectTypeOf<(typeof DEV_PICK_CODES)[number]>().toEqualTypeOf<RepoPickCode | 'cancelled' | 'busy'>();
    expectTypeOf<(typeof DEV_CONFIRM_CODES)[number]>().toEqualTypeOf<Codes<RepoConfirm>>();
    expectTypeOf<(typeof DEV_ROTATE_CODES)[number]>().toEqualTypeOf<Codes<RotateResult>>();
    expectTypeOf<(typeof NOTIFY_LEVEL_VALUES)[number]>().toEqualTypeOf<NotifyLevel>();
    expectTypeOf<DeepWritable<DevView['server']>>().toEqualTypeOf<DeepWritable<CompanionStatus>>();
    expectTypeOf<(typeof CLAUDE_CODE_FILE_STATES)[number]>().toEqualTypeOf<ConnectionCheck>();
    expectTypeOf<DeepWritable<Pick<DevView['claudeCode'], 'last' | 'both'>>>().toEqualTypeOf<DeepWritable<ViaStatus>>();
  });

  it('the repo bounds are the settings rules’ (Node-free copy)', () => {
    expect(LIMITS_DEV.repoPathMax).toBe(REPO_PATH_MAX);
    expect(LIMITS_DEV.repoSlugMax).toBe(REPO_SLUG_MAX);
  });

  it('a real snippet for every hook event fits the masked snippet bound', () => {
    expect(real.hooks.length).toBeLessThan(LIMITS_DEV.snippetMax);
  });
});

describe('dev:get / dev:status view (main → settings)', () => {
  const schema = IPC[CHANNEL.devGet].response;

  it('accepts a full view, a view without a repo / branch / token, and every server state', () => {
    expect(accepts(schema, view())).toBe(true);
    expect(accepts(IPC[CHANNEL.devStatus].payload, view())).toBe(true);
    expect(accepts(schema, view({ repo: null, snippets: { kind: 'no-token' }, lastEventAt: null }))).toBe(true);
    expect(accepts(schema, view({ repo: { path: 'D:\\r', slug: 'a/b' } }))).toBe(true);
    for (const server of [{ kind: 'off' }, { kind: 'port-busy' }, { kind: 'no-secrets' }] as const) {
      expect(accepts(schema, view({ server })), server.kind).toBe(true);
    }
    expect(accepts(schema, view({ issue: 'unsupported-repo' }))).toBe(true);
  });

  it('refuses a snippet carrying a token: only TOKEN_MASK may follow `Bearer ` [security]', () => {
    expect(accepts(schema, view({ snippets: { kind: 'ready', hooks: real.hooks, mcpAdd: masked.mcpAdd } }))).toBe(
      false,
    );
    expect(accepts(schema, view({ snippets: { kind: 'ready', hooks: masked.hooks, mcpAdd: real.mcpAdd } }))).toBe(
      false,
    );
    // A masked line with a token appended, and a text without the mask at all.
    const both = `${masked.mcpAdd} --header "Authorization: Bearer ${TOKEN}"`;
    expect(accepts(schema, view({ snippets: { kind: 'ready', hooks: masked.hooks, mcpAdd: both } }))).toBe(false);
    expect(accepts(schema, view({ snippets: { kind: 'ready', hooks: masked.hooks, mcpAdd: 'claude' } }))).toBe(false);
  });

  it('refuses token characters right after the mask and any base64url run of 32+ characters (M4-24) [security]', () => {
    const ready = (mcpAdd: string): DevView => view({ snippets: { kind: 'ready', hooks: masked.hooks, mcpAdd } });
    // The token glued to the mask.
    const glued = masked.mcpAdd.replace(TOKEN_MASK, `${TOKEN_MASK}${TOKEN}`);
    expect(accepts(schema, ready(glued))).toBe(false);
    expect(accepts(schema, ready(masked.mcpAdd.replace(TOKEN_MASK, `${TOKEN_MASK}x`)))).toBe(false);
    expect(accepts(schema, ready(masked.mcpAdd.replace(TOKEN_MASK, `${TOKEN_MASK}-`)))).toBe(false);
    // A token-shaped run anywhere, not after `Bearer ` (a URL, an env line).
    expect(accepts(schema, ready(`${masked.mcpAdd} http://127.0.0.1:1/?t=${'Q'.repeat(32)}`))).toBe(false);
    expect(accepts(schema, ready(`${masked.mcpAdd} PIXMATES_TOKEN=${'a_b-'.repeat(8)}`))).toBe(false);
    // 31 base64url characters in a row is not a token-shaped run; the real snippets' longest is 21.
    expect(accepts(schema, ready(`${masked.mcpAdd} ${'w'.repeat(31)}`))).toBe(true);
    expect(accepts(schema, view())).toBe(true);
  });

  it('refuses extra fields, a sixth handoff, a bad port and a slug with a path in it', () => {
    expect(accepts(schema, { ...view(), token: TOKEN })).toBe(false);
    expect(accepts(schema, { ...view(), devToken: TOKEN })).toBe(false);
    const handoff = { id: 1, title: 't', createdAt: 0, tainted: false };
    expect(
      accepts(
        schema,
        view({ handoffs: Array.from({ length: HANDOFF_QUEUE_MAX + 1 }, (_, i) => ({ ...handoff, id: i + 1 })) }),
      ),
    ).toBe(false);
    expect(accepts(schema, view({ handoffs: [{ ...handoff, body: 'b' } as DevView['handoffs'][number]] }))).toBe(false);
    expect(accepts(schema, view({ server: { kind: 'listening', port: 0 } }))).toBe(false);
    expect(accepts(schema, view({ repo: { path: 'C:\\r', slug: 'a/b/c' } }))).toBe(false);
    expect(accepts(schema, view({ repo: { path: 'C:\\r', slug: '-a/b' } }))).toBe(false);
  });
});

// Plan M4b criterion 8: `DevView.claudeCode` (codes only, nothing of the connection file).
describe('dev view: claudeCode (M4b)', () => {
  const schema = IPC[CHANNEL.devGet].response;
  const cc = (over: Partial<DevView['claudeCode']>): DevView =>
    view({ claudeCode: { file: 'off', mcpPort: 'default', last: null, both: false, ...over } });

  it('accepts every file state, both ports, both vias, no last event and both', () => {
    for (const file of CLAUDE_CODE_FILE_STATES) expect(accepts(schema, cc({ file })), file).toBe(true);
    for (const mcpPort of CLAUDE_CODE_MCP_PORTS) expect(accepts(schema, cc({ mcpPort })), mcpPort).toBe(true);
    for (const via of TOKEN_VIAS) expect(accepts(schema, cc({ last: { at: 5, via }, both: true })), via).toBe(true);
    expect(accepts(IPC[CHANNEL.devStatus].payload, cc({ file: 'mismatch' }))).toBe(true);
  });

  it('refuses a missing block, unknown codes, extra fields and anything of the file [security]', () => {
    const without = Object.fromEntries(Object.entries(view()).filter(([key]) => key !== 'claudeCode'));
    expect(accepts(schema, without)).toBe(false);
    const bad = (claudeCode: unknown): boolean => accepts(schema, { ...view(), claudeCode });
    const base = { file: 'written', mcpPort: 'default', last: null, both: false };
    expect(bad({ ...base, file: 'stale' })).toBe(false);
    expect(bad({ ...base, mcpPort: 47_311 })).toBe(false);
    expect(bad({ ...base, last: { at: 1, via: 'other' } })).toBe(false);
    expect(bad({ ...base, last: { at: -1, via: 'plugin' } })).toBe(false);
    expect(bad({ ...base, last: { at: 1, via: 'plugin', token: TOKEN } })).toBe(false);
    expect(bad({ ...base, token: TOKEN })).toBe(false);
    expect(bad({ ...base, pid: 4242 })).toBe(false);
    expect(bad({ ...base, path: 'C:\\Users\\u\\AppData\\Roaming\\Pixmates\\claude-code.json' })).toBe(false);
    expect(bad({ ...base, both: 'yes' })).toBe(false);
  });

  it('dev:check-connection: empty request, the view back; the settings window only', () => {
    const def = IPC[CHANNEL.devCheckConnection];
    expect(def.kind).toBe('invoke');
    expect(def.windows).toEqual(['settings']);
    expect(accepts(def.request, {})).toBe(true);
    expect(accepts(def.request, { path: 'C:\\x' })).toBe(false);
    expect(accepts(def.request, { token: TOKEN })).toBe(false);
    expect(accepts(def.response, view({ claudeCode: { ...view().claudeCode, file: 'missing' } }))).toBe(true);
  });
});

describe('settings → main dev requests carry no path, slug or token', () => {
  it('dev:set: at least one known feature; no port, repo or token', () => {
    const schema = IPC[CHANNEL.devSet].request;
    expect(accepts(schema, { hooks: true })).toBe(true);
    expect(accepts(schema, { ci: false, notices: true })).toBe(true);
    expect(accepts(schema, {})).toBe(false);
    expect(accepts(schema, { port: 1234 })).toBe(false);
    expect(accepts(schema, { hooks: true, repo: { path: 'C:\\r', slug: 'a/b' } })).toBe(false);
    expect(accepts(schema, { hooks: 'yes' })).toBe(false);
  });

  it('dev:copy names a snippet only; the answer is ok or not-listening (no text comes back)', () => {
    expect(accepts(IPC[CHANNEL.devCopy].request, { snippet: 'hooks' })).toBe(true);
    expect(accepts(IPC[CHANNEL.devCopy].request, { snippet: 'mcp-add' })).toBe(true);
    expect(accepts(IPC[CHANNEL.devCopy].request, { snippet: 'token' })).toBe(false);
    // M4b: the two plugin commands (constants; main copies them as they are).
    expect(DEV_SNIPPETS).toEqual(['hooks', 'mcp-add', 'plugin-marketplace', 'plugin-install']);
    for (const snippet of DEV_SNIPPETS) expect(accepts(IPC[CHANNEL.devCopy].request, { snippet }), snippet).toBe(true);
    expect(accepts(IPC[CHANNEL.devCopy].request, { snippet: 'plugin-update' })).toBe(false);
    expect(accepts(IPC[CHANNEL.devCopy].request, { snippet: 'plugin-install', text: 'claude' })).toBe(false);
    expect(accepts(IPC[CHANNEL.devCopy].response, { ok: true })).toBe(true);
    expect(accepts(IPC[CHANNEL.devCopy].response, { ok: true, text: real.mcpAdd })).toBe(false);
  });

  it('dev:pick-repo and dev:confirm-repo take an empty request: the page cannot name the folder or the slug', () => {
    for (const channel of [CHANNEL.devPickRepo, CHANNEL.devConfirmRepo, CHANNEL.devClearRepo] as const) {
      expect(accepts(IPC[channel].request, {}), channel).toBe(true);
      expect(accepts(IPC[channel].request, { path: 'C:\\r' }), channel).toBe(false);
      expect(accepts(IPC[channel].request, { slug: 'a/b' }), channel).toBe(false);
    }
    expect(accepts(IPC[CHANNEL.devPickRepo].response, { ok: true, repo: { path: 'C:\\r', slug: 'a/b' } })).toBe(true);
    expect(accepts(IPC[CHANNEL.devPickRepo].response, { ok: false, code: 'cancelled' })).toBe(true);
    expect(accepts(IPC[CHANNEL.devConfirmRepo].response, { ok: false, code: 'no-pending' })).toBe(true);
  });

  it('handoff:withdraw takes a row id', () => {
    expect(accepts(IPC[CHANNEL.handoffWithdraw].request, { id: 3 })).toBe(true);
    expect(accepts(IPC[CHANNEL.handoffWithdraw].request, { id: 0 })).toBe(false);
    expect(accepts(IPC[CHANNEL.handoffWithdraw].request, { id: '3' })).toBe(false);
  });

  it('every dev channel is the settings window’s only', () => {
    for (const [name, def] of Object.entries(IPC)) {
      if (name.startsWith('dev:') || name.startsWith('handoff:')) expect(def.windows, name).toEqual(['settings']);
    }
  });
});

describe('chat dev channels (M4-16)', () => {
  it('chat:chip accepts explain-ci; the chip row does not show it', () => {
    expect(accepts(IPC[CHANNEL.chatChip].request, { requestId: 'r1', chip: 'explain-ci' })).toBe(true);
    expect(CHAT_CHIPS).toContain('explain-ci');
    expect(BUBBLE_CHIPS).not.toContain('explain-ci');
  });

  it('chat:stream traces the dev tools too', () => {
    for (const tool of ['get_dev_status', 'get_ci_failure', 'draft_handoff']) {
      expect(
        accepts(IPC[CHANNEL.chatStream].payload, {
          requestId: 'r1',
          kind: 'trace',
          traceId: 0,
          tool,
          source: 'builtin',
          state: 'ok',
          ms: 4,
          factId: null,
        }),
        tool,
      ).toBe(true);
    }
  });

  it('chat:notice: each kind, bounded; the agent’s quote and title capped', () => {
    const schema = IPC[CHANNEL.chatNotice].payload;
    const notices = [
      { kind: 'line', say: 'Помічники завершили.' },
      { kind: 'ci-red', say: null, workflow: 'CI', job: 'test', step: null },
      { kind: 'quote', text: 'Тести зелені.' },
      { kind: 'notify', level: 'warn', title: 'Build slow' },
      { kind: 'handoff-taken', say: null, title: 'Fix the date test' },
    ];
    for (const notice of notices) expect(accepts(schema, { id: 'n1', notice }), notice.kind).toBe(true);
    expect(accepts(schema, { id: 'n1', notice: { kind: 'quote', text: 'x'.repeat(MCP_SAY_MAX + 1) } })).toBe(false);
    expect(accepts(schema, { id: 'n1', notice: { kind: 'notify', level: 'fatal', title: 't' } })).toBe(false);
    expect(accepts(schema, { id: 'n1', notice: { kind: 'line', say: '' } })).toBe(false);
    expect(accepts(schema, { id: 'n1', notice: { kind: 'ci-red', workflow: 'CI', job: null, step: null } })).toBe(
      false,
    );
  });

  it('chat:notice welcome (MD-07): the character’s line only, required and bounded by SAY_MAX', () => {
    const schema = IPC[CHANNEL.chatNotice].payload;
    expect(accepts(schema, { id: 'n1', notice: { kind: 'welcome', say: 'Привіт! Я тут.' } })).toBe(true);
    expect(accepts(schema, { id: 'n1', notice: { kind: 'welcome', say: 'x'.repeat(SAY_MAX) } })).toBe(true);
    expect(accepts(schema, { id: 'n1', notice: { kind: 'welcome', say: 'x'.repeat(SAY_MAX + 1) } })).toBe(false);
    expect(accepts(schema, { id: 'n1', notice: { kind: 'welcome', say: '' } })).toBe(false);
    expect(accepts(schema, { id: 'n1', notice: { kind: 'welcome', say: null } })).toBe(false);
    expect(accepts(schema, { id: 'n1', notice: { kind: 'welcome' } })).toBe(false);
    expect(accepts(schema, { id: 'n1', notice: { kind: 'welcome', say: 'Привіт', hotkey: 'Ctrl+K' } })).toBe(false);
  });

  it('chat:handoff: drafts by draft id, queue rows by handoff id; the body bounded', () => {
    const schema = IPC[CHANNEL.chatHandoff].payload;
    expect(accepts(schema, { state: 'draft', draftId: DRAFT, title: 't', body: 'b', tainted: true })).toBe(true);
    expect(accepts(schema, { state: 'ready', draftId: DRAFT, handoffId: 4 })).toBe(true);
    expect(accepts(schema, { state: 'cancelled', draftId: DRAFT })).toBe(true);
    expect(accepts(schema, { state: 'expired', draftId: DRAFT })).toBe(true);
    expect(accepts(schema, { state: 'taken', handoffId: 4 })).toBe(true);
    expect(accepts(schema, { state: 'withdrawn', handoffId: 4 })).toBe(true);
    expect(
      accepts(schema, {
        state: 'draft',
        draftId: DRAFT,
        title: 't',
        body: 'b'.repeat(HANDOFF_BODY_MAX + 1),
        tainted: false,
      }),
    ).toBe(false);
    expect(accepts(schema, { state: 'taken', draftId: DRAFT })).toBe(false);
    expect(accepts(schema, { state: 'draft', draftId: 'x', title: 't', body: 'b', tainted: false })).toBe(false);
  });

  it('chat:handoff-transfer: a uuid draft id and raw-capped text; cancel: the draft id only', () => {
    const transfer = IPC[CHANNEL.chatHandoffTransfer];
    expect(accepts(transfer.request, { draftId: DRAFT, title: ' t ', body: 'b' })).toBe(true);
    expect(accepts(transfer.request, { draftId: DRAFT, title: 't', body: 'b', handoffId: 1 })).toBe(false);
    expect(accepts(transfer.response, { ok: false, code: 'queue-full' })).toBe(true);
    expect(accepts(transfer.response, { ok: false, code: 'busy' })).toBe(false);
    expect(accepts(IPC[CHANNEL.chatHandoffCancel].request, { draftId: DRAFT })).toBe(true);
    expect(accepts(IPC[CHANNEL.chatHandoffCancel].request, { draftId: DRAFT, title: 't' })).toBe(false);
  });
});
