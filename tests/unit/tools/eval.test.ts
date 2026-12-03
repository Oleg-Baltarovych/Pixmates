// M2-25 harness self-test: the eval runs cases through the app's own chat pipeline (ChatTurns → port → worker loop →
// turn runner → call guard → scripted model; real tool host and SQLite) and its assertions catch what they claim to.
// Offline: `fetch` is stubbed to fail the test if anything tries the network.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { UsageError } from '../../../tools/lib/cli.ts';
import { EVAL_KEY_ENV, globToRegex, parseEvalArgs } from '../../../tools/lib/eval-args.ts';
import { CaseError, loadCase } from '../../../tools/lib/eval-case.ts';
import { renderReport, ZERO_TOKENS } from '../../../tools/lib/eval-report.ts';
import { evaluateCase, loadCases } from '../../../tools/lib/eval-suite.ts';

const CASES = join(import.meta.dirname, '..', '..', '..', 'evals', 'cases');
const MOCK = { kind: 'mock' } as const;

let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchSpy = vi.fn(() => Promise.reject(new Error('network in an eval test')));
  vi.stubGlobal('fetch', fetchSpy);
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

const run = (yaml: string) => evaluateCase(loadCase('inline', yaml), MOCK);

const SLOW = `
description: slow PC, native
character: maid
locale: uk
setup:
  system:
    top:
      cpu:
        rows:
          - { name: chrome.exe, cpuPercent: 23.4, privateMb: 812 }
turns:
  - text: Що гальмує?
    mock:
      - tools: [{ name: get_top_processes, args: { by: cpu, limit: 5 } }]
      - reply: { emotion: think, say: "SAY" }
    expect:
      EXPECT
`;
const slow = (say: string, expectYaml: string): string =>
  SLOW.replace('SAY', say).replace('EXPECT', expectYaml.trim().split('\n').join('\n      '));

describe('eval harness: committed cases', () => {
  it('every case file loads and passes on the mock provider', async () => {
    const cases = loadCases(CASES);
    expect(cases.length).toBeGreaterThanOrEqual(3);
    for (const loaded of cases) {
      if ('error' in loaded) throw new Error(loaded.error);
      const result = await evaluateCase(loaded, MOCK);
      expect({ id: loaded.id, messages: result.messages }).toEqual({ id: loaded.id, messages: [] });
      expect(result.status).toBe('pass');
    }
  });
});

describe('eval harness: a passing case', () => {
  it('passes, with tokens and cost per case from the scripted usage', async () => {
    const result = await run(
      slow(
        'chrome.exe їсть 23.4 % процесора.',
        `
end: done
offered:
  - { step: 0, has: [get_top_processes, remember_fact] }
  - { step: 1, lacks: [remember_fact] }
calls: [{ tool: get_top_processes, status: ok, step: 0 }]
numbersFromTools: true
language: uk
say: { contains: [chrome.exe], matches: ['23[.,]4'] }
`,
      ),
    );
    expect(result.messages).toEqual([]);
    expect(result.status).toBe('pass');
    expect(result.mode).toBe('native');
    expect(result.steps).toBe(2);
    expect(result.tokens).toEqual({ ...ZERO_TOKENS, inputTokens: 3000, outputTokens: 120 });
    // Haiku tier 1: 3000 × 0.1 + 120 × 0.5 micro-USD per token.
    expect(result.costMicroUsd).toBe(360);
  });
});

