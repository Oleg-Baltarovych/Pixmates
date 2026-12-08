// M2-25 review: the `pnpm eval` run itself (`runEval`: filters, exit codes, report names, the live spend cap), the
// new flags, live skips, the live-only cache check and cleanup when a turn throws. Offline: `fetch` fails the test.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatTurns } from '../../../src/main/chat/turns.ts';
import { runCli, UsageError } from '../../../tools/lib/cli.ts';
import { EVAL_KEY_ENV, EVAL_MAX_COST_USD, EVAL_USAGE, parseEvalArgs } from '../../../tools/lib/eval-args.ts';
import { loadCase } from '../../../tools/lib/eval-case.ts';
import { checkCase } from '../../../tools/lib/eval-check.ts';
import { modeFor, type CaseRun } from '../../../tools/lib/eval-run.ts';
import { evaluateCase, runEval } from '../../../tools/lib/eval-suite.ts';
import { ZERO_TOKENS } from '../../../tools/lib/eval-report.ts';

let fetchSpy: ReturnType<typeof vi.fn>;
let root: string;
beforeEach(() => {
  fetchSpy = vi.fn(() => Promise.reject(new Error('network in an eval test')));
  vi.stubGlobal('fetch', fetchSpy);
  root = mkdtempSync(join(tmpdir(), 'pixmates-eval-cli-'));
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

const PASSING = `
description: passes
character: maid
locale: en
turns:
  - text: hi
    replay: true
    mock: [{ reply: { emotion: happy, say: Hello. } }]
    expect: { end: done }
`;
const FAILING = PASSING.replace('end: done', 'end: busy');

function suite(files: Record<string, string>) {
  // A fresh cases and reports dir per call.
  const dir = mkdtempSync(join(root, 'suite-'));
  const casesDir = join(dir, 'cases');
  const reportsDir = join(dir, 'reports');
  mkdirSync(casesDir);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(casesDir, `${name}.yaml`), text);
  const lines: string[] = [];
  const run = (argv: string[], env: Record<string, string> = {}) =>
    runEval(argv, env, { casesDir, reportsDir, date: '2026-12-03', log: (l) => lines.push(l) });
  return { run, lines, reportsDir };
}

describe('runEval: exit codes and report names', () => {
  it('0 when every case passes; the summary counts passes and skips; mock JSON has no timings', async () => {
    const s = suite({ 'a-ok': PASSING, 'b-ok': PASSING });
    const out = await s.run([]);
    expect(out.exitCode).toBe(0);
    expect(s.lines.at(-1)).toMatch(/^\n2\/2 passed, 0 skipped, 0 failed → .*2026-12-03-mock\.md$/);
    expect(readdirSync(s.reportsDir).sort()).toEqual(['2026-12-03-mock.json', '2026-12-03-mock.md']);
    const json = JSON.parse(readFileSync(join(s.reportsDir, '2026-12-03-mock.json'), 'utf8')) as {
      results: Record<string, unknown>[];
    };
    expect(json.results[0]).not.toHaveProperty('ms');
    expect(json.results[0]).toMatchObject({ turns: 1, steps: 1, usage: [{ turn: 0, newConversation: true }] });
  });

  it('1 on a failed case, an invalid case file, and when no case matched', async () => {
    expect((await suite({ a: PASSING, b: FAILING }).run([])).exitCode).toBe(1);
    const invalid = suite({ a: PASSING, bad: 'description: x\n' });
    expect((await invalid.run([])).exitCode).toBe(1);
    expect(invalid.lines).toContain('FAIL bad (invalid case)');
    const none = suite({ a: PASSING });
    const out = await none.run(['--case=zzz-*']);
    expect(out).toEqual({ results: [], exitCode: 1 });
    expect(none.lines).toEqual(['no case matched']);
  });

  it('a filtered run writes its own report name (not the full run’s)', async () => {
    const s = suite({ 'slow-a': PASSING, 'disk-b': PASSING });
    await s.run(['--case=slow-*', '--character=maid']);
    await s.run(['--case=d?sk-b']);
    expect(readdirSync(s.reportsDir).sort()).toEqual([
      '2026-12-03-mock-case-dqsk-b.json',
      '2026-12-03-mock-case-dqsk-b.md',
      '2026-12-03-mock-case-slow-x-maid.json',
      '2026-12-03-mock-case-slow-x-maid.md',
    ]);
  });

  it('2 on a usage error (through runCli), with the usage printed', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const s = suite({ a: PASSING });
    const before = process.exitCode;
    await runCli(EVAL_USAGE, async () => {
      await s.run(['--bogus']);
    });
    expect(process.exitCode).toBe(2);
    process.exitCode = before;
    expect(error).toHaveBeenCalledWith(expect.stringContaining('Usage: pnpm eval'));
  });

  it('a live run stops after the case that takes the total past --max-cost (exit 1, report says so)', async () => {
    // Replay turns play their script on live runs too: priced with the Haiku preset, no request is sent.
    const s = suite({ a: PASSING, b: PASSING, c: PASSING });
    const out = await s.run(['--provider=haiku', '--live', '--max-cost=0.0001'], { [EVAL_KEY_ENV]: 'test-key-1' });
    expect(out.results.map((r) => r.id)).toEqual(['a']);
    expect(out.exitCode).toBe(1);
    expect(s.lines).toContainEqual(expect.stringMatching(/^STOP spend cap: \$0\.000\d+ after a > \$0\.000100/));
    const md = readFileSync(join(s.reportsDir, '2026-12-03-haiku.md'), 'utf8');
    expect(md).toContain('**Stopped early:** spend cap');
    const json = JSON.parse(readFileSync(join(s.reportsDir, '2026-12-03-haiku.json'), 'utf8')) as {
      results: Record<string, unknown>[];
    };
    expect(json.results[0]).toHaveProperty('ms');
  });
});

