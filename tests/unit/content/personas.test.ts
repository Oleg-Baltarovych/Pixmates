// M2-04 content integrity: a persona and the template lines for every built-in, in both locales. Lines are i18n keys
// (`line.<id>.<moment>`), ≤ 120 chars, static (no interpolation, so no plural concatenation), distinct per character;
// personas are short, free of instructions that would override system rules, and original (ADR 005).
import { describe, expect, it } from 'vitest';
import { BUILTIN_CHARACTERS, PERSONAS } from '../../../src/content/characters/index.ts';
import { CI_NAME_MAX } from '../../../src/content/dev.ts';
import {
  AI_LINE_MOMENTS,
  NOTICE_LINE_MOMENTS,
  aiLineKey,
  noticeLineKey,
  lineCharacterOf,
  PERSONA_LIMITS,
} from '../../../src/content/lines.ts';
import en from '../../../src/i18n/locales/en.json';
import uk from '../../../src/i18n/locales/uk.json';

const LOCALES = { uk, en } as const;
const BUBBLE_MAX = 120;
const LINE_CHARACTERS = BUILTIN_CHARACTERS.map(lineCharacterOf);

const lineOf = (locale: Readonly<Record<string, string>>, key: string): string => {
  const text = locale[key];
  if (text === undefined) throw new Error(`missing ${key}`);
  return text;
};

/** Names of protected characters the art notes checked against; none may surface in a persona or a line (ADR 005). */
const PROTECTED = [
  'naruto',
  'kakashi',
  'sasuke',
  'megumin',
  'alucard',
  'dracula',
  'nosferatu',
  'pikachu',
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
  'rem',
  'ram',
  'sebastian',
  'tohru',
  'наруто',
  'дракула',
];

/**
 * Emotion / animation values of the reply schema. A persona never names them as values (the base prompt lists the
 * schema's values; plan M2-15), so a persona cannot contradict it. Voice words such as «rarely cheerful» are fine.
 */
const EMOTION_VALUES = /(neutral|idle|happy|think|worried|startle)/i;

/** Phrases that would try to override the system rules from inside a persona. */
const OVERRIDES =
  /ignore|disregard|override|forget (all|your|previous)|system prompt|jailbreak|developer mode|ігноруй|забудь/i;

