// The dev companion's one loopback listener (ADR 018 §1). Binds `127.0.0.1` only, guards every request (`guard.ts`)
// before reading its body, and hands a guarded request to its route as a web `Request` (`bridge.ts`).
// M4-01 spike: port 0 (OS-chosen) and the `/mcp` route; M4-09 adds the stored port / `port-busy`, the server limits
// (`LOCAL_SERVER`), `Content-Type`, body caps and rates; M4-10 the hook routes.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { sendWebResponse, toWebRequest } from './bridge.ts';
import { createGuard, type GuardRoute } from './guard.ts';

/** Never `0.0.0.0` or `localhost` (rules/dev.md). */
const LOOPBACK = '127.0.0.1';

/** A served path and its handler. */
export interface Route extends GuardRoute {
  readonly handle: (request: Request) => Promise<Response>;
}

export interface LocalServer {
  readonly port: number;
  /** Stops listening and drops open connections; resolves once the listener is closed. */
  close(): Promise<void>;
}

const header = (req: IncomingMessage, name: string): string | undefined => {
  const value = req.headers[name];
  return Array.isArray(value) ? value.join(',') : value;
};

/**
 * An empty answer, and the connection ends with it (every rejection; the body is never read). Kept alive, Node would
 * drain a chunked body that never ends until `requestTimeout` (with `Connection: close` alone it still waits for the
 * body's end), so the socket is destroyed once the answer is flushed.
 */
function reject(req: IncomingMessage, res: ServerResponse, status: number): void {
  // Taken now: Node detaches the socket from the response once it is finished.
  const { socket } = req;
  res.once('finish', () => {
    socket.destroy();
  });
  res.writeHead(status, { 'Content-Length': '0', Connection: 'close' });
  res.end();
}

/**
 * Starts the listener on `127.0.0.1:<port>` (`0` = any free port). `log` gets route + status only (rejections and
 * failures), never headers, the token or body text (ADR 018 §4).
 */
export async function startLocalServer({
  port,
  token,
  routes,
  log,
}: {
  readonly port: number;
  readonly token: string;
  readonly routes: readonly Route[];
  readonly log: (line: string) => void;
}): Promise<LocalServer> {
  const server = createServer();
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
  const guard = createGuard({ routes, port: boundPort, token });
  const origin = `http://${LOOPBACK}:${String(boundPort)}`;
  // Attached right after the listen callback, before the event loop can deliver a first request: the exact `Host`
  // needs the bound port, so the guard exists only now.
  server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? '/').split('?', 1)[0] ?? '/';
    const result = guard.check({
      method: req.method ?? '',
      path,
      host: header(req, 'host'),
      origin: header(req, 'origin'),
      authorization: header(req, 'authorization'),
    });
    if (!result.ok) {
      // Only a served path is logged; any other request path is the caller's text.
      log(`[companion] ${routes.some((r) => r.path === path) ? path : '(other)'} ${String(result.status)}`);
      reject(req, res, result.status);
      return;
    }
    const { route } = result;
    // Inside the chain: a throw while building the request (an odd header or target) or a synchronous throw from the
    // handler reaches the same 500 as a rejection, instead of an uncaught exception in main and a hanging socket.
    Promise.resolve()
      .then(() => route.handle(toWebRequest(req, res, origin)))
      .then((response) => sendWebResponse(res, response))
      .catch(() => {
        log(`[companion] ${route.path} 500`);
        if (res.headersSent) res.destroy();
        else reject(req, res, 500);
      });
  });
  return {
    port: boundPort,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };
}
