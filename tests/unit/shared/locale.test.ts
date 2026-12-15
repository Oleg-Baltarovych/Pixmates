import { describe, expect, it } from 'vitest';
import { LOCALES, localeOfLanguages } from '../../../src/i18n/locale.ts';

describe('localeOfLanguages (D-61: the first Windows display language decides)', () => {
  it.each([[['uk-UA']], [['uk']], [['UK-ua', 'en-US']], [['uk-Cyrl-UA']]])('%j → uk', (tags) => {
    expect(localeOfLanguages(tags)).toBe('uk');
  });

  it.each([[['en-US', 'uk-UA']], [['ru-RU', 'uk-UA']], [[]], [['']], [['ukr']], [['de-DE']], [['-uk']]])(
    '%j → en',
    (tags) => {
      expect(localeOfLanguages(tags)).toBe('en');
    },
  );

  it('lists uk first, then en', () => {
    expect(LOCALES).toEqual(['uk', 'en']);
  });
});
