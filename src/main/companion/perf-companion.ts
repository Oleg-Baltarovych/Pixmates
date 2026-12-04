// `--perf-dev-companion` (M4-01 spike; M4-23 grows it into `pnpm perf --dev` with a hook burst): the packaged app
// starts the loopback listener with the `/mcp` route and, after `PERF_DEV_MCP_CALL_MS`, makes one MCP call to itself
// (legacy `initialize` + `tools/call`), which loads the SDK chunk. So the memory of «listening» and «after the first
// MCP call» can be measured on the real build. A production switch honoured only with a temp profile (like the AI
// perf switches, rules/security.md); the token is random per run, in memory only, and never logged.
// The self call uses `node:http` (already loaded by the listener), not `fetch`, so the client side adds no module.
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { createMcpRoute } from './mcp-route.ts';
import { type LocalServer, startLocalServer } from './server.ts';

/** When the one self call runs after the listener is up, ms: room for a «listening only» window before it. */
export const PERF_DEV_MCP_CALL_MS = 90_000;

/** Logged once when the switch is given without `--user-data-dir` (fixed text, nothing from argv). */
export const PERF_DEV_IGNORED = '[companion] perf switch ignored: no --user-data-dir';

/** `--perf-dev-companion` (exact switch, no value) given to the app. */
export const perfDevCompanionArg = (argv: readonly string[]): boolean => argv.includes('--perf-dev-companion');

/** The legacy (2025) handshake: one request answered as one SSE event (M4-00). */
const CALLS = [
  {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'pixmates-perf', version: '1' } },
  },
  { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ping', arguments: {} } },
] as const;

function post(port: number, token: string, body: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => {
          resolve(res.statusCode ?? 0);
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

/** Starts the listener and arms the one self call; `dispose` clears the timer and closes the listener. */
export function startPerfDevCompanion({
  now,
  log,
}: {
  readonly now: () => number;
  readonly log: (line: string) => void;
}): { dispose(): Promise<void> } {
  const token = randomBytes(32).toString('base64url');
  let server: LocalServer | undefined;
  let timer: NodeJS.Timeout | undefined;
  let disposed = false;
  const started = startLocalServer({
    port: 0,
    token,
    routes: [{ path: '/mcp', method: 'POST', handle: createMcpRoute() }],
    log,
  }).then(
    (listening) => {
      server = listening;
      if (disposed) return;
      log('[companion] perf: listening');
      timer = setTimeout(() => {
        const t0 = now();
        void (async () => {
          const statuses: number[] = [];
          for (const call of CALLS) statuses.push(await post(listening.port, token, JSON.stringify(call)));
          log(`[companion] perf: first MCP call ${statuses.join(' ')} in ${String(Math.round(now() - t0))} ms`);
        })().catch(() => {
          log('[companion] perf: first MCP call failed');
        });
      }, PERF_DEV_MCP_CALL_MS);
    },
    () => {
      log('[companion] perf: listen failed');
    },
  );
  return {
    async dispose() {
      disposed = true;
      clearTimeout(timer);
      await started;
      await server?.close();
    },
  };
}
