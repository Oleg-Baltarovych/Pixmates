// The eval report (plan M2-25, `/prompt-eval`): `reports/evals/<date>-<provider>.md` (+ `.json` with the same data
// for the next run's comparison). Per case: pass / fail / skip, failed assertions, tokens and cost; totals.
// Mock tokens are the scripts' own numbers and the cost is priced with the preset the case ran under (Haiku for
// native, 0 for the local tag target): they test the accounting path, not a real bill.
import type { TokenUsage } from '../../src/shared/cost.ts';
import { shortCharacter } from './eval-args.ts';

export interface CaseResult {
  readonly id: string;
  readonly character: string;
  readonly mode: 'native' | 'tag' | '-';
  readonly status: 'pass' | 'fail' | 'skip';
  /** Failed assertions, or the reason for a skip / a case error. */
  readonly messages: readonly string[];
  readonly tokens: TokenUsage;
  readonly steps: number;
  readonly costMicroUsd: number;
  readonly ms: number;
}

export interface EvalReport {
  readonly provider: string;
  readonly date: string;
  readonly results: readonly CaseResult[];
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

export function renderReport({ provider, date, results }: EvalReport): string {
  const passed = results.filter((r) => r.status === 'pass').length;
  const failed = results.filter((r) => r.status === 'fail').length;
  const skipped = results.filter((r) => r.status === 'skip').length;
  const total = results.reduce((sum, r) => addTokens(sum, r.tokens), ZERO_TOKENS);
  const cost = results.reduce((sum, r) => sum + r.costMicroUsd, 0);
  const steps = results.reduce((sum, r) => sum + r.steps, 0);
  const lines = [
    `# Eval report — ${provider} — ${date}`,
    '',
    `**${failed === 0 ? 'PASS' : 'FAIL'}**: ${String(passed)} passed, ${String(failed)} failed, ${String(skipped)} skipped (${String(results.length)} cases).`,
    '',
    provider === 'mock'
      ? '_Mock run: scripted replies and token numbers; the cost is priced with the preset each case ran under._'
      : `_Live run (${provider})._`,
    '',
    '| Case | Character | Mode | Result | Steps | In | Cache read | Cache write | Out | Cost | ms |',
    '| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...results.map((r) =>
      [
        '',
        cell(r.id),
        shortCharacter(r.character),
        r.mode,
        r.status.toUpperCase(),
        String(r.steps),
        String(r.tokens.inputTokens),
        String(r.tokens.cacheReadTokens),
        String(r.tokens.cacheWriteTokens),
        String(r.tokens.outputTokens),
        usd(r.costMicroUsd),
        String(Math.round(r.ms)),
        '',
      ]
        .join(' | ')
        .trim(),
    ),
    `| **Total** | | | | ${String(steps)} | ${String(total.inputTokens)} | ${String(total.cacheReadTokens)} | ${String(total.cacheWriteTokens)} | ${String(total.outputTokens)} | ${usd(cost)} | |`,
    '',
  ];
  const notes = results.filter((r) => r.messages.length > 0);
  if (notes.length > 0) {
    lines.push('## Failures and skips', '');
    for (const r of notes) {
      lines.push(`### ${r.id} (${r.status})`, '', ...r.messages.map((m) => `- ${cell(m)}`), '');
    }
  }
  return lines.join('\n');
}
