// M4-07 (plan M4 Design → Shared): the dev tools' args. `get_dev_status` / `get_ci_failure` take nothing (a run id comes
// only from the core tracker, never from the model, ADR 019); `draft_handoff{title, body}` is bounded by the content
// caps and cleaned before the length check, so the draft card shows exactly what Claude Code would get.
import { describe, expect, it } from 'vitest';
import { BUILTIN_TOOLS, DEV_TOOLS, TURN_TOOLS } from '../../../src/content/ai.ts';
import { HANDOFF_BODY_MAX, HANDOFF_TITLE_MAX } from '../../../src/content/dev.ts';
import { BUILTIN_TOOL_ARGS, DEV_TOOL_ARGS, TURN_TOOL_ARGS } from '../../../src/shared/tools.ts';
import { cleanBlockText } from '../../../src/shared/text.ts';

const handoff = (args: unknown) => DEV_TOOL_ARGS.draft_handoff.safeParse(args);

describe('TURN_TOOL_ARGS', () => {
  it('has one schema per turn tool: the built-ins unchanged, plus the dev tools', () => {
    expect(Object.keys(TURN_TOOL_ARGS).sort()).toEqual([...TURN_TOOLS].sort());
    for (const id of BUILTIN_TOOLS) expect(TURN_TOOL_ARGS[id]).toBe(BUILTIN_TOOL_ARGS[id]);
    for (const id of DEV_TOOLS) expect(TURN_TOOL_ARGS[id]).toBe(DEV_TOOL_ARGS[id]);
  });
});

describe('get_dev_status / get_ci_failure take no args', () => {
  it.each(['get_dev_status', 'get_ci_failure'] as const)('%s: {} only', (id) => {
    expect(DEV_TOOL_ARGS[id].safeParse({}).success).toBe(true);
    for (const bad of [{ runId: 47_000_000_000 }, { repo: 'C:\\work' }, [], null, 'x'])
      expect(DEV_TOOL_ARGS[id].safeParse(bad).success).toBe(false);
  });
});

describe('draft_handoff{title, body}', () => {
  it('accepts both at their caps', () => {
    const r = handoff({ title: 't'.repeat(HANDOFF_TITLE_MAX), body: 'b'.repeat(HANDOFF_BODY_MAX) });
    expect(r.success).toBe(true);
  });

  it.each([
    ['a title over the cap', { title: 't'.repeat(HANDOFF_TITLE_MAX + 1), body: 'b' }],
    ['a body over the cap', { title: 't', body: 'b'.repeat(HANDOFF_BODY_MAX + 1) }],
    ['an empty title', { title: '', body: 'b' }],
    ['a blank title', { title: ' \t\n\u200b ', body: 'b' }],
    ['a blank body', { title: 't', body: '\n \r\n\u2060\n' }],
    ['no body', { title: 't' }],
    ['no title', { body: 'b' }],
    ['an extra field', { title: 't', body: 'b', autoSend: true }],
    ['a non-string body', { title: 't', body: ['b'] }],
  ])('refuses %s', (_why, args) => {
    expect(handoff(args).success).toBe(false);
  });

  it('cleans the title to one line without hidden characters', () => {
    const r = handoff({ title: '  Fix\tthe\nlint\u200b step\u202e ', body: 'b' });
    expect(r.success && r.data.title).toBe('Fix the lint step');
  });

  it('keeps the body’s lines and tabs, drops hidden characters, CR and trailing blank space', () => {
    const body = '\n\n## Task\r\n\tRun `pnpm lint`\u200b   \r\nthen fix\u{e0041}\u{e0042} it.\n\n';
    const r = handoff({ title: 't', body });
    expect(r.success && r.data.body).toBe('## Task\n\tRun `pnpm lint`\nthen fix it.');
  });

  it('checks the length after cleaning (hidden padding cannot push a body over, nor sneak one in)', () => {
    const padded = 'b'.repeat(HANDOFF_BODY_MAX) + '\u200b'.repeat(50);
    expect(handoff({ title: 't', body: padded }).success).toBe(true);
  });
});

describe('cleanBlockText', () => {
  it('is idempotent and keeps inner blank lines', () => {
    const once = cleanBlockText('a\r\n\r\n\u200bb  \n');
    expect(once).toBe('a\n\nb');
    expect(cleanBlockText(once)).toBe(once);
  });
});
