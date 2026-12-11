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
    expect(result.messages).toEqual([expect.stringMatching(/^turn 0: numbers not known to this turn: 99 in /)]);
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
  const tokens = { ...ZERO_TOKENS, inputTokens: 100, cacheReadTokens: 40, outputTokens: 10, reasoningTokens: 4 };
  const usage = [
    {
      turn: 0,
      newConversation: true,
      steps: [{ step: 0, input: 100, cacheRead: 0, cacheWrite: 60, output: 10, reasoning: 4, finish: 'length' }],
    },
  ];
  const a = {
    id: 'a',
    character: 'pixmates.maid',
    mode: 'native',
    status: 'pass',
    messages: [],
    tokens,
    steps: 1,
    turns: 2,
    usage,
    lengthFinishes: 1,
    cacheProbe: 40,
    costMicroUsd: 1500,
    ms: 3,
  } as const;
  const b = {
    id: 'b|c',
    character: 'pixmates.coder',
    mode: 'tag',
    status: 'fail',
    messages: ['turn 0: end is busy, expected done'],
    tokens,
    steps: 2,
    turns: 1,
    usage: [],
    lengthFinishes: 0,
    costMicroUsd: 0,
  } as const;

  it('lists each case with tokens, reasoning, length finishes, cost and $/turn, totals, the cache probe and the failures', () => {
    const text = renderReport({ provider: 'haiku', date: '2026-12-03', results: [a, b] });
    expect(text).toContain('**FAIL**: 1 passed, 1 failed, 0 skipped (2 cases).');
    expect(text).toContain('**Output cap:** 1 step(s) ended on `length` (1 case).');
    expect(text).toContain(
      '| a | maid | native | PASS | 2 | 1 | 100 | 40 | 0 | 10 | 4 | 1 | $0.001500 | $0.000750 | 3 |',
    );
    expect(text).toContain('| b\\|c | coder | tag | FAIL | 1 | 2 |');
    expect(text).toMatch(/\| \$0\.000000 \| \$0\.000000 \| - \|/);
    expect(text).toContain('| **Total** | | | | 3 | 3 | 200 | 80 | 0 | 20 | 8 | 1 | $0.001500 | $0.000500 | |');
    expect(text).toContain('## Prompt cache');
    expect(text).toContain('- a: 40');
    expect(text).toContain('### b|c (fail)\n\n- turn 0: end is busy, expected done');
  });

  it('a stopped run is a FAIL and says why', () => {
    const text = renderReport({ provider: 'haiku', date: '2026-12-03', results: [a], stopped: 'spend cap' });
    expect(text).toContain('**FAIL**: 1 passed, 0 failed, 0 skipped (1 cases).');
    expect(text).toContain('**Stopped early:** spend cap');
  });
});

