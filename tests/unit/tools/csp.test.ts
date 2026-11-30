// M1-24 / D-26: one CSP for the <meta> (tools/lib/csp.ts) and the app:// response header (main), fonts bundled only.
import { describe, expect, it } from 'vitest';
import config from '../../../electron.vite.config.ts';
import { inlineAsset } from '../../../tools/lib/csp.ts';
import { FONT_MIME } from '../../../src/shared/app-scheme.ts';
import { DEV_CSP, PROD_CSP } from '../../../src/shared/csp.ts';

const directive = (policy: string, name: string): string[] => {
  const found = policy
    .split(';')
    .map((d) => d.trim().split(/\s+/))
    .find(([n]) => n === name);
  return found?.slice(1) ?? [];
};

describe('CSP (M1-24)', () => {
  it.each([
    ['prod', PROD_CSP],
    ['dev', DEV_CSP],
  ])('%s: fonts only from the app itself — no data:, no CDN', (_name, policy) => {
    expect(directive(policy, 'font-src')).toEqual(["'self'"]);
  });
  it.each([
    ['prod', PROD_CSP],
    ['dev', DEV_CSP],
  ])('%s: the stage may load both atlas hosts', (_name, policy) => {
    for (const host of ['app://characters', 'app://fx']) {
      expect(directive(policy, 'img-src'), host).toContain(host);
      expect(directive(policy, 'connect-src'), host).toContain(host);
    }
  });
  it('production stays strict: no unsafe-inline / unsafe-eval / ws', () => {
    expect(PROD_CSP).not.toMatch(/unsafe-|ws:/);
  });
});

describe('asset inlining (M1-24)', () => {
  it('never inlines the fonts app:// serves as data: URIs (font-src has no data:), defers to Vite otherwise', () => {
    for (const ext of Object.keys(FONT_MIME)) {
      expect(inlineAsset(`C:/src/renderer/fonts/Rubik${ext}`), ext).toBe(false);
    }
    expect(inlineAsset('C:/src/renderer/fonts/Tiny5.TTF')).toBe(false);
    // Formats app:// does not serve (D-26: woff2 + ttf only) get no special case.
    expect(inlineAsset('C:/src/renderer/fonts/Rubik.woff')).toBeUndefined();
    expect(inlineAsset('C:/src/renderer/fonts/Rubik.otf')).toBeUndefined();
    expect(inlineAsset('C:/src/renderer/stage/icon.png')).toBeUndefined();
  });
  it('the renderer build uses it', () => {
    const renderer = 'renderer' in config ? config.renderer : undefined;
    expect(renderer?.build?.assetsInlineLimit).toBe(inlineAsset);
  });
});
