// M1-24 / D-26: one CSP for the <meta> (tools/lib/csp.ts) and the app:// response header (main), fonts bundled only.
import { describe, expect, it } from 'vitest';
import config from '../../../electron.vite.config.ts';
import { inlineAsset } from '../../../tools/lib/csp.ts';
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
  ])('%s: the stage may load the FX atlas host', (_name, policy) => {
    expect(directive(policy, 'img-src')).toContain('app://fx');
    expect(directive(policy, 'connect-src')).toContain('app://fx');
  });
  it('production stays strict: no unsafe-inline / unsafe-eval / ws', () => {
    expect(PROD_CSP).not.toMatch(/unsafe-|ws:/);
  });
});

describe('asset inlining (M1-24)', () => {
  it('never inlines fonts as data: URIs (font-src has no data:), defers to Vite for everything else', () => {
    expect(inlineAsset('C:/src/renderer/fonts/Rubik.woff2')).toBe(false);
    expect(inlineAsset('C:/src/renderer/fonts/Tiny5.TTF')).toBe(false);
    expect(inlineAsset('C:/src/renderer/stage/icon.png')).toBeUndefined();
  });
  it('the renderer build uses it', () => {
    const renderer = 'renderer' in config ? config.renderer : undefined;
    expect(renderer?.build?.assetsInlineLimit).toBe(inlineAsset);
  });
});