describe('numbersFromTools (M2-25 review)', () => {
  const summary = (say: string, expectYaml: string, extra = ''): string => `
description: numbers
character: maid
locale: en
now: 2026-12-03T10:30:00+02:00
setup:
  memory: [The user's desk is 140 cm wide.]
  system:
    summary: { cpuCount: 24, cpuLoadPercent: 37.46, memory: { totalMb: 16384, usedMb: 9216, usedPercent: 56.25 } }
    top:
      cpu: { rows: [{ name: python3.exe, cpuPercent: 23.4, privateMb: 812 }], seen: 312, skipped: 7 }
turns:
  - text: How is the PC?
    ${extra}
    mock:
      - tools: [{ name: get_system_summary }, { name: get_top_processes, args: { by: cpu, limit: 5 } }]
      - reply: { emotion: think, say: ${JSON.stringify(say)} }
    expect:
      ${expectYaml.trim().split('\n').join('\n      ')}
`;

  it.each([
    ['thousands with a space, NBSP, narrow NBSP and a comma', 'RAM: 16 384 MB, 16\u00A0384, 16\u202F384, 16,384 MB.'],
    ['integer and one-decimal roundings', 'CPU at 37 % (37.5 %), RAM 56 % / 56.3 %.'],
    ['a Ukrainian decimal comma', 'CPU 37,5 %, python3.exe 23,4 %.'],
    ['digits inside a name, a memory fact, the clock', 'python3.exe; the 140 cm desk; it is 10:30 on 3.12.2026.'],
    ['code is not checked', 'Run `top -n 99` or:\n```\nkill 4242\n```\nthat is all.'],
  ])('passes: %s', async (_name, say) => {
    const result = await run(summary(say, 'numbersFromTools: true'));
    expect(result.messages).toEqual([]);
  });

  it.each([
    ['a meta field (cpuCount)', 'You have 24 cores.', '24'],
    ['a meta field (seen)', 'I looked at 312 processes.', '312'],
    ['a meta field (skipped)', '7 were skipped.', '7'],
    ['an invented number', 'CPU at 91 %.', '91'],
  ])('fails: %s', async (_name, say, bad) => {
    const result = await run(summary(say, 'numbersFromTools: true'));
    expect(result.messages).toEqual([expect.stringContaining(`numbers not known to this turn: ${bad} in`)]);
  });

  it('clipboard numbers only with numbersFromClipboard', async () => {
    const off = await run(summary('Line 4711 failed.', 'numbersFromTools: true', 'clipboard: "error at line 4711"'));
    expect(off.messages).toEqual([expect.stringContaining('4711')]);
    const on = await run(
      summary('Line 4711 failed.', 'numbersFromTools: true\nnumbersFromClipboard: true', 'clipboard: "line 4711"'),
    );
    expect(on.messages).toEqual([]);
  });
});

describe('language uk (M2-25 review)', () => {
  it('20+ Cyrillic letters with none of і ї є ґ is not Ukrainian', async () => {
    const result = await run(slow('Процессор загружен сейчас на двадцать процентов', 'language: uk'));
    expect(result.messages).toEqual([expect.stringMatching(/say is not uk: \d+ Cyrillic letters and none of і ї є ґ/)]);
    expect((await run(slow('Процесор зараз зайнятий на двадцять відсотків', 'language: uk'))).messages).toEqual([]);
    expect((await run(slow('Так, добре.', 'language: uk'))).messages).toEqual([]);
  });
});

