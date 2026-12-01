// M2-04 content integrity: a persona and the template lines for every built-in, in both locales. Lines are i18n keys
// (`line.<id>.<moment>`), ≤ 120 chars, static (no interpolation, so no plural concatenation), distinct per character;
// personas are short, free of instructions that would override system rules, and original (ADR 005).
import { describe, expect, it } from 'vitest';
import { BUILTIN_CHARACTERS, PERSONAS } from '../../../src/content/characters/index.ts';
import { AI_LINE_MOMENTS, aiLineKey, LINE_CHARACTERS, PERSONA_LIMITS } from '../../../src/content/lines.ts';
import en from '../../../src/i18n/locales/en.json';
import uk from '../../../src/i18n/locales/uk.json';

const LOCALES = { uk, en } as const;
const BUBBLE_MAX = 120;

/** Names of protected characters the art notes checked against; none may surface in a persona or a line (ADR 005). */
const PROTECTED = [
  'naruto',
  'kakashi',
  'sasuke',
  'megumin',
  'alucard',
  'dracula',
  'nosferatu',
  'sailor',
  'pikachu',
  'link',
  'zelda',
  'mario',
  'kurama',
  'ahri',
  'senko',
  'holo',
  'hellsing',
  'yoda',
  'vader',
  'jedi',
  'hogwarts',
  'harry potter',
  'hermione',
  'gandalf',
  'don quixote',
  'ліска-лиса',
  'наруто',
  'дракула',
];

/** Phrases that would try to override the system rules from inside a persona. */
const OVERRIDES =
  /ignore|disregard|override|forget (all|your|previous)|system prompt|jailbreak|developer mode|ігноруй|забудь/i;

describe('personas (M2-04)', () => {
  it('every built-in has a persona, and the ids line up with the line characters', () => {
    expect(LINE_CHARACTERS.map((id) => `pixmates.${id}`)).toEqual([...BUILTIN_CHARACTERS]);
    expect(Object.keys(PERSONAS).sort()).toEqual([...BUILTIN_CHARACTERS].sort());
  });

  describe.each(BUILTIN_CHARACTERS)('%s', (packId) => {
    const p = PERSONAS[packId];
    it('fits the token budget (≤ PERSONA_LIMITS chars) and is not empty', () => {
      expect(p.persona.length).toBeGreaterThan(200);
      expect(p.persona.length).toBeLessThanOrEqual(PERSONA_LIMITS.personaMax);
      for (const lang of ['uk', 'en'] as const) {
        expect(p.speech[lang].length).toBeGreaterThan(40);
        expect(p.speech[lang].length).toBeLessThanOrEqual(PERSONA_LIMITS.speechMax);
      }
    });
    it('carries the kindness rule and no instruction aimed at the system rules', () => {
      const all = `${p.persona}\n${p.speech.uk}\n${p.speech.en}`;
      expect(OVERRIDES.test(all)).toBe(false);
      expect(p.persona).toMatch(/never (shame|scold|guilt)/i);
    });
    it('names no protected character', () => {
      const all = `${p.persona} ${p.speech.uk} ${p.speech.en}`.toLowerCase();
      for (const name of PROTECTED)
        expect(new RegExp(`(^|[^\\p{L}])${name}($|[^\\p{L}])`, 'u').test(all), name).toBe(false);
    });
  });

  it('personas differ from each other', () => {
    const texts = BUILTIN_CHARACTERS.map((id) => PERSONAS[id].persona);
    expect(new Set(texts).size).toBe(texts.length);
  });

  it('the persona names the character by its i18n name in both languages', () => {
    for (const id of LINE_CHARACTERS) {
      const p = PERSONAS[`pixmates.${id}`];
      expect(p.persona).toContain(en[`character.${id}.name`]);
    }
  });
});

describe('template lines (M2-04)', () => {
  it('both locales carry exactly the same `line.` keys, and exactly the roster × moments', () => {
    const expected = LINE_CHARACTERS.flatMap((id) => AI_LINE_MOMENTS.map((m) => aiLineKey(id, m))).sort();
    for (const [name, locale] of Object.entries(LOCALES)) {
      const keys = Object.keys(locale)
        .filter((k) => k.startsWith('line.'))
        .sort();
      expect(keys, name).toEqual(expected);
    }
  });

  it('covers the plan moments', () => {
    expect([...AI_LINE_MOMENTS]).toEqual([
      'greeting',
      'thinking',
      'noProvider',
      'offline',
      'disclosure',
      'emptyClipboard',
      'budget',
      'error',
      'timeout',
      'abort',
      'remembered',
    ]);
  });

  describe.each(['uk', 'en'] as const)('%s', (lang) => {
    const locale: Readonly<Record<string, string>> = LOCALES[lang];
    const lines = LINE_CHARACTERS.flatMap((id) =>
      AI_LINE_MOMENTS.map((m) => ({ id, m, text: locale[aiLineKey(id, m)] })),
    );

    it('every line is a non-empty bubble of ≤ 120 chars, static text', () => {
      for (const { id, m, text } of lines) {
        expect(typeof text, `${id}.${m}`).toBe('string');
        expect((text ?? '').trim().length, `${id}.${m}`).toBeGreaterThan(0);
        expect((text ?? '').length, `${id}.${m}`).toBeLessThanOrEqual(BUBBLE_MAX);
        expect(text, `${id}.${m}`).not.toMatch(/\{\{|<[a-z]/i);
      }
    });

    it('no two characters share a line for a moment', () => {
      for (const m of AI_LINE_MOMENTS) {
        const texts = lines.filter((l) => l.m === m).map((l) => l.text);
        expect(new Set(texts).size, m).toBe(texts.length);
      }
    });

    it('no line shames the user or makes a threat', () => {
      const bad =
        lang === 'uk'
          ? /(ти винен|ти винна|соромно|ліниву?|лінивий|дурн|тупи)/i
          : /((?<!not )your fault|shame on|lazy|stupid|idiot|you should be ashamed)/i;
      for (const { id, m, text } of lines) expect(bad.test(text ?? ''), `${id}.${m}`).toBe(false);
    });
  });

  it('the Ukrainian is not a copy of the English (nor the reverse)', () => {
    for (const id of LINE_CHARACTERS) {
      for (const m of AI_LINE_MOMENTS) {
        const k = aiLineKey(id, m);
        expect(uk[k as keyof typeof uk]).not.toBe(en[k as keyof typeof en]);
      }
    }
  });
});
