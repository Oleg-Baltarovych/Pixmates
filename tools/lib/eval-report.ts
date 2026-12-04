// The eval report (plan M2-25, `/prompt-eval`): `reports/evals/<date>-<provider>[-<filter>].md` (+ `.json` with the
// same data for the next run's comparison). Per case: pass / fail / skip, failed assertions, tokens, cost and cost per
// turn; per turn and step the token usage (M2-27 measures $/message and prompt caching from it); totals; the cache
// probe (step 0 of a case's 2nd new conversation: the cached stable prefix); per step the finish reason and reasoning
// tokens, per case and in total the steps cut at the output cap (`length`, M2-29 review). Mock tokens are the scripts' own numbers
// and the cost is priced with the preset the case ran under (Haiku for native, 0 for the local tag target): they test
// the accounting path, not a real bill. A mock run's JSON has no timings (it is deterministic).
import type { TokenUsage } from '../../src/shared/cost.ts';
import { shortCharacter } from './eval-args.ts';

/** One model step's tokens. */
export interface StepTokens {
  readonly step: number;
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
  /** Reasoning tokens inside `output` (adaptive thinking shares `STEP_OUTPUT_TOKENS_MAX`). */
  readonly reasoning: number;
  /** The model call's finish reason (`length` = cut at the output cap); null when it never finished. */
  readonly finish: string | null;
}

export interface TurnTokens {
  readonly turn: number;
  /** The turn opened a new conversation (the case's first turn, or «new chat»). */
  readonly newConversation: boolean;
  readonly steps: readonly StepTokens[];
}

export interface CaseResult {
  readonly id: string;
  readonly character: string;
  readonly mode: 'native' | 'tag' | '-';
  readonly status: 'pass' | 'fail' | 'skip';
  /** Failed assertions, or the reason for a skip / a case error. */
  readonly messages: readonly string[];
  readonly tokens: TokenUsage;
  readonly steps: number;
  /** Turns run. */
  readonly turns: number;
  readonly usage: readonly TurnTokens[];
  /** Steps that finished on `length` (the output cap; M2-29 review, answered by the M2-27 live run). */
  readonly lengthFinishes: number;
  /** Step 0's `cacheRead` of the case's 2nd new conversation, when it has one. */
  readonly cacheProbe?: number;
  readonly costMicroUsd: number;
  /** Wall time; absent on the mock (deterministic report). */
  readonly ms?: number;
}

export interface EvalReport {
  readonly provider: string;
  readonly date: string;
  readonly results: readonly CaseResult[];
  /** Why the run stopped before every case ran (the live spend cap). */
  readonly stopped?: string;
}

export const ZERO_TOKENS: TokenUsage = {
  inputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
};

export const addTokens = (a: TokenUsage, b: TokenUsage): TokenUsage => ({
  inputTokens: a.inputTokens + b.inputTokens,
  cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
  cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  reasoningTokens: a.reasoningTokens + b.reasoningTokens,
});

/** Micro-USD as dollars with 6 decimals. */
const usd = (micro: number): string => `$${(micro / 1_000_000).toFixed(6)}`;

/** Markdown table cell: no pipes or line breaks. */
const cell = (value: string): string => value.replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');

const perTurn = (micro: number, turns: number): string => (turns === 0 ? '-' : usd(micro / turns));

export function renderReport({ provider, date, results, stopped }: EvalReport): string {
  const passed = results.filter((r) => r.status === 'pass').length;
  const failed = results.filter((r) => r.status === 'fail').length;
  const skipped = results.filter((r) => r.status === 'skip').length;
  const total = results.reduce((sum, r) => addTokens(sum, r.tokens), ZERO_TOKENS);
  const cost = results.reduce((sum, r) => sum + r.costMicroUsd, 0);
  const steps = results.reduce((sum, r) => sum + r.steps, 0);
  const turns = results.reduce((sum, r) => sum + r.turns, 0);
  const cut = results.reduce((sum, r) => sum + r.lengthFinishes, 0);
  const cutCases = results.filter((r) => r.lengthFinishes > 0).length;
  const lines = [
    `# Eval report — ${provider} — ${date}`,
    '',
    `**${failed === 0 && stopped === undefined ? 'PASS' : 'FAIL'}**: ${String(passed)} passed, ${String(failed)} failed, ${String(skipped)} skipped (${String(results.length)} cases).`,
    '',
    ...(stopped === undefined ? [] : [`**Stopped early:** ${cell(stopped)}`, '']),
    provider === 'mock'
      ? '_Mock run: scripted replies and token numbers; the cost is priced with the preset each case ran under._'
      : `_Live run (${provider})._`,
    '',
    `**Output cap:** ${String(cut)} step(s) ended on \`length\` (${String(cutCases)} case${cutCases === 1 ? '' : 's'}).`,
    '',
    '| Case | Character | Mode | Result | Turns | Steps | In | Cache read | Cache write | Out | Reasoning | Cut | Cost | $/turn | ms |',
    '| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...results.map((r) =>
      [
        '',
        cell(r.id),
        shortCharacter(r.character),
        r.mode,
        r.status.toUpperCase(),
        String(r.turns),
        String(r.steps),
        String(r.tokens.inputTokens),
        String(r.tokens.cacheReadTokens),
        String(r.tokens.cacheWriteTokens),
        String(r.tokens.outputTokens),
        String(r.tokens.reasoningTokens),
        String(r.lengthFinishes),
        usd(r.costMicroUsd),
        perTurn(r.costMicroUsd, r.turns),
        r.ms === undefined ? '-' : String(Math.round(r.ms)),
        '',
      ]
        .join(' | ')
        .trim(),
    ),
    `| **Total** | | | | ${String(turns)} | ${String(steps)} | ${String(total.inputTokens)} | ${String(total.cacheReadTokens)} | ${String(total.cacheWriteTokens)} | ${String(total.outputTokens)} | ${String(total.reasoningTokens)} | ${String(cut)} | ${usd(cost)} | ${perTurn(cost, turns)} | |`,
    '',
  ];
  const probes = results.filter((r) => r.cacheProbe !== undefined);
  if (probes.length > 0) {
    lines.push(
      '## Prompt cache',
      '',
      'Step 0 `cacheRead` of the 2nd new conversation of a case (the cached stable prefix; 0 = nothing cached):',
      '',
      ...probes.map((r) => `- ${cell(r.id)}: ${String(r.cacheProbe)}`),
      '',
    );
  }
  const notes = results.filter((r) => r.messages.length > 0);
  if (notes.length > 0) {
    lines.push('## Failures and skips', '');
    for (const r of notes) {
      lines.push(`### ${r.id} (${r.status})`, '', ...r.messages.map((m) => `- ${cell(m)}`), '');
    }
  }
  return lines.join('\n');
}