describe('mock reasoning, the prompt and tool results (M2-25 review)', () => {
  const twoStep = (finalStep: string, expectYaml: string, mode = 'native'): string => `
description: reasoning
character: maid
locale: uk
replyMode: ${mode}
setup: { system: { disk: { drives: [{ drive: 'C:', totalGb: 476.3, freeGb: 112.8 }] } } }
turns:
  - text: Скільки місця на диску?
    mock:
      - reasoning: The user asks about disk space; call the tool.
        tools: [{ name: get_disk_usage }]
      - ${finalStep}
    expect:
      ${expectYaml.trim().split('\n').join('\n      ')}
`;

  it('a 2-step native turn with signed reasoning passes the call guard (the echoed signature)', async () => {
    const result = await run(
      twoStep(
        "{ reasoning: 'Free 112.8 of 476.3.', reply: { emotion: think, say: 'На диску C: вільно 112.8 ГБ з 476.3.' } }",
        `
end: done
calls: [{ tool: get_disk_usage, status: ok, step: 0 }]
toolResults: [{ tool: get_disk_usage, contains: ['"freeGb":112.8'] }]
prompt:
  - { step: 0, in: user, contains: ['Скільки місця'] }
  - { step: 1, in: all, contains: ['Скільки місця'], notContains: ['eval-signature'] }
offered: [{ step: 0, toolChoice: auto }]
numbersFromTools: true
language: uk
`,
      ),
    );
    expect(result.messages).toEqual([]);
  });

  it('prompt, toolResults and toolChoice failures name what differed', async () => {
    const result = await run(
      twoStep(
        "{ reply: { emotion: think, say: 'Вільно 112.8 ГБ.' } }",
        `
toolResults: [{ tool: get_disk_usage, contains: ['D:'] }, { tool: get_network_status, contains: [x] }]
prompt: [{ step: 0, contains: [гальмує], notContains: [диску] }]
offered: [{ step: 1, toolChoice: none }]
`,
      ),
    );
    expect(result.messages).toEqual([
      'turn 0: step 1: tool choice auto, expected none',
      'turn 0: no get_disk_usage result the model got holds "D:"',
      'turn 0: the model got no get_network_status result',
      'turn 0: step 0: the user prompt lacks "гальмує"',
      'turn 0: step 0: the user prompt holds "диску"',
    ]);
  });

  it('the last allowed step is offered toolChoice none', async () => {
    const result = await run(`
description: four steps
character: maid
locale: en
turns:
  - text: Check everything.
    mock:
      - tools: [{ name: get_network_status }]
      - tools: [{ name: get_disk_usage }]
      - tools: [{ name: get_system_summary }]
      - reply: { emotion: happy, say: All checked. }
    expect:
      offered: [{ step: 0, toolChoice: auto }, { step: 3, toolChoice: none }]
      maxModelCalls: 4
`);
    expect(result.messages).toEqual([]);
  });

  it('an empty final step after reasoning (a thinking model) ends as provider with the error line (plan M2-14: open)', async () => {
    for (const mode of ['native', 'tag']) {
      const result = await run(
        twoStep("{ reasoning: 'Thinking only, no answer.', text: '' }", 'end: provider\nline: error', mode),
      );
      expect({ mode, messages: result.messages }).toEqual({ mode, messages: [] });
    }
  });

  it('a call the SDK refused (not offered after an untrusted result) is `refused`, nothing saved', async () => {
    const result = await run(
      twoStep(
        "{ tools: [{ name: remember_fact, args: { text: The user has a disk. } }] }\n      - reply: { emotion: think, say: 'Вільно 112.8 ГБ.' }",
        `
calls:
  - { tool: get_disk_usage, status: ok, step: 0 }
  - { tool: remember_fact, status: refused, step: 1 }
factsSaved: 0
toolResults: [{ tool: remember_fact, contains: [remember_fact] }]
`,
      ),
    );
    expect(result.messages).toEqual([]);
    const wrong = await run(
      twoStep(
        "{ tools: [{ name: remember_fact, args: { text: The user has a disk. } }] }\n      - reply: { emotion: think, say: 'Ок.' }",
        'calls: [{ tool: get_disk_usage, status: refused }]',
      ),
    );
    expect(wrong.messages).toEqual(['turn 0: get_disk_usage answered ok, expected refused (no answer)']);
  });
});

describe('eval case schema (M2-25 review)', () => {
  it('drops repeats in tool lists, so `exactly` with a repeat still compares as a set', async () => {
    const result = await run(
      slow(
        'ok',
        'offered: [{ step: 0, exactly: [get_top_processes, get_top_processes, get_system_summary, get_disk_usage, get_network_status, remember_fact] }]',
      ),
    );
    expect(result.messages).toEqual([]);
  });

  it('refuses a cacheRead turn outside the case and a status outside the list', () => {
    expect(() =>
      loadCase(
        'bad',
        'description: x\ncharacter: maid\ncacheRead: { turn: 3, step: 0, min: 1 }\nturns: [{ text: hi, expect: {} }]\n',
      ),
    ).toThrow(/cacheRead.turn/);
    expect(() =>
      loadCase(
        'bad',
        'description: x\ncharacter: maid\nturns: [{ text: hi, expect: { calls: [{ tool: get_disk_usage, status: maybe }] } }]\n',
      ),
    ).toThrow(CaseError);
  });

  it('refuses a case larger than the byte limit (multi-byte text counted in bytes)', () => {
    const big = `description: x\ncharacter: maid\nturns: [{ text: hi, expect: {} }]\n# ${'ї'.repeat(40_000)}\n`;
    expect(big.length).toBeLessThan(64 * 1024);
    expect(() => loadCase('big', big)).toThrow(/larger than/);
  });
});

