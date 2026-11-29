// Injects the renderer CSP (src/shared/csp.ts) as a <meta> into each HTML entry: the strict policy for
// `electron-vite build`, the relaxed one only for the dev server. Production is never relaxed; pages served from
// app://renderer also get it as a response header (main, M1-24). `frame-ancestors` is ignored in <meta>; there are
// no frames anyway (navigation and webviews are denied in main).
import { extname } from 'node:path';
import type { Plugin } from 'vite';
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

const FONT_EXTENSIONS = new Set(['.woff2', '.woff', '.ttf', '.otf']);

/**
 * `build.assetsInlineLimit` (plan M1-24): fonts are never inlined as `data:` URIs, which `font-src 'self'` blocks;
 * every other asset keeps Vite's default size rule (undefined).
 */
export function inlineAsset(filePath: string): false | undefined {
  return FONT_EXTENSIONS.has(extname(filePath).toLowerCase()) ? false : undefined;
}
