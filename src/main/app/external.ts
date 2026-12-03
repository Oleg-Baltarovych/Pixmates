// Links the chat and settings may open in the browser (plan M2-18, M2-17 review; rules/security.md): `app:open-link`
// has already checked the sender, the rate and that the value parses as an `https:` URL ≤ `LIMITS.linkMax`. Here the
// value is parsed again on its own (the contract's check is not trusted as the last word): `https:` only, no username
// or password, an exact host from `EXTERNAL_HOSTS` (no subdomains, no suffix match), the default port. Only the
// re-serialised `url.href` reaches `shell.openExternal`, never the raw string.

/**
 * Hosts a link may open (plan M2 Design → Main): the provider pages the settings and the replies point to — the
 * Anthropic console docs and billing (`platform.claude.com`) and Ollama's model library (`ollama.com`).
 */
export const EXTERNAL_HOSTS: ReadonlySet<string> = new Set(['platform.claude.com', 'ollama.com']);

/** The URL to open (`url.href`), or undefined when it may not be opened. Never throws. */
export function externalUrl(raw: string): string | undefined {
  let url: URL;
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

export interface ExternalOpenerDeps {
  /** `shell.openExternal`. */
  readonly openExternal: (url: string) => Promise<void>;
  readonly log: (line: string) => void;
}

/** The opener `registerOpenLinkIpc` gets: allow-listed links open, anything else is refused with one log line. */
export function createExternalOpener({ openExternal, log }: ExternalOpenerDeps): (raw: string) => void {
  return (raw) => {
    const href = externalUrl(raw);
    if (href === undefined) {
      // No URL in the log: a link from a reply is model text.
      log('[app] link refused: not on the allow-list');
      return;
    }
    openExternal(href).catch((error: unknown) => {
      log(`[app] link not opened: ${error instanceof Error ? error.name : 'unknown'}`);
    });
  };
}