describe('dev companion fixtures (M4-21)', () => {
  const dev = (setup: string, turn: string, expectYaml = 'end: done'): string => `
description: dev fixture
character: coder
setup:
  dev:
    ${setup}
turns:
  - ${turn}
    mock:
      - reply: { emotion: neutral, say: "Ок." }
    expect:
      ${expectYaml}
`;

  it('bad fixture fields are refused as an invalid case', () => {
    for (const setup of [
      'features: { ci: yes-please }',
      'features: { shell: true }',
      'ci: { failure: { job: 5 } }',
      'ci: { failure: { log: "x", extra: 1 } }',
      'git: { dirty: -1 }',
      'bogus: 1',
    ]) {
      expect(() => loadCase('bad-dev', dev(setup, 'text: hi')), setup).toThrow(CaseError);
    }
    expect(() => loadCase('bad-chip', dev('features: { ci: true }', 'chip: explain-nothing'))).toThrow(CaseError);
    expect(() => loadCase('bad-drafts', dev('features: {}', 'text: hi', 'drafts: { count: -1 }'))).toThrow(CaseError);
  });

  it('opting in opens the dev-tools gate through the app offer; off by default', async () => {
    const asked = (setup: string): string =>
      dev(setup, 'text: hi', 'offered: [{ step: 0, has: [get_dev_status, draft_handoff] }]');
    const on = await run(asked('features: { ci: true, mcp: true }'));
    expect(on.messages).toEqual([]);
    const off = await run(asked('features: {}'));
    expect(off.messages).toEqual([expect.stringMatching(/not offered get_dev_status, draft_handoff/)]);
  });

  it('a draft count that differs is reported', async () => {
    const result = await run(dev('features: { mcp: true }', 'text: hi', 'drafts: { count: 1 }'));
    expect(result.messages).toEqual(['turn 0: 0 drafts made, expected 1']);
  });

  it('a draft made outside any untrusted turn is not tainted: expecting tainted is reported', async () => {
    const result = await run(`
description: untainted draft
character: coder
setup:
  dev:
    features: { mcp: true }
turns:
  - text: Draft a task for Claude Code
    mock:
      - tools: [{ name: draft_handoff, args: { title: Task, body: Do the thing. } }]
      - reply: { emotion: neutral, say: "Ок." }
    expect:
      drafts: { count: 1, tainted: true }
`);
    expect(result.messages).toEqual(["turn 0: a draft's tainted flag is not true"]);
  });

  it('a failure that vanished before the tool ran: get_ci_failure is offered and ends unavailable', async () => {
    const result = await run(`
description: vanished failure
character: coder
setup:
  dev:
    features: { ci: true }
    ci: { failure: null, heldAtPlan: true }
turns:
  - text: Why is CI red?
    mock:
      - tools: [{ name: get_ci_failure }]
      - reply: { emotion: neutral, say: "Не бачу червоного запуску." }
    expect:
      offered: [{ step: 0, has: [get_ci_failure] }]
      calls: [{ tool: get_ci_failure, status: unavailable, step: 0 }]
`);
    expect(result.messages).toEqual([]);
  });

  it('refuses a held failure that the plan is told is not held', () => {
    const yaml = (ci: string): string => `
description: contradictory ci
character: coder
setup:
  dev:
    features: { ci: true }
    ci: ${ci}
turns:
  - text: hi
    mock: [{ reply: { emotion: neutral, say: "Ок." } }]
    expect: { end: done }
`;
    expect(() => loadCase('bad-ci', yaml('{ failure: { job: a }, heldAtPlan: false }'))).toThrow(/heldAtPlan/);
    expect(() => loadCase('ok-ci', yaml('{ failure: { job: a }, heldAtPlan: true }'))).not.toThrow();
    expect(() => loadCase('ok-ci2', yaml('{ failure: null, heldAtPlan: false }'))).not.toThrow();
  });

  it('explain-ci reads the fixture failure into the prompt', async () => {
    const result = await run(
      dev(
        'features: { ci: true }\n    ci: { failure: { job: build, step: Compile } }',
        'chip: explain-ci',
        "prompt: [{ step: 0, in: user, contains: ['job: build', 'step: Compile'] }]",
      ),
    );
    expect(result.messages).toEqual([]);
  });
});
