// The local server's request guard (ADR 018 §4). The order is fixed: method + path → exact `Host` → any `Origin` →
// Bearer token → `Content-Type` → the declared body size against the route's cap → the route's rate. No socket here:
// `server.ts` feeds it the request line and headers, so it is unit-testable on plain values. A chunked body (no
// `Content-Length`) is capped again while it is read (`server.ts`), with the same per-route outcome.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { RateLimit } from '../../content/dev.ts';
import type { TokenVia } from '../../shared/claude-code.ts';
import { RateGate } from '../../shared/rate-gate.ts';

/** What the guard reads from one request (raw header values; `undefined` = header absent). */
export interface GuardInput {
  readonly method: string;
  /** The request path without the query string. */
  readonly path: string;
  readonly host: string | undefined;
  readonly origin: string | undefined;
  readonly authorization: string | undefined;
  readonly contentType: string | undefined;
  /** The declared body length; null = none declared (chunked or no body). */
  readonly contentLength: number | null;
  /** Clock (ms) for the rate buckets. */
  readonly now: number;
}

/** A token bucket one or more routes spend from (the hook paths split into a lifecycle and an activity bucket, ADR 018 §4). */
export interface RateBucket {
  /** Whether a request at `now` (ms) fits the rate; a passing request spends from the bucket. */
  take(now: number): boolean;
}

const SECONDS_PER_MINUTE = 60;

/** A bucket of `burst` back to back and `perMin` on average (`RateGate`, the shared cell rate). */
export function rateBucket(limit: RateLimit): RateBucket {
  const gate = new RateGate(limit.perMin / SECONDS_PER_MINUTE, limit.burst);
  return { take: (now) => gate.pass(now) };
}

/**
 * A served path and the one method it accepts. `hook`: a body over `bodyMax` is drained up to `drainMax` and still
 * served (the event without fields), over the rate it is drained and dropped with `204`. `web`: over `bodyMax` → `413`,
 * over the rate → `429`.
 */
export type GuardRoute = {
  readonly path: string;
  readonly method: 'POST';
  readonly bodyMax: number;
  readonly rate: RateBucket;
} & ({ readonly kind: 'hook'; readonly drainMax: number } | { readonly kind: 'web' });

export type RejectStatus = 401 | 403 | 404 | 405 | 413 | 415 | 429;

/**
 * `serve` / `drop` name the matched route (`drop`: a hook over the rate, answered `204` and never produced); `reject`
 * carries the status the server answers (empty body); `close`: a hook that declares more than its drain cap, whose
 * connection is destroyed unanswered.
 */
export type GuardResult<R extends GuardRoute = GuardRoute> =
  /** `via`: which accepted token matched (status only: both grant the same access, ADR 021 §2). */
  | { readonly kind: 'serve'; readonly route: R; readonly via: TokenVia }
  | { readonly kind: 'drop'; readonly route: R }
  | { readonly kind: 'reject'; readonly status: RejectStatus }
  | { readonly kind: 'close'; readonly route: R };

/**
 * One credential the listener accepts (ADR 021 §2): the stored `devToken` (`manual`, the M4 config) or the per-start
 * plugin token (`plugin`, the connection file).
 */
export interface AcceptedToken {
  readonly token: string;
  readonly via: TokenVia;
}

/** The guard for one listener: the routes, the bound port (for the exact `Host`) and the token source. */
export interface Guard<R extends GuardRoute = GuardRoute> {
  check(input: GuardInput): GuardResult<R>;
}

const sha256 = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest();

const BEARER = 'Bearer ';
const JSON_TYPE = 'application/json';

/** `application/json`, any case, with or without parameters (`; charset=utf-8`). */
function isJson(contentType: string | undefined): boolean {
  const essence = contentType?.split(';', 1)[0]?.trim().toLowerCase();
  return essence === JSON_TYPE;
}

/**
 * Which accepted token `presented` is, or null. The presented token is hashed once and its SHA-256 digest compared with
 * every accepted token's digest by `timingSafeEqual`, all of them, with no exit on a match: neither the token lengths,
 * their content nor which one matched (its position) leaks through timing. Only the list's length (1 or 2, not secret)
 * changes the work.
 */
function matchToken(presented: string, accepted: readonly AcceptedToken[]): TokenVia | null {
  const digest = sha256(presented);
  let matched: TokenVia | null = null;
  for (const { token, via } of accepted) {
    const equal = timingSafeEqual(digest, sha256(token));
    if (equal && matched === null) matched = via;
  }
  return matched;
}

/**
 * Builds the guard. `tokens` is read per request, so a rotated token applies at once; an empty list = none (every
 * request is `401`).
 */
export function createGuard<R extends GuardRoute>({
  routes,
  port,
  tokens,
}: {
  readonly routes: () => readonly R[];
  readonly port: number;
  readonly tokens: () => readonly AcceptedToken[];
}): Guard<R> {
  const expectedHost = `127.0.0.1:${String(port)}`;
  const reject = (status: RejectStatus): GuardResult<R> => ({ kind: 'reject', status });
  return {
    check({ method, path, host, origin, authorization, contentType, contentLength, now }) {
      const route = routes().find((r) => r.path === path);
      if (route === undefined) return reject(404);
      if (method !== route.method) return reject(405);
      if (host !== expectedHost) return reject(403);
      // Claude Code sends no Origin; every browser fetch does (DNS rebinding, cross-site POST). Any value is refused.
      if (origin !== undefined) return reject(403);
      if (authorization?.startsWith(BEARER) !== true) return reject(401);
      const via = matchToken(authorization.slice(BEARER.length), tokens());
      if (via === null) return reject(401);
      if (!isJson(contentType)) return reject(415);
      if (contentLength !== null && contentLength > route.bodyMax) {
        if (route.kind === 'web') return reject(413);
        if (contentLength > route.drainMax) return { kind: 'close', route };
      }
      if (!route.rate.take(now)) return route.kind === 'hook' ? { kind: 'drop', route } : reject(429);
      return { kind: 'serve', route, via };
    },
  };
}
