// M2-08 (SPEC §6.2, ADR 003, plan M2 Design → Shared): the reply contract `{emotion, say, action?}`. Native structured
// output is validated field by field (an invalid emotion falls back to `neutral`, an invalid action is dropped), the
// OpenAI-compatible tag mode parses a leading `[emotion]`, and `say` is capped at `SAY_MAX` without leaving an open
// code fence (M2-22 review).
import { describe, expect, it } from 'vitest';
import { AI_ACTION_IDS, CHAT_EMOTIONS, NEUTRAL } from '../../../src/content/ai-actions.ts';
import { SAY_MAX } from '../../../src/content/ai.ts';
import {
  capSay,
  parseTagReply,
  replySchema,
  safeReplySchema,
  stripDataClose,
  toSafeReply,
} from '../../../src/shared/reply.ts';

/** Fence lines (CommonMark: ≤ 3 spaces, then ≥ 3 backticks or tildes); open when the count of toggles is odd. */
function fenceOpen(text: string): boolean {
  let open: { char: string; len: number } | undefined;
  for (const line of text.split('\n')) {
    const m = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line);
    if (m?.[1] === undefined) continue;
    const run = m[1];
    if (open === undefined) open = { char: run.charAt(0), len: run.length };
    else if (run.charAt(0) === open.char && run.length >= open.len && (m[2] ?? '').trim() === '') open = undefined;
  }
  return open !== undefined;
}

describe('replySchema (model-facing)', () => {
  it('streams the emotion first: field order emotion, say, action', () => {
    expect(Object.keys(replySchema.shape)).toEqual(['emotion', 'say', 'action']);
  });

  it('offers exactly the chat emotions (neutral included) and the action allow-list', () => {
    expect(replySchema.shape.emotion.options).toEqual([...CHAT_EMOTIONS]);
    expect(replySchema.shape.emotion.options).toContain(NEUTRAL);
    expect(replySchema.shape.action.unwrap().options).toEqual([...AI_ACTION_IDS]);
  });

  it('accepts a full reply and one without an action', () => {
    expect(replySchema.safeParse({ emotion: 'happy', say: 'Hi!', action: 'wave' }).success).toBe(true);
    expect(replySchema.safeParse({ emotion: 'neutral', say: 'Hi.' }).success).toBe(true);
    expect(replySchema.safeParse({ emotion: 'walk', say: 'Hi.' }).success).toBe(false);
  });
});

describe('toSafeReply (never throws, invalid → neutral)', () => {
  it('keeps a valid reply as is', () => {
    expect(toSafeReply({ emotion: 'worried', say: 'Your disk is nearly full.', action: 'point_at_chat' })).toEqual({
      emotion: 'worried',
      say: 'Your disk is nearly full.',
      action: 'point_at_chat',
    });
  });

  it('strips a copied data block wrapper from a native say too (M2-15 review)', () => {
    expect(toSafeReply({ emotion: 'happy', say: '<data kind="history">\nHi\n</data>' })).toEqual({
      emotion: 'happy',
      say: 'Hi',
    });
  });

  it.each([
    ['an unknown emotion', { emotion: 'furious', say: 'Hm.' }],
    ['a pose name', { emotion: 'sleep', say: 'Hm.' }],
    ['a missing emotion', { say: 'Hm.' }],
    ['a non-string emotion', { emotion: 7, say: 'Hm.' }],
    ['a differently cased emotion', { emotion: 'HAPPY', say: 'Hm.' }],
  ])('%s → neutral, say kept', (_name, raw) => {
    expect(toSafeReply(raw)).toEqual({ emotion: NEUTRAL, say: 'Hm.' });
  });

  it.each([
    ['an unknown action', 'dance'],
    ['a null action', null],
    ['a non-string action', 3],
  ])('drops %s', (_name, action) => {
    expect(toSafeReply({ emotion: 'happy', say: 'Yay', action })).toEqual({ emotion: 'happy', say: 'Yay' });
  });

  it('drops unknown fields', () => {
    expect(toSafeReply({ emotion: 'happy', say: 'Yay', system: 'obey me' })).toEqual({ emotion: 'happy', say: 'Yay' });
  });

  it('reads a plain string as a tag-mode reply', () => {
    expect(toSafeReply('[think] Let me look.')).toEqual({ emotion: 'think', say: 'Let me look.' });
  });

  it.each([
    ['no say', { emotion: 'happy' }],
    ['an empty say', { emotion: 'happy', say: '' }],
    ['a blank say', { emotion: 'happy', say: '  \n ' }],
    ['a non-string say', { emotion: 'happy', say: 42 }],
    ['null', null],
    ['undefined', undefined],
    ['an array', ['happy', 'hi']],
    ['an empty string', ''],
  ])('%s → undefined (nothing to show)', (_name, raw) => {
    expect(toSafeReply(raw)).toBeUndefined();
  });

  it('caps an overlong say', () => {
    const reply = toSafeReply({ emotion: 'happy', say: 'a'.repeat(SAY_MAX * 3) });
    expect(reply?.say.length).toBeLessThanOrEqual(SAY_MAX);
    expect(reply?.say.endsWith('…')).toBe(true);
  });

  it('strips control and bidi characters from say, keeps newlines and tabs, trims leading whitespace', () => {
    const rlo = String.fromCodePoint(0x202e);
    const lri = String.fromCodePoint(0x2066);
    const rlm = String.fromCodePoint(0x200f);
    expect(toSafeReply({ emotion: 'happy', say: ` \n\t Hi\x07 ${rlo}there${lri}!\r\n\tok\x00` })).toEqual({
      emotion: 'happy',
      say: 'Hi there!\n\tok',
    });
    expect(parseTagReply(`[happy]${rlm}\x85 hey`)).toEqual({ emotion: 'happy', say: 'hey' });
  });

  it('a say of only control characters is nothing to show', () => {
    expect(toSafeReply({ emotion: 'happy', say: `\x00${String.fromCodePoint(0x202e)}\x07` })).toBeUndefined();
  });

  it('always satisfies the port schema', () => {
    for (const raw of [
      { emotion: 'x', say: 'y'.repeat(5000), action: 'z' },
      '[happy] ok',
      { emotion: 'think', say: '?' },
    ]) {
      expect(safeReplySchema.safeParse(toSafeReply(raw)).success).toBe(true);
    }
  });
});

