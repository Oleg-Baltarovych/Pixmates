// Language switch LS-07: dev `--capture-locale` takes exactly `uk` or `en`.
import { describe, expect, it } from 'vitest';
import { captureLocaleArg } from '../../../src/main/dev/capture-locale.ts';

describe('captureLocaleArg', () => {
  it('no flag → none; uk / en → that locale', () => {
    expect(captureLocaleArg(undefined)).toEqual({ kind: 'none' });
    expect(captureLocaleArg('uk')).toEqual({ kind: 'locale', locale: 'uk' });
    expect(captureLocaleArg('en')).toEqual({ kind: 'locale', locale: 'en' });
  });

  it.each(['', 'EN', 'en-US', 'de', 'uk,en'])('%j → a usage error', (raw) => {
    expect(captureLocaleArg(raw)).toEqual({ kind: 'error', error: '--capture-locale wants one of uk|en' });
  });
});
