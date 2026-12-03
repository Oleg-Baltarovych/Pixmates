// Links the chat and settings may open in the browser (plan M2-18, M2-22; rules/security.md). Shared so the chat page
// can show only openable links as links (M2-22: anything else stays text) while main stays the one that decides:
// `app:open-link` checks the sender, the rate and the `https:` contract, then `main/app/external.ts` parses the value
// again here (the page's check is not trusted) and opens only the re-serialised `href`, never the raw string.

/**
 * Hosts a link may open (plan M2 Design → Main): the provider pages the settings and the replies point to — the
 * Anthropic console docs and billing (`platform.claude.com`) and Ollama's model library (`ollama.com`).
 */
export const EXTERNAL_HOSTS: ReadonlySet<string> = new Set(['platform.claude.com', 'ollama.com']);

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
};

/**
 * The URL to open (`url.href`), or undefined when it may not be opened: `https:` only, no username or password, an
 * exact host from `EXTERNAL_HOSTS` (no subdomains, no suffix match), the default port. Never throws.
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
  if (!EXTERNAL_HOSTS.has(url.hostname)) return undefined;
  return url.href;
}
