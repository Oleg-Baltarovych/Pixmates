// Injects the renderer CSP (src/shared/csp.ts) as a <meta> into each HTML entry: the strict policy for
// `electron-vite build`, the relaxed one only for the dev server. Production is never relaxed; pages served from
// app://renderer also get it as a response header (main, M1-24). `frame-ancestors` is ignored in <meta>; there are
// no frames anyway (navigation and webviews are denied in main).
import { extname } from 'node:path';
import type { Plugin } from 'vite';
import { FONT_MIME } from '../../src/shared/app-scheme.ts';
import { DEV_CSP, PROD_CSP } from '../../src/shared/csp.ts';

export function cspPlugin(): Plugin[] {
  const inject = (policy: string) => () => [
    {
      tag: 'meta',
      attrs: { 'http-equiv': 'Content-Security-Policy', content: policy },
      injectTo: 'head-prepend' as const,
    },
  ];
  return [
    { name: 'pixmates-csp-build', apply: 'build', transformIndexHtml: inject(PROD_CSP) },
    { name: 'pixmates-csp-serve', apply: 'serve', transformIndexHtml: inject(DEV_CSP) },
  ];
}

/**
 * `build.assetsInlineLimit` (plan M1-24): the fonts app:// serves (`FONT_MIME`, D-26) are never inlined as `data:`
 * URIs, which `font-src 'self'` blocks; every other asset keeps Vite's default size rule (undefined).
 */
export function inlineAsset(filePath: string): false | undefined {
  return Object.hasOwn(FONT_MIME, extname(filePath).toLowerCase()) ? false : undefined;
}
