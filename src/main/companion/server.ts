// The dev companion's one loopback listener (ADR 018 §1). Binds `127.0.0.1` only with the `LOCAL_SERVER` limits,
// guards every request (`guard.ts`) before reading its body, then reads the body against the route's cap:
// - a hook route (`/hook/<event>`) gets the bytes within `bodyMax`, or `oversize` after a drain up to `drainMax` (a
//   body beyond that closes the connection), and is always answered with an empty `204`;
// - a web route (`/mcp`) gets a web `Request` with the bytes (`bridge.ts`); a body over `bodyMax` is `413`, so the MCP
//   SDK never reads past our cap.
// The lifecycle (stored port, `port-busy`, token, settings) is `lifecycle.ts`.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { LOCAL_SERVER_LOG_GAP_MS, type LocalServerLimits } from '../../content/dev.ts';
import { sendWebResponse, toWebRequest } from './bridge.ts';
import type { TokenVia } from '../../shared/claude-code.ts';
import { type AcceptedToken, createGuard, type GuardRoute, type RejectStatus } from './guard.ts';

/** Never `0.0.0.0` or `localhost` (rules/dev.md). */
export const LOOPBACK = '127.0.0.1';

/** What a hook route receives: the body within its cap, or `oversize` (drained unread: the event without fields). */
export type HookBody = { readonly kind: 'body'; readonly bytes: Uint8Array } | { readonly kind: 'oversize' };

/**
 * A hook path: `receive` runs once per served request, with the credential that authenticated it (`via`, status only);
 * the answer is always an empty `204` (ADR 018 §2).
 */
export type HookRoute = Extract<GuardRoute, { readonly kind: 'hook' }> & {
  readonly receive: (body: HookBody, via: TokenVia) => void;
};
/** A path served through a web `Request` / `Response` (the MCP SDK); `via` as for a hook. */
export type WebRoute = Extract<GuardRoute, { readonly kind: 'web' }> & {
  readonly handle: (request: Request, via: TokenVia) => Promise<Response>;
};
export type Route = HookRoute | WebRoute;

export interface LocalServer {
  readonly port: number;
  /**
   * Stops listening and drops open connections; resolves once the listener is closed and every request handler that
   * already started has settled (a route may be past its body read, e.g. an MCP tool about to touch the DB).
   */
  close(): Promise<void>;
}

export interface LocalServerOptions {
  /** `0` = any free port. */
  readonly port: number;
  /**
   * Read per request: the accepted credentials (the stored token and the plugin token, ADR 021 §2); a rotated token
   * applies without a restart; an empty list = none (every request is `401`).
   */
  readonly tokens: () => readonly AcceptedToken[];
  /** Read per request: the routes the enabled features serve (a route not listed is `404`). */
  readonly routes: () => readonly Route[];
  readonly limits: LocalServerLimits;
  /** Clock (ms) for the rate buckets. */
  readonly now: () => number;
  /**
   * Gets route + status only (rejections and failures), never headers, the token or body text (ADR 018 §4).
   * Rejections and rate drops are throttled per kind (`LOCAL_SERVER_LOG_GAP_MS`).
   */
  readonly log: (line: string) => void;
}

const header = (req: IncomingMessage, name: string): string | undefined => {
  const value = req.headers[name];
  return Array.isArray(value) ? value.join(',') : value;
};

const DIGITS = /^\d+$/;

/** The declared `Content-Length` (Node's parser already refused a malformed one); null = none. */
function contentLengthOf(req: IncomingMessage): number | null {
  const value = req.headers['content-length'];
  return value !== undefined && DIGITS.test(value) ? Number(value) : null;
}

/**
 * An empty answer, and the connection ends with it (every rejection; the body is not read further). Kept alive, Node
 * would drain a chunked body that never ends until `requestTimeout` (with `Connection: close` alone it still waits for
 * the body's end), so the socket is destroyed once the answer is flushed.
 */
function reject(req: IncomingMessage, res: ServerResponse, status: RejectStatus | 500): void {
  // Taken now: Node detaches the socket from the response once it is finished.
  const { socket } = req;
  res.once('finish', () => {
    socket.destroy();
  });
  res.writeHead(status, { 'Content-Length': '0', Connection: 'close' });
  res.end();
}

