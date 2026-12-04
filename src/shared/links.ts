// Links the chat and settings may open in the browser (plan M2-18, M2-22; rules/security.md). Shared so the chat page
// can show only openable links as links (M2-22: anything else stays text) while main stays the one that decides:
// `app:open-link` checks the sender, the rate and the `https:` contract, then `main/app/external.ts` parses the value
// again here (the page's check is not trusted) and opens only the re-serialised `href`, never the raw string.

/**
 * Links that may open (plan M2 Design → Main; M2-29 review: per host, only the paths the app itself points to): the
 * Anthropic billing page the settings link to (`platform.claude.com`) and Ollama's model library and download pages
 * (`ollama.com`). A prefix matches itself or itself + `/…` (`/library` opens `/library/qwen3`, never `/library-x`), so a
 * model-written link to any other page of an allowed host (a login, a redirect) stays text.
 */
export const EXTERNAL_LINKS: ReadonlyMap<string, readonly string[]> = new Map([
  ['platform.claude.com', ['/settings/billing']],
  ['ollama.com', ['/library', '/download']],
]);

/**
 * The slice of the WHATWG `URL` global used below. It exists in every runtime that loads shared (Node main, Chromium
 * renderers), but the core project typechecks shared with lib ES2023 and no DOM / Node types.
 */
declare const URL: new (input: string) => {
  readonly href: string;
  readonly protocol: string;
  readonly hostname: string;
  readonly username: string;
  readonly password: string;
  readonly port: string;
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
};

/**
 * The URL to open (`url.href`), or undefined when it may not be opened: `https:` only, no username or password, an
 * exact host from `EXTERNAL_LINKS` (no subdomains, no suffix match), the default port, a path under one of that host's
 * prefixes (after the parser resolved `..` and `%2e` segments), no query and no fragment (nothing a redirect could
 * read). Never throws.
 */
export function externalUrl(raw: string): string | undefined {
  let url: InstanceType<typeof URL>;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:') return undefined;
  if (url.username !== '' || url.password !== '') return undefined;
  if (url.port !== '') return undefined;
  if (url.search !== '' || url.hash !== '') return undefined;
  const prefixes = EXTERNAL_LINKS.get(url.hostname);
  if (prefixes === undefined) return undefined;
  if (!prefixes.some((prefix) => url.pathname === prefix || url.pathname.startsWith(`${prefix}/`))) return undefined;
  return url.href;
}
