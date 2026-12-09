// The CI log pipeline (ADR 019 §4, `companion/ci-log-tail.ts`): ANSI / OSC / control strip, lossy decoding, the tail on a
// line boundary, the cap, and linear time on hostile escapes.
import { describe, expect, it } from 'vitest';
import { CI_LOG_OSC_MAX, CI_LOG_TAIL_MAX } from '../../../src/content/dev.ts';
import { ciLogTail, tailOnLine } from '../../../src/main/companion/ci-log-tail.ts';

describe('log text pipeline (ADR 019 §4)', () => {
  const bytes = (text: string): Buffer => Buffer.from(text, 'utf8');

  it('strips ANSI CSI / OSC / other escapes and every control but LF and tab', () => {
    const raw =
      '\u001b]0;title\u0007\u001b]8;;https://x.test\u001b\\link\u001b]8;;\u001b\\ ok\r\n' +
      '\u001b[1;31mred\u001b[0m\tcol\u009b2Kgone\u001b(B\u0000\u0008\u007f\r\n' +
      'bidi\u202e\u2066 end\rcr\n';
    expect(ciLogTail(bytes(raw))).toBe('link ok\nred\tcolgone\nbidi end\ncr');
  });

  it('decodes invalid UTF-8 lossily (a tail may start inside a character)', () => {
    expect(ciLogTail(Buffer.concat([Buffer.from([0x98, 0x83]), bytes('ok\n')]))).toBe('\ufffd\ufffdok');
  });

  it('keeps the last CI_LOG_TAIL_MAX characters, starting on a line boundary', () => {
    const lines = Array.from({ length: 400 }, (_, i) => `line ${String(i).padStart(3, '0')} ${'x'.repeat(20)}`);
    const tail = ciLogTail(bytes(lines.join('\n')));
    expect(tail.length).toBeLessThanOrEqual(CI_LOG_TAIL_MAX);
    expect(tail.length).toBeGreaterThan(CI_LOG_TAIL_MAX - 40);
    expect(tail.endsWith(lines.at(-1) ?? '')).toBe(true);
    expect(lines).toContain(tail.split('\n')[0]);
  });

  it('a last line longer than the cap keeps its own last characters, never half a surrogate pair', () => {
    expect(tailOnLine('ab\ncdefgh', 4)).toBe('efgh');
    expect(tailOnLine('x😀yz', 3)).toBe('yz');
    expect(tailOnLine('short', 10)).toBe('short');
  });

  it('stays linear on an endless unterminated escape', () => {
    const raw = `${'\u001b]'.repeat(50_000)}${'\u001b['.repeat(50_000)}${'1;'.repeat(100_000)}done`;
    const started = performance.now();
    // The last `ESC [` opens a CSI whose parameters run to the `d` of `done`.
    expect(ciLogTail(bytes(raw))).toBe('one');
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('security review: OSC strip', () => {
  const bytes = (text: string): Buffer => Buffer.from(text, 'utf8');

  it('an unterminated OSC hides at most CI_LOG_OSC_MAX characters of its line, never the next lines', () => {
    // `8;;` and the first CI_LOG_OSC_MAX - 3 x's are the capped body; the rest of the line stays.
    const body = 'x'.repeat(CI_LOG_OSC_MAX + 500);
    expect(ciLogTail(bytes(`ok\n\u001b]8;;${body}tail`))).toBe(`ok\n${'x'.repeat(503)}tail`);
    expect(ciLogTail(bytes('ok\n\u001b]0;title\nimportant\n'))).toBe('ok\n\nimportant');
  });

  it('a C1 OSC (U+009D) is stripped as a sequence, ended by ST, BEL or ESC \\', () => {
    expect(ciLogTail(bytes('a\u009d0;title\u009cb \u009d8;;u\u0007c \u009d8;;v\u001b\\d'))).toBe('ab c d');
  });

  it('stays linear on endless OSC openers of both kinds', () => {
    const raw = `${'\u009d'.repeat(100_000)}${'\u001b]'.repeat(100_000)}${'\u009dx'.repeat(50_000)}done`;
    const started = performance.now();
    ciLogTail(bytes(raw));
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