describe('pnpm eval flags (M2-25 review)', () => {
  it('--structured (ollama), --no-cache (haiku), --max-cost (live) and their report names', () => {
    expect(parseEvalArgs(['--provider=ollama', '--live', '--model=qwen3:4b', '--structured=native'], {})).toMatchObject(
      {
        provider: { kind: 'ollama', model: 'qwen3:4b', structured: 'native' },
        name: 'ollama-qwen3_4b-native',
      },
    );
    expect(parseEvalArgs(['--provider=haiku', '--live', '--no-cache'], { [EVAL_KEY_ENV]: 'test-key-1' })).toMatchObject(
      { provider: { kind: 'haiku', cache: false }, name: 'haiku-nocache' },
    );
    expect(parseEvalArgs([], {}).maxCostMicroUsd).toBe(EVAL_MAX_COST_USD * 1_000_000);
    expect(
      parseEvalArgs(['--provider=haiku', '--live', '--max-cost=0.02'], { [EVAL_KEY_ENV]: 'test-key-1' })
        .maxCostMicroUsd,
    ).toBe(20_000);
  });

  it.each([
    [['--structured=native']],
    [['--provider=haiku', '--live', '--structured=tag']],
    [['--provider=ollama', '--live', '--model=m', '--structured=json']],
    [['--no-cache']],
    [['--provider=ollama', '--live', '--model=m', '--no-cache']],
    [['--max-cost=0.01']],
    [['--provider=ollama', '--live', '--model=m', '--max-cost=0']],
    [['--provider=ollama', '--live', '--model=m', '--max-cost=1e3']],
    [['--provider=ollama', '--live', '--model=m', '--max-cost=99']],
  ])('refuses %j (exit 2)', (argv) => {
    expect(() => parseEvalArgs(argv, { [EVAL_KEY_ENV]: 'test-key-1' })).toThrow(UsageError);
  });

  it('the forced Ollama format decides the mode a case runs in (the same override as buildModel)', () => {
    const { case: c } = loadCase(
      'm',
      'description: x\ncharacter: maid\nreplyMode: native\nturns: [{ text: hi, expect: {} }]\n',
    );
    const ollama = { kind: 'ollama', model: 'qwen3:4b', baseUrl: 'http://127.0.0.1:11434' } as const;
    expect(modeFor(c, ollama)).toBeUndefined();
    expect(modeFor(c, { ...ollama, structured: 'native' })).toBe('native');
    expect(modeFor(c, { ...ollama, structured: 'tag' })).toBeUndefined();
  });
});

