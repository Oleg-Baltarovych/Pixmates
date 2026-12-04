// Links the chat and settings may open in the browser (plan M2-18, M2-17 review; rules/security.md): `app:open-link`
// has already checked the sender, the rate and that the value parses as an `https:` URL ≤ `LIMITS.linkMax`. Here the
// value is parsed again on its own (the contract's check is not trusted as the last word): `https:` only, no username
// or password, an exact host from `EXTERNAL_LINKS` (no subdomains, no suffix match), the default port, one of that
// host's path prefixes, no query or fragment (M2-29 review) — `externalUrl`
// in `shared/links.ts`, which the chat page also uses to show only openable links as links. Only the re-serialised
// `url.href` reaches `shell.openExternal`, never the raw string.

import { externalUrl } from '../../shared/links.ts';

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