type BodyRead =
  | { readonly kind: 'body'; readonly bytes: Uint8Array<ArrayBuffer> }
  /** Over `keep`: drained to its end within `drain` (hooks), or stopped at `keep` (`drain` null, web routes). */
  | { readonly kind: 'over' }
  /** Over `drain`, or the client went away before the end: the connection is destroyed unanswered. */
  | { readonly kind: 'aborted' };

/**
 * Reads the body, keeping at most `keep` bytes; past `keep` the rest is counted and discarded up to `drain`. A request
 * already destroyed (the client went away before the read began) is `aborted` at once: it would never emit again.
 */
export function readBody(req: IncomingMessage, keep: number, drain: number | null): Promise<BodyRead> {
  return new Promise((resolve) => {
    if (req.destroyed) {
      resolve({ kind: 'aborted' });
      return;
    }
    let chunks: Buffer[] = [];
    let total = 0;
    let over = false;
    const finish = (result: BodyRead): void => {
      req.off('data', onData).off('end', onEnd).off('error', onAbort).off('close', onAbort);
      chunks = [];
      resolve(result);
    };
    // No `setEncoding` is ever called on it, so a Node request stream yields Buffers (typings say `any`).
    function onData(chunk: Buffer): void {
      total += chunk.length;
      if (total <= keep) {
        chunks.push(chunk);
        return;
      }
      if (drain === null) finish({ kind: 'over' });
      else if (total > drain) finish({ kind: 'aborted' });
      else if (!over) {
        over = true;
        chunks = [];
      }
    }
    function onEnd(): void {
      finish(over ? { kind: 'over' } : { kind: 'body', bytes: new Uint8Array(Buffer.concat(chunks)) });
    }
    // `close` before `end` (which removes this listener first): the client went away mid-body.
    function onAbort(): void {
      finish({ kind: 'aborted' });
    }
    req.on('data', onData).on('end', onEnd).on('error', onAbort).on('close', onAbort);
  });
}

/** Throttled log lines: per kind (the exact line), the first at once, then a counted summary at most once per gap. */
interface LogThrottle {
  line(text: string): void;
  /** Writes the summaries still counted (the listener closes). */
  flush(): void;
}

const summary = (text: string, more: number): string => `${text} (+${String(more)} more)`;

function createLogThrottle(log: (line: string) => void, now: () => number, gapMs: number): LogThrottle {
  // Keys are fixed text (served path or `(other)` + status), so the map stays small.
  const kinds = new Map<string, { at: number; more: number }>();
  return {
    line(text) {
      const at = now();
      const kind = kinds.get(text);
      if (kind !== undefined && at - kind.at < gapMs) {
        kind.more++;
        return;
      }
      log(kind !== undefined && kind.more > 0 ? summary(text, kind.more) : text);
      kinds.set(text, { at, more: 0 });
    },
    flush() {
      for (const [text, kind] of kinds) if (kind.more > 0) log(summary(text, kind.more));
      kinds.clear();
    },
  };
}

/**
 * Starts the listener on `127.0.0.1:<port>`. Rejects with the listen error: `EADDRINUSE` when another socket holds the
 * port. `exclusive: true` only stops cluster workers sharing the handle; it does not set `SO_EXCLUSIVEADDRUSE`. By
 * hand (M4-09 review, Node 26 / Windows 11), a same-user socket with `SO_REUSEADDR` binding `127.0.0.1:<port>` while
 * this listens was refused (`WSAEACCES`), with or without `exclusive` (libuv's Windows bind, not this option).
 */