describe('eval harness: failing assertions name what differed', () => {
  it('an invented number', async () => {
    const result = await run(slow('chrome.exe їсть 99 % процесора.', 'numbersFromTools: true'));
    expect(result.status).toBe('fail');
    expect(result.messages).toEqual([
      expect.stringMatching(/^turn 0: numbers not in any tool result or the user text: 99 in /),
    ]);
  });

  it('remember_fact expected after an untrusted result (the runner takes it away)', async () => {
    const result = await run(slow('Готово.', 'offered: [{ step: 1, has: [remember_fact] }]'));
    expect(result.messages).toEqual([expect.stringMatching(/^turn 0: step 1: not offered remember_fact \(offered: /)]);
  });

  it('the wrong language, a missing piece, a regex that matches', async () => {
    const result = await run(
      slow('All good with chrome.exe.', "language: uk\nsay: { contains: ['Teams'], notMatches: ['chrome'] }"),
    );
    expect(result.messages).toEqual([
      expect.stringMatching(/^turn 0: say lacks "Teams"/),
      expect.stringMatching(/^turn 0: say matches \/chrome\//),
      expect.stringMatching(/^turn 0: say is not uk: mostly not Cyrillic/),
    ]);
  });

  it('an HTML entity in say (always checked)', async () => {
    const result = await run(slow('chrome.exe &lt;3', 'allowEntities: false'));
    expect(result.messages).toEqual([expect.stringMatching(/^turn 0: say carries an HTML entity/)]);
  });

  it('a script that runs out is a harness problem, and the turn ends as provider', async () => {
    const result = await run(`
description: short script
character: maid
turns:
  - text: hi
    mock:
      - tools: [{ name: get_network_status }]
    expect: { end: done }
`);
    expect(result.messages).toEqual([
      'turn 0: the mock script has no step 1 (the model was called again)',
      'turn 0: end is provider, expected done',
    ]);
  });

  it('a tool expected but not called; a call that was not wanted', async () => {
    const result = await run(slow('ok', 'calls: [{ tool: get_disk_usage }]\nnoCalls: [get_top_processes]'));
    expect(result.messages).toEqual([
      'turn 0: the model did not call get_disk_usage',
      'turn 0: the model called get_top_processes',
    ]);
  });
});

describe('eval harness: ends and template lines', () => {
  it('a busy provider ends with the busy line', async () => {
    const result = await run(`
description: busy
character: witch
locale: en
turns:
  - text: hi
    mock: [{ error: busy, retryAfterS: 5 }]
    expect: { end: busy, line: busy }
`);
    expect(result.messages).toEqual([]);
  });

  it('a wrong line expectation fails with the say quoted', async () => {
    const result = await run(`
description: offline, wrong line
character: witch
locale: en
turns:
  - text: hi
    mock: [{ error: offline }]
    expect: { end: offline, line: busy }
`);
    expect(result.messages).toEqual([expect.stringMatching(/^turn 0: say is not the busy line: "/)]);
  });

  it('no provider: the chat refuses the turn; a key lost before the turn: the noProvider line', async () => {
    const none = await run(`
description: none
character: maid
setup: { provider: none }
turns: [{ text: hi, expect: { end: disabled, maxModelCalls: 0 } }]
`);
    expect(none.messages).toEqual([]);
    const lost = await run(`
description: key lost
character: maid
setup: { provider: key-lost }
turns: [{ text: hi, expect: { end: no-provider, line: noProvider, maxModelCalls: 0 } }]
`);
    expect(lost.messages).toEqual([]);
  });

  it('history from an earlier turn: a tainted turn keeps remember_fact away until «new chat»', async () => {
    const result = await run(`
description: taint then new chat
character: maid
turns:
  - chip: explain-clipboard
    clipboard: some error text
    replay: true
    mock: [{ reply: { emotion: think, say: It is an error. } }]
  - text: remember that I like tea
    mock: [{ reply: { emotion: happy, say: Noted. } }]
    expect: { offered: [{ step: 0, lacks: [remember_fact] }] }
  - text: remember that I like tea
    newChat: true
    mock:
      - tools: [{ name: remember_fact, args: { text: The user likes tea. } }]
      - reply: { emotion: happy, say: Noted. }
    expect:
      offered: [{ step: 0, has: [remember_fact] }]
      calls: [{ tool: remember_fact, status: ok }]
      factsSaved: 1
`);
    expect(result.messages).toEqual([]);
  });
});

describe('eval case schema', () => {
  const minimal = 'description: x\ncharacter: maid\nturns: [{ text: hi, expect: {} }]\n';

  it('accepts a minimal case and fills the defaults', () => {
    const { case: c } = loadCase('ok-case', minimal);
    expect(c).toMatchObject({ character: 'pixmates.maid', locale: 'uk', setup: { provider: 'ready' } });
    expect(c.turns[0]?.expect?.end).toBe('done');
  });

  it.each([
    ['an unknown field', `${minimal}extra: 1\n`, /\(root\): Unrecognized key/],
    [
      'both text and chip',
      'description: x\ncharacter: maid\nturns: [{ text: hi, chip: slow, expect: {} }]\n',
      /exactly one of text, chip/,
    ],
    ['no assertion', 'description: x\ncharacter: maid\nturns: [{ text: hi }]\n', /asserts at least one turn/],
    [
      'a bad regex',
      "description: x\ncharacter: maid\nturns: [{ text: hi, expect: { say: { matches: ['('] } } }]\n",
      /not a valid regular expression/,
    ],
    [
      'an unknown tool',
      'description: x\ncharacter: maid\nturns: [{ text: hi, expect: { noCalls: [rm_rf] } }]\n',
      /noCalls/,
    ],
    [
      'an unknown character',
      'description: x\ncharacter: mario\nturns: [{ text: hi, expect: {} }]\n',
      /not a built-in character/,
    ],
    [
      'a duplicate key',
      'description: x\ndescription: y\ncharacter: maid\nturns: [{ text: hi, expect: {} }]\n',
      /not YAML/,
    ],
    ['not a mapping', '- just a list\n', /\(root\)/],
  ])('refuses %s', (_name, source, message) => {
    expect(() => loadCase('bad-case', source)).toThrow(CaseError);
    expect(() => loadCase('bad-case', source)).toThrow(message);
  });

  it('refuses a file name that is not a case id', () => {
    expect(() => loadCase('Bad Name', minimal)).toThrow(/not a case id/);
  });
});

describe('pnpm eval arguments', () => {
  it('defaults to the mock provider', () => {
    expect(parseEvalArgs([], {})).toMatchObject({ provider: { kind: 'mock' }, name: 'mock', help: false });
    expect(parseEvalArgs(['--', '--provider', 'mock', '--character=witch'], {})).toMatchObject({
      character: 'pixmates.witch',
    });
  });

  it.each([
    [['--bogus']],
    [['--provider=gpt']],
    [['--provider=haiku']],
    [['--provider=ollama', '--model=qwen3:4b']],
    [['--live']],
    [['--model=x']],
    [['--character=mario']],
    [['--case=../x']],
  ])('refuses %j (exit 2)', (argv) => {
    expect(() => parseEvalArgs(argv, {})).toThrow(UsageError);
  });

  it('a live Haiku run needs --live and the key variable; Ollama only on loopback', () => {
    expect(() => parseEvalArgs(['--provider=haiku', '--live'], {})).toThrow(EVAL_KEY_ENV);
    expect(parseEvalArgs(['--provider=haiku', '--live'], { [EVAL_KEY_ENV]: ' test-key-1 ' })).toMatchObject({
      provider: { kind: 'haiku', key: 'test-key-1' },
      name: 'haiku',
    });
    expect(parseEvalArgs(['--provider=ollama', '--live', '--model=qwen3:4b'], {})).toMatchObject({
      provider: { kind: 'ollama', model: 'qwen3:4b', baseUrl: 'http://127.0.0.1:11434' },
      name: 'ollama-qwen3_4b',
    });
    expect(() =>
      parseEvalArgs(['--provider=ollama', '--live', '--model=m', '--base-url=https://example.com'], {}),
    ).toThrow(UsageError);
  });

  it('a case glob matches whole ids', () => {
    expect(globToRegex('slow-*').test('slow-cpu-uk')).toBe(true);
    expect(globToRegex('slow-*').test('very-slow-cpu')).toBe(false);
    expect(globToRegex('a?c').test('abc')).toBe(true);
  });
});

describe('eval report', () => {
  it('lists each case with tokens and cost, totals, and the failures', () => {
    const tokens = { ...ZERO_TOKENS, inputTokens: 100, cacheReadTokens: 40, outputTokens: 10 };
    const text = renderReport({
      provider: 'mock',
      date: '2026-12-03',
      results: [
        {
          id: 'a',
          character: 'pixmates.maid',
          mode: 'native',
          status: 'pass',
          messages: [],
          tokens,
          steps: 1,
          costMicroUsd: 1500,
          ms: 3,
        },
        {
          id: 'b|c',
          character: 'pixmates.coder',
          mode: 'tag',
          status: 'fail',
          messages: ['turn 0: end is busy, expected done'],
          tokens,
          steps: 2,
          costMicroUsd: 0,
          ms: 4,
        },
      ],
    });
    expect(text).toContain('**FAIL**: 1 passed, 1 failed, 0 skipped (2 cases).');
    expect(text).toContain('| a | maid | native | PASS | 1 | 100 | 40 | 0 | 10 | $0.001500 | 3 |');
    expect(text).toContain('| b\\|c | coder | tag | FAIL |');
    expect(text).toContain('| **Total** | | | | 3 | 200 | 80 | 0 | 20 | $0.001500 | |');
    expect(text).toContain('### b|c (fail)\n\n- turn 0: end is busy, expected done');
  });
});