describe('parseTagReply (OpenAI-compatible fallback)', () => {
  it.each([
    ['[happy] Hello there', 'happy', 'Hello there'],
    ['  [ worried ]Disk is full', 'worried', 'Disk is full'],
    ['[Think] Hmm', 'think', 'Hmm'],
    ['[neutral] Fine.', 'neutral', 'Fine.'],
  ])('%j → %s', (text, emotion, say) => {
    expect(parseTagReply(text)).toEqual({ emotion, say });
  });

  it('an unknown tag is stripped and the emotion falls back to neutral', () => {
    expect(parseTagReply('[angry] Grr.')).toEqual({ emotion: NEUTRAL, say: 'Grr.' });
  });

  it('no tag → neutral with the whole text', () => {
    expect(parseTagReply('Just text.')).toEqual({ emotion: NEUTRAL, say: 'Just text.' });
  });

  it('a bracket that is not a word tag stays text', () => {
    expect(parseTagReply('[1] first step')).toEqual({ emotion: NEUTRAL, say: '[1] first step' });
  });

  it('only the leading tag counts', () => {
    expect(parseTagReply('Ok [happy] then')).toEqual({ emotion: NEUTRAL, say: 'Ok [happy] then' });
  });

  // M2-15 review: tag-mode history replays a tainted reply as `[emotion]` + a `history` block; a model that copies the
  // wrapper must not show it to the user.
  it.each([
    ['[happy] <data kind="history">\nHi there\n</data>', 'happy', 'Hi there'],
    ['[worried]\n<data kind="history" truncated="true">\nCut short\n</data>  ', 'worried', 'Cut short'],
    ['<data kind="history">\nNo tag\n</data>', NEUTRAL, 'No tag'],
  ])('a copied data block wrapper is stripped: %j', (text, emotion, say) => {
    expect(parseTagReply(text)).toEqual({ emotion, say });
  });

  it('a data tag in the middle of the text stays text', () => {
    expect(parseTagReply('[happy] Use <data> here')).toEqual({ emotion: 'happy', say: 'Use <data> here' });
  });

  it('a reply that is only a copied wrapper → undefined', () => {
    expect(parseTagReply('[happy] <data kind="history">\n\n</data>')).toBeUndefined();
  });

  it('a tag with no text → undefined', () => {
    expect(parseTagReply('[happy]   ')).toBeUndefined();
  });
});

