// M4-07 security review: the text cleaners run on wire input (worker port tool args, IPC) in main's event loop, so each
// must be linear in its input. The old `cleanBlockText` trimmed with `/[^\S\n]+$/gmu` and `/\n+$/u`, which backtrack
// O(N²) on a whitespace run followed by a non-space (100k spaces ≈ 19 s). The schemas also cap the raw length before
// cleaning (`tools-dev.test.ts`), so this bound is the second line, not the only one.
import { describe, expect, it } from 'vitest';
import { cleanBlockText, cleanFactText } from '../../../src/shared/text.ts';

const RUN = 100_000;
/** Linear work on 100k characters takes about a millisecond; the quadratic version took seconds. */
const BOUND_MS = 50;

const ms = (work: () => unknown): number => {
  const start = performance.now();
  work();
  return performance.now() - start;
};

const inputs: readonly (readonly [string, string])[] = [
  ['a space run before a letter', `a${' '.repeat(RUN)}x`],
  ['a tab run before a letter', `a${'\t'.repeat(RUN)}x`],
  ['an LF run between letters', `a${'\n'.repeat(RUN)}b`],
  ['an LF run at the end', `a${'\n'.repeat(RUN)}`],
  ['a mixed space / tab / LF / CR run', `a${' \t\n\r '.repeat(RUN / 5)}x`],
];

describe.each([
  ['cleanBlockText', cleanBlockText],
  ['cleanFactText', cleanFactText],
] as const)('%s is linear', (_name, clean) => {
  it.each(inputs)(`%s (${String(RUN)} chars) cleans under ${String(BOUND_MS)} ms`, (_why, input) => {
    clean('warm up');
    expect(ms(() => clean(input))).toBeLessThan(BOUND_MS);
  });
});

describe('cleanBlockText', () => {
  it.each([
    ['trailing spaces, tabs and NBSP on each line', 'a \t \nb\t \n c', 'a\nb\n c'],
    ['leading tabs and spaces kept (indentation)', '\t  code\n    more', '\t  code\n    more'],
    ['blank and whitespace-only lines at both ends', ' \n\n\t\nbody\n \n\n', 'body'],
    ['inner blank lines kept, their spaces dropped', 'a\n   \n\nb', 'a\n\n\nb'],
    ['CR and CRLF become LF', 'a\r\nb\rc', 'a\nb\nc'],
    ['only whitespace', ' \n\t\r\n ', ''],
    ['empty', '', ''],
  ])('%s', (_why, input, out) => {
    expect(cleanBlockText(input)).toBe(out);
  });
});