export async function startLocalServer({
  port,
  tokens,
  routes,
  limits,
  now,
  log,
}: LocalServerOptions): Promise<LocalServer> {
  const server = createServer({
    headersTimeout: limits.headersTimeoutMs,
    requestTimeout: limits.requestTimeoutMs,
    keepAliveTimeout: limits.keepAliveTimeoutMs,
    connectionsCheckingInterval: limits.checkIntervalMs,
  });
  server.maxConnections = limits.maxConnections;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: LOOPBACK, port, exclusive: true }, () => {
      server.off('error', reject);
      resolve();
    });
  });
  // A later listener error (after the listen) would otherwise be an uncaught exception in main. Fixed text only.
  server.on('error', () => {
    log('[companion] server error');
  });
  const address = server.address();
  // A TCP listen always yields an `AddressInfo`; a string would mean a pipe, which this never opens.
  if (address === null || typeof address === 'string') throw new Error('local server: no TCP address');
  const boundPort = address.port;
  const guard = createGuard({ routes, port: boundPort, tokens });
  const origin = `http://${LOOPBACK}:${String(boundPort)}`;
  const quiet = createLogThrottle(log, now, LOCAL_SERVER_LOG_GAP_MS);
  /** Request handlers that started and have not settled yet. */
  const inFlight = new Set<Promise<void>>();

  /**
   * A hook exchange: the body read against the caps, `receive` with the matched `via` (null = dropped over the rate),
   * an empty `204`.
   */
  async function serveHook(
    req: IncomingMessage,
    res: ServerResponse,
    route: HookRoute,
    receive: { readonly via: TokenVia } | null,
  ): Promise<void> {
    const read = await readBody(req, receive === null ? 0 : route.bodyMax, route.drainMax);
    if (read.kind === 'aborted') {
      log(`[companion] ${route.path} closed`);
      req.socket.destroy();
      return;
    }
    if (receive !== null)
      route.receive(read.kind === 'body' ? { kind: 'body', bytes: read.bytes } : { kind: 'oversize' }, receive.via);
    res.writeHead(204);
    res.end();
  }

  async function serveWeb(req: IncomingMessage, res: ServerResponse, route: WebRoute, via: TokenVia): Promise<void> {
    const read = await readBody(req, route.bodyMax, null);
    if (read.kind === 'aborted') {
      req.socket.destroy();
      return;
    }
    if (read.kind === 'over') {
      log(`[companion] ${route.path} 413`);
      reject(req, res, 413);
      return;
    }
    await sendWebResponse(res, await route.handle(toWebRequest(req, res, origin, read.bytes), via));
  }

  // Attached right after the listen callback, before the event loop can deliver a first request: the exact `Host`
  // needs the bound port, so the guard exists only now.
  server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? '/').split('?', 1)[0] ?? '/';
    const verdict = guard.check({
      method: req.method ?? '',
      path,
      host: header(req, 'host'),
      origin: header(req, 'origin'),
      authorization: header(req, 'authorization'),
      contentType: header(req, 'content-type'),
      contentLength: contentLengthOf(req),
      now: now(),
    });
    if (verdict.kind === 'reject') {
      // Only a served path is logged; any other request path is the caller's text.
      quiet.line(`[companion] ${routes().some((r) => r.path === path) ? path : '(other)'} ${String(verdict.status)}`);
      reject(req, res, verdict.status);
      return;
    }
    const { route } = verdict;
    if (verdict.kind === 'close') {
      log(`[companion] ${route.path} closed`);
      req.socket.destroy();
      return;
    }
    if (verdict.kind === 'drop') quiet.line(`[companion] ${route.path} 204 dropped`);
    // Inside the chain: a throw while building the request (an odd header or target) or from the route reaches the
    // same 500 as a rejection, instead of an uncaught exception in main and a hanging socket.
    const handled = Promise.resolve()
      .then(() => {
        if (verdict.kind === 'drop') {
          // The guard drops hook routes only (a web route over its rate is `429`); anything else is a bug → 500.
          if (route.kind !== 'hook') throw new Error('dropped web route');
          return serveHook(req, res, route, null);
        }
        if (route.kind === 'web') return serveWeb(req, res, route, verdict.via);
        return serveHook(req, res, route, { via: verdict.via });
      })
      .catch(() => {
        log(`[companion] ${route.path} 500`);
        if (res.headersSent) res.destroy();
        else reject(req, res, 500);
      });
    // Never rejects (caught above); `close` waits for what is still in it.
    inFlight.add(handled);
    void handled.finally(() => inFlight.delete(handled));
  });
  return {
    port: boundPort,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      });
      // The sockets are gone, so a handler still reading a body ends now; one past its read finishes its work.
      await Promise.all(inFlight);
      quiet.flush();
    },
  };
}
