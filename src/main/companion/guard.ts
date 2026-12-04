// The local server's request guard (ADR 018 §4). The order is fixed: method + path → exact `Host` → any `Origin` →
// Bearer token. M4-01 spike: these four rungs; M4-09 adds `Content-Type` (415), the body cap per route and the rate.
// No socket here: `server.ts` feeds it the request line and headers, so it is unit-testable on plain values.
import { createHash, timingSafeEqual } from 'node:crypto';

/** What the guard reads from one request (raw header values; `undefined` = header absent). */
export interface GuardInput {
  readonly method: string;
  /** The request path without the query string. */
  readonly path: string;
  readonly host: string | undefined;
  readonly origin: string | undefined;
  readonly authorization: string | undefined;
}

/** A served path and the one method it accepts. */
export interface GuardRoute {
  readonly path: string;
  readonly method: 'POST';
}

/** `ok` names the matched route; a rejection carries the status the server answers (empty body). */
export type GuardResult<R extends GuardRoute = GuardRoute> =
  { readonly ok: true; readonly route: R } | { readonly ok: false; readonly status: 401 | 403 | 404 | 405 };

/** The guard for one listener: the routes, the bound port (for the exact `Host`) and the token. */
export interface Guard<R extends GuardRoute = GuardRoute> {
  check(input: GuardInput): GuardResult<R>;
}

const sha256 = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest();

const BEARER = 'Bearer ';

/**
 * Builds the guard. The token is kept only as its SHA-256 digest; a presented token is hashed too and the digests are
 * compared with `timingSafeEqual`, so neither the token length nor its content leaks through timing.
 */
export function createGuard<R extends GuardRoute>({
  routes,
  port,
  token,
}: {
  readonly routes: readonly R[];
  readonly port: number;
  readonly token: string;
}): Guard<R> {
  const expectedHost = `127.0.0.1:${String(port)}`;
  const tokenDigest = sha256(token);
  return {
    check({ method, path, host, origin, authorization }) {
      const route = routes.find((r) => r.path === path);
      if (route === undefined) return { ok: false, status: 404 };
      if (method !== route.method) return { ok: false, status: 405 };
      if (host !== expectedHost) return { ok: false, status: 403 };
      // Claude Code sends no Origin; every browser fetch does (DNS rebinding, cross-site POST). Any value is refused.
      if (origin !== undefined) return { ok: false, status: 403 };
      if (authorization?.startsWith(BEARER) !== true) return { ok: false, status: 401 };
      const presented = sha256(authorization.slice(BEARER.length));
      if (!timingSafeEqual(presented, tokenDigest)) return { ok: false, status: 401 };
      return { ok: true, route };
    },
  };
}