describe('finish reasons and reasoning tokens per step (M2-29 review: how often the output cap is hit)', () => {
  const CUT = `
description: cut
character: maid
locale: en
turns:
  - text: hi
    mock:
      - tools: [{ name: get_system_summary }]
        usage: { input: 900, output: 120, reasoning: 80 }
      - reply: { emotion: happy, say: Hello }
        finish: length
        usage: { input: 1000, output: 1500, reasoning: 1100 }
    expect: { end: done }
`;

  it('the JSON has each step’s finish and reasoning tokens; the case and the totals count length finishes', async () => {
    const s = suite({ cut: CUT, ok: PASSING });
    await s.run([]);
    const json = JSON.parse(readFileSync(join(s.reportsDir, '2026-12-03-mock.json'), 'utf8')) as {
      results: { id: string; lengthFinishes: number; usage: { steps: { finish: string; reasoning: number }[] }[] }[];
    };
    const cut = json.results.find((r) => r.id === 'cut');
    expect(cut?.usage[0]?.steps.map(({ finish, reasoning }) => ({ finish, reasoning }))).toEqual([
      { finish: 'tool-calls', reasoning: 80 },
      { finish: 'length', reasoning: 1100 },
    ]);
    expect(cut?.lengthFinishes).toBe(1);
    expect(json.results.find((r) => r.id === 'ok')?.lengthFinishes).toBe(0);
    const md = readFileSync(join(s.reportsDir, '2026-12-03-mock.md'), 'utf8');
    expect(md).toContain('| Reasoning | Cut |');
    expect(md).toMatch(/^\| cut \| maid \| native \| PASS \| 1 \| 2 \| .* \| 1180 \| 1 \| /m);
    expect(md).toContain('**Output cap:** 1 step(s) ended on `length` (1 case).');
  });
});

describe('live skips (M2-25 review)', () => {
  const haiku = { kind: 'haiku', key: 'test-key-1' } as const;
  const one = (mock: string, extra = '') =>
    loadCase('s', `description: x\ncharacter: maid\n${extra}turns:\n  - text: hi\n    mock: ${mock}\n    expect: {}\n`);

  it.each([
    ['mockOnly', one('[{ reply: { emotion: happy, say: Hi. } }]', 'mockOnly: true\n'), 'mockOnly'],
    ['a scripted error', one('[{ error: busy }]'), 'mock only: turn 0 has a scripted busy error'],
    ['scripted raw text', one("[{ text: '' }]"), 'mock only: turn 0 has scripted raw text'],
    [
      'a cut reply',
      one('[{ reply: { emotion: happy, say: Hi }, finish: length }]'),
      'mock only: turn 0 has a scripted length finish',
    ],
  ])('%s is a skip with its reason on a live provider, and runs on the mock', async (_name, loaded, reason) => {
    const live = await evaluateCase(loaded, haiku);
    expect(live).toMatchObject({ status: 'skip', messages: [reason], turns: 0, costMicroUsd: 0 });
    expect((await evaluateCase(loaded, { kind: 'mock' })).status).not.toBe('skip');
  });

  it('a replay turn with a scripted error does not skip the case', async () => {
    const loaded = loadCase(
      'r',
      'description: x\ncharacter: maid\nturns:\n  - text: hi\n    replay: true\n    mock: [{ error: busy }]\n    expect: { end: busy }\n',
    );
    expect((await evaluateCase(loaded, haiku)).status).toBe('pass');
  });
});

describe('cacheRead (live only, M2-27)', () => {
  const { case: c } = loadCase(
    'c',
    'description: x\ncharacter: maid\ncacheRead: { turn: 1, step: 0, min: 1000 }\nturns:\n  - text: a\n  - text: b\n    newChat: true\n    expect: {}\n',
  );
  const turn = (index: number, cacheReadTokens: number) => ({
    index,
    newConversation: true,
    refused: undefined,
    end: { kind: 'none' } as const,
    modelCalls: [],
    tools: [],
    usage: [{ step: 0, usage: { ...ZERO_TOKENS, inputTokens: 5000, cacheReadTokens } }],
    costMicroUsd: 0,
    userText: '',
    drafts: [],
    clipboard: '',
    facts: [],
    factsSaved: 0,
    problems: [],
  });
  const runOf = (live: boolean, read: number): CaseRun => ({
    mode: 'native',
    live,
    preset: 'haiku',
    turns: [turn(0, 0), turn(1, read)],
    line: () => '',
  });

  it('checked on a live run, ignored on the mock', () => {
    const failing = checkCase(c, runOf(true, 10)).filter((m) => m.includes('cacheRead'));
    expect(failing).toEqual(['turn 1: step 0 cacheRead 10, min 1000']);
    expect(checkCase(c, runOf(true, 4000)).filter((m) => m.includes('cacheRead'))).toEqual([]);
    expect(checkCase(c, runOf(false, 10)).filter((m) => m.includes('cacheRead'))).toEqual([]);
  });
});

describe('cleanup when a turn throws (M2-25 review)', () => {
  it('the turn wait timer is cleared and the chat disposed; the case fails as a harness error', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(ChatTurns.prototype, 'start').mockImplementation(() => {
      throw new Error('boom');
    });
    const dispose = vi.spyOn(ChatTurns.prototype, 'dispose');
    const result = await evaluateCase(loadCase('t', PASSING), { kind: 'mock' });
    expect(result).toMatchObject({ status: 'fail', messages: ['harness error: boom'] });
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