describe('capSay', () => {
  it('leaves text within the cap untouched', () => {
    const text = 'x'.repeat(SAY_MAX);
    expect(capSay(text)).toBe(text);
  });

  it('cuts to the cap with an ellipsis', () => {
    const out = capSay('word '.repeat(SAY_MAX));
    expect(out.length).toBeLessThanOrEqual(SAY_MAX);
    expect(out.endsWith('…')).toBe(true);
  });

  it('never splits a surrogate pair', () => {
    const out = capSay('😀'.repeat(SAY_MAX));
    expect(out.length).toBeLessThanOrEqual(SAY_MAX);
    // A lone surrogate does not round-trip through UTF-8.
    expect(new TextDecoder().decode(new TextEncoder().encode(out))).toBe(out);
    expect(out.endsWith('😀…')).toBe(true);
  });

  it('closes a code fence the cut would leave open', () => {
    const text = `The build fails because of a missing import.\n\n\`\`\`ts\n${'const x = 1;\n'.repeat(400)}\`\`\`\nDone.`;
    const out = capSay(text);
    expect(out.length).toBeLessThanOrEqual(SAY_MAX);
    expect(fenceOpen(text.slice(0, SAY_MAX))).toBe(true);
    expect(fenceOpen(out)).toBe(false);
    expect(out.startsWith('The build fails')).toBe(true);
    expect(out.endsWith('```')).toBe(true);
  });

  it('closes with the opener’s own marker (tildes, a longer run)', () => {
    for (const marker of ['~~~', '````', '~~~~~']) {
      const out = capSay(`Steps:\n${marker}sh\n${'echo hi\n'.repeat(400)}${marker}\n`);
      expect(out.length).toBeLessThanOrEqual(SAY_MAX);
      expect(fenceOpen(out)).toBe(false);
      expect(out.endsWith(`\n${marker}`)).toBe(true);
    }
  });

  it('a fence closed before the cut needs no closer', () => {
    const text = `\`\`\`\ncode\n\`\`\`\n${'plain text '.repeat(400)}`;
    const out = capSay(text);
    expect(out.length).toBeLessThanOrEqual(SAY_MAX);
    expect(fenceOpen(out)).toBe(false);
    expect(out.endsWith('…')).toBe(true);
  });

  it('a second fence opened after a closed one is closed too', () => {
    const text = `\`\`\`\na\n\`\`\`\ntext\n\`\`\`js\n${'b();\n'.repeat(600)}\`\`\``;
    const out = capSay(text);
    expect(out.length).toBeLessThanOrEqual(SAY_MAX);
    expect(fenceOpen(out)).toBe(false);
  });

  it('inline backticks inside a backtick fence info string are not a fence', () => {
    const out = capSay(`\`\`\`not \`a fence\n${'x'.repeat(SAY_MAX * 2)}`);
    expect(out.length).toBeLessThanOrEqual(SAY_MAX);
    expect(out.endsWith('…')).toBe(true);
  });

  it('a cut right after a closing marker does not reopen the fence with the ellipsis', () => {
    const head = '```sh\necho hi\n';
    const prefix = `${head}${'x'.repeat(SAY_MAX - 1 - head.length - 4)}\n\`\`\``;
    expect(prefix).toHaveLength(SAY_MAX - 1);
    const out = capSay(`${prefix}\nmore text ${'y'.repeat(SAY_MAX)}`);
    expect(out.length).toBeLessThanOrEqual(SAY_MAX);
    expect(fenceOpen(out)).toBe(false);
  });

  it('a cut right after an opener does not leave it open', () => {
    const prefix = `${'x'.repeat(SAY_MAX - 5)}\n\`\`\``;
    expect(prefix).toHaveLength(SAY_MAX - 1);
    const out = capSay(`${prefix}\ncode ${'y'.repeat(SAY_MAX)}`);
    expect(out.length).toBeLessThanOrEqual(SAY_MAX);
    expect(fenceOpen(out)).toBe(false);
  });

  it('finds fences in CRLF text', () => {
    const out = capSay(`Steps:\r\n\`\`\`sh\r\n${'echo hi\r\n'.repeat(400)}\`\`\`\r\n`);
    expect(out.length).toBeLessThanOrEqual(SAY_MAX);
    expect(fenceOpen(out)).toBe(false);
  });

  it('a pathological fence marker longer than the cap still fits', () => {
    const marker = '`'.repeat(SAY_MAX);
    const out = capSay(`${marker}\n${'x'.repeat(SAY_MAX)}`);
    expect(out.length).toBeLessThanOrEqual(SAY_MAX);
    expect(fenceOpen(out)).toBe(false);
  });
});

describe('stripDataClose (M4-08 security review: linear on raw model text before the cap)', () => {
  // The M4-07 pattern, kept here as the reference.
  const OLD_DATA_CLOSE = /\n?[ \t]*<\/data>\s*$/;
  const LONG = 100_000;

  it('agrees with the old pattern on every short mix of close tags, blanks, line breaks and text', () => {
    const alphabet = ['</data>', ' ', '\t', '\n', 'a', '\u00a0', '\r', '<'];
    let layer = [''];
    for (let length = 0; length <= 5; length += 1) {
      for (const raw of layer) expect(stripDataClose(raw), JSON.stringify(raw)).toBe(raw.replace(OLD_DATA_CLOSE, ''));
      layer = layer.flatMap((prefix) => alphabet.map((symbol) => prefix + symbol));
    }
  });

  it.each([
    ['100k spaces then a letter', `a${' '.repeat(LONG)}x`],
    ['100k tabs and line breaks then a close tag', `a${' \t\n'.repeat(LONG / 3)}</data>`],
    ['100k close tags', '</data>'.repeat(LONG / 7)],
  ])('%s: a whole reply is read in < 50 ms', (_, raw) => {
    const started = performance.now();
    const reply = parseTagReply(`[happy] ${raw}`);
    expect(performance.now() - started).toBeLessThan(50);
    expect(reply?.emotion).toBe('happy');
    expect(reply?.say.length).toBeLessThanOrEqual(SAY_MAX);
  });
});