describe('personas (M2-04)', () => {
  it('every built-in has a persona', () => {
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
    it('names no emotion value of the reply schema (voice only; the base prompt lists the values)', () => {
      for (const [where, text] of [
        ['persona', p.persona],
        ['speech.uk', p.speech.uk],
        ['speech.en', p.speech.en],
      ] as const) {
        expect(EMOTION_VALUES.test(text), where).toBe(false);
      }
    });
    it('carries no reply-format or fact rule (the base prompt owns them)', () => {
      expect(p.persona).not.toMatch(
        /fenced|code block|(one|two|three) (or w+ )?(short )?sentences|only from tools?|tool output/i,
      );
    });
    it('carries the kindness rule («Never shame») and no instruction aimed at the system rules', () => {
      const all = `${p.persona}\n${p.speech.uk}\n${p.speech.en}`;
      expect(OVERRIDES.test(all)).toBe(false);
      expect(p.persona).toContain('Never shame, scold or guilt-trip the user.');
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

  it.each(BUILTIN_CHARACTERS)('%s: speech.uk states the uk name and speech.en the en name', (packId) => {
    const id = lineCharacterOf(packId);
    const p = PERSONAS[packId];
    expect(p.persona).toContain(en[`character.${id}.name`]);
    expect(p.speech.uk).toContain(uk[`character.${id}.name`]);
    expect(p.speech.en).toContain(en[`character.${id}.name`]);
  });

  it.each(BUILTIN_CHARACTERS)('%s: speech.uk fixes the grammatical gender of self-reference', (packId) => {
    expect(PERSONAS[packId].speech.uk).toMatch(/у (жіночому|чоловічому) роді/);
  });
});

describe('template lines (M2-04)', () => {
  it('both locales carry exactly the same `line.` keys, and exactly the roster × moments', () => {
    const expected = LINE_CHARACTERS.flatMap((id) => [
      ...AI_LINE_MOMENTS.map((m) => aiLineKey(id, m)),
      ...NOTICE_LINE_MOMENTS.map((m) => noticeLineKey(id, m)),
    ]).sort();
    for (const [name, locale] of Object.entries(LOCALES)) {
      const keys = Object.keys(locale)
        .filter((k) => k.startsWith('line.'))
        .sort();
      expect(keys, name).toEqual(expected);
    }
  });

  it('splits the failure moments by what the user can do', () => {
    for (const m of [
      'offline',
      'error',
      'authError',
      'localDown',
      'busy',
      'modelUnavailable',
      'noSecrets',
      'timeout',
    ] as const) {
      expect(AI_LINE_MOMENTS).toContain(m);
    }
  });

  describe.each(['uk', 'en'] as const)('%s', (lang) => {
    const locale: Readonly<Record<string, string>> = LOCALES[lang];
    const lines = LINE_CHARACTERS.flatMap((id) =>
      AI_LINE_MOMENTS.map((m) => ({ id, m, text: lineOf(locale, aiLineKey(id, m)) })),
    );

    it('every line is a non-empty bubble of ≤ 120 chars, static text', () => {
      for (const { id, m, text } of lines) {
        expect(text.trim().length, `${id}.${m}`).toBeGreaterThan(0);
        expect(text.length, `${id}.${m}`).toBeLessThanOrEqual(BUBBLE_MAX);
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
      for (const { id, m, text } of lines) expect(bad.test(text), `${id}.${m}`).toBe(false);
    });
  });

  it('the Ukrainian is not a copy of the English (nor the reverse)', () => {
    for (const id of LINE_CHARACTERS) {
      for (const m of AI_LINE_MOMENTS) {
        const k = aiLineKey(id, m);
        expect(lineOf(uk, k)).not.toBe(lineOf(en, k));
      }
    }
  });
});

describe('notice lines (M4-20 dev companion, MD-07 welcome)', () => {
  describe.each(['uk', 'en'] as const)('%s', (lang) => {
    const locale: Readonly<Record<string, string>> = LOCALES[lang];
    const lines = LINE_CHARACTERS.flatMap((id) =>
      NOTICE_LINE_MOMENTS.map((m) => ({ id, m, text: lineOf(locale, noticeLineKey(id, m)) })),
    );

    it('only ciRedNamed has a placeholder, and it is exactly {{job}}', () => {
      for (const { id, m, text } of lines) {
        const found = text.match(/\{\{[^}]*\}\}/g) ?? [];
        expect(found, `${id}.${m}`).toEqual(m === 'ciRedNamed' ? ['{{job}}'] : []);
        expect(text, `${id}.${m}`).not.toMatch(/<[a-z]|\$t\(/i);
      }
    });

    it('every line fits a bubble: the template ≤ 120, and filled with a worst-case job name ≤ 120 + CI_NAME_MAX', () => {
      for (const { id, m, text } of lines) {
        const bare = text.replace('{{job}}', '');
        expect(text.trim().length, `${id}.${m}`).toBeGreaterThan(0);
        expect(bare.length, `${id}.${m}`).toBeLessThanOrEqual(BUBBLE_MAX);
        expect(text.replace('{{job}}', 'x'.repeat(CI_NAME_MAX)).length, `${id}.${m}`).toBeLessThanOrEqual(
          BUBBLE_MAX + CI_NAME_MAX,
        );
      }
    });

    // Structural, not a word list: a "no red run" line may only state what is seen, so each carries the hedge that
    // pins it to the present moment («зараз» / "right now"); "nothing red" without it would read as "CI is healthy".
    it('every ciNone line is hedged to the present moment (no health claim)', () => {
      const hedge = lang === 'uk' ? /зараз/i : /right now/i;
      for (const id of LINE_CHARACTERS) expect(lineOf(locale, noticeLineKey(id, 'ciNone')), id).toMatch(hedge);
    });

    it('no two characters share a line for a moment', () => {
      for (const m of NOTICE_LINE_MOMENTS) {
        const texts = lines.filter((l) => l.m === m).map((l) => l.text);
        expect(new Set(texts).size, m).toBe(texts.length);
      }
    });

    it('no line shames the user or blames them for the failure', () => {
      const bad =
        lang === 'uk'
          ? /(ти винен|ти винна|твоя провина|соромно|ліниву?|лінивий|дурн|тупи)/i
          : /(your fault|your mistake|shame on|lazy|stupid|idiot|you should be ashamed)/i;
      for (const { id, m, text } of lines) expect(bad.test(text), `${id}.${m}`).toBe(false);
    });
  });

  it('the Ukrainian is not a copy of the English', () => {
    for (const id of LINE_CHARACTERS)
      for (const m of NOTICE_LINE_MOMENTS)
        expect(lineOf(uk, noticeLineKey(id, m))).not.toBe(lineOf(en, noticeLineKey(id, m)));
  });

  it('ciRedNamed reads differently from ciRed', () => {
    for (const id of LINE_CHARACTERS)
      expect(lineOf(en, noticeLineKey(id, 'ciRedNamed'))).not.toBe(lineOf(en, noticeLineKey(id, 'ciRed')));
  });
});

describe('failure lines say the right next step (D)', () => {
  const NO_RETRY = { uk: /спробу|ще раз|знову\?|ще раз/i, en: /try again|once more|again\?/i } as const;
  const asks = {
    authError: { uk: /налаштуван/i, en: /settings/i },
    noSecrets: { uk: /налаштуван/i, en: /settings/i },
    localDown: { uk: /Ollama/, en: /Ollama/ },
    modelUnavailable: { uk: /налаштуван|онови/i, en: /settings|updat/i },
  } as const;
  const waits = { uk: /зачека|хвилин|терпін/i, en: /wait|minute|patience/i } as const;
  const settingsAdvice = { uk: /налаштуван|ключ/i, en: /settings|key/i } as const;
  describe.each(['uk', 'en'] as const)('%s', (lang) => {
    const locale: Readonly<Record<string, string>> = LOCALES[lang];
    it.each(LINE_CHARACTERS)(
      '%s: authError / noSecrets send the user to settings, localDown to Ollama, none says try again',
      (id) => {
        for (const m of ['authError', 'noSecrets', 'localDown'] as const) {
          const text = lineOf(locale, aiLineKey(id, m));
          expect(asks[m][lang].test(text), `${id}.${m}`).toBe(true);
          expect(NO_RETRY[lang].test(text), `${id}.${m} must not say try again`).toBe(false);
        }
      },
    );
    it.each(LINE_CHARACTERS)('%s: modelUnavailable points to settings or updating, never says try again', (id) => {
      const text = lineOf(locale, aiLineKey(id, 'modelUnavailable'));
      expect(asks.modelUnavailable[lang].test(text), id).toBe(true);
      expect(NO_RETRY[lang].test(text), id).toBe(false);
    });
    it.each(LINE_CHARACTERS)('%s: busy tells the user to wait and gives no settings or key advice', (id) => {
      const text = lineOf(locale, aiLineKey(id, 'busy'));
      expect(waits[lang].test(text), id).toBe(true);
      expect(settingsAdvice[lang].test(text), id).toBe(false);
    });
    it.each(LINE_CHARACTERS)('%s: localDown does not talk about cables or wifi', (id) => {
      expect(/cable|wifi|кабел|вайфай/i.test(lineOf(locale, aiLineKey(id, 'localDown')))).toBe(false);
    });
  });
});
