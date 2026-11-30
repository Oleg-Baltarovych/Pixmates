// Content-Security-Policy for every renderer page (plan M0-02, rules/security.md), one source for both places it is
// applied: the <meta> the build injects into each HTML entry (tools/lib/csp.ts) and, for pages served from
// `app://renderer`, the response header main adds (M0 review L2, plan M1-24). The relaxed dev policy is only ever a
// <meta> on the dev server (Vite's client needs an inline React-refresh preamble, inline <style> and a HMR WebSocket).
// Fonts are bundled files only: `font-src 'self'`, no `data:` and no CDN (D-26; the build never inlines fonts).

import { ATLAS_ORIGINS } from './app-scheme.ts';

/** Atlas hosts the stage reads, from the same names main routes by. */
const ATLAS_HOSTS = ATLAS_ORIGINS.join(' ');

export const PROD_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  `img-src 'self' ${ATLAS_HOSTS} data: blob:`,
  `connect-src 'self' ${ATLAS_HOSTS}`,
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

export const DEV_CSP = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  `img-src 'self' ${ATLAS_HOSTS} data: blob:`,
  `connect-src 'self' ${ATLAS_HOSTS} ws:`,
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

/** The production policy as an `app://renderer` response header; `frame-ancestors` only works in a header. */
export const APP_CSP_HEADER = `${PROD_CSP}; frame-ancestors 'none'`;
