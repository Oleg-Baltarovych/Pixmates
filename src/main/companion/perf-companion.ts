// `--perf-dev-companion` (M4-01 spike, M4-23 `pnpm perf --dev`): the packaged app starts the loopback listener with the
// 9 hook routes and the `/mcp` route; `PERF_DEV_HOOK_BURST_MS` after it listens it POSTs one hook burst to itself (one
// Claude Code session, all 9 events, through the real routes and slots to `onSignal`, i.e. the stage), and
// `PERF_DEV_MCP_CALL_MS` after it listens it makes one MCP call (legacy `initialize` + `tools/list`), which loads the
// SDK chunk without a side effect (no signal, no handoff taken). So the memory of «listening», «after the hook burst»
// and «after the first MCP call» can be measured on the real build. A production switch honoured only with a temp
// profile (like the AI perf switches, rules/security.md; gate: `perf-switch.ts`); the token is random per run, in
// memory only, never logged. The self calls use `node:http` (already loaded by the listener), not `fetch`, so the
// client side adds no module. `perfCiWatch` (with `--perf-dev-ci-repo=`) picks a repo and turns the real watcher on,
// over `perfDevSettings`: the watcher's `dev.repo` / `dev.ci` live in memory only, never in the settings file (M4-24).
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { LOCAL_SERVER, PERF_DEV_HOOK_BURST_MS, PERF_DEV_MCP_CALL_MS } from '../../content/dev.ts';
import type { DevSignal } from '../../core/dev/signals.ts';
import type { Settings, SettingsStore } from '../storage/settings.ts';
import type { GitCi } from './git-ci.ts';
import { createHookSink } from './hook-signals.ts';
import { createHookRoutes } from './hooks-route.ts';
import { mcpRoute } from './mcp-route.ts';
import { NO_HANDOFFS } from './mcp-tools.ts';
import { createPendingQuotes } from './pending-quotes.ts';
import { PERF_DEV_LOG } from './perf-switch.ts';
import { type LocalServer, startLocalServer } from './server.ts';

/** The legacy (2025) handshake: one request answered as one SSE event (M4-00). */
const MCP_CALLS = [
  {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'pixmates-perf', version: '1' } },
  },
  { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
] as const;

/** One Claude Code turn with helpers, a tool failure and a permission prompt: every hook route once, one session. */
export const PERF_HOOK_BURST = [
  { path: '/hook/session-start', body: { hook_event_name: 'SessionStart', source: 'startup' } },
  { path: '/hook/subagent-start', body: { hook_event_name: 'SubagentStart', agent_type: 'Explore' } },
  {
    path: '/hook/post-tool-use-failure',
    body: { hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', is_interrupt: false },
  },
  { path: '/hook/subagent-stop', body: { hook_event_name: 'SubagentStop', agent_type: 'Explore' } },
  { path: '/hook/permission-request', body: { hook_event_name: 'PermissionRequest', tool_name: 'Bash' } },
  { path: '/hook/notification', body: { hook_event_name: 'Notification', notification_type: 'permission_prompt' } },
  { path: '/hook/stop-failure', body: { hook_event_name: 'StopFailure', error: 'rate_limit' } },
  { path: '/hook/stop', body: { hook_event_name: 'Stop' } },
  { path: '/hook/session-end', body: { hook_event_name: 'SessionEnd', reason: 'other' } },
] as const;

/** The status every served hook call answers (an empty 204, ADR 018 §2) and every MCP call of the handshake. */
const HOOK_OK = 204;
const MCP_OK = 200;

function post(port: number, token: string, path: string, body: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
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

/** When the burst and the MCP call run after the listener is up, ms (tests shorten them). */
export interface PerfDevTiming {
  readonly burstMs: number;
  readonly mcpMs: number;
}

/**
 * Starts the listener and arms the hook burst and the one MCP call; `dispose` clears the timers and closes the
 * listener. Logs `PERF_DEV_LOG` lines (fixed text) plus one detail line per call set (statuses and ms only).
 */
export function startPerfDevCompanion({
  now,
  log,
  onSignal,
  timing = { burstMs: PERF_DEV_HOOK_BURST_MS, mcpMs: PERF_DEV_MCP_CALL_MS },
}: {
  readonly now: () => number;
  readonly log: (line: string) => void;
  /** An agent signal of the burst (the stage's `devEvent`, as the real hook routes). */
  readonly onSignal: (signal: DevSignal) => void;
  readonly timing?: PerfDevTiming;
}): { dispose(): Promise<void> } {
  const token = randomBytes(32).toString('base64url');
  const session = randomBytes(16).toString('hex');
  let server: LocalServer | undefined;
  const timers: NodeJS.Timeout[] = [];
  let disposed = false;
  // Only `tools/list` is called: the MCP tool callbacks never run.
  const routes = [
    ...createHookRoutes(createHookSink({ now, onSignal })),
    mcpRoute({
      now,
      wallNow: Date.now,
      signal: () => undefined,
      quotes: createPendingQuotes(),
      handoffs: NO_HANDOFFS,
      log,
    }),
  ];
  /** Posts the calls in order; logs the detail line, then `done` when every status is `ok`, else `failed`. */
  const callSet = (
    name: string,
    port: number,
    calls: readonly { readonly path: string; readonly body: string }[],
    ok: number,
    done: string,
    failed: string,
  ): void => {
    const t0 = now();
    void (async () => {
      const statuses: number[] = [];
      for (const call of calls) statuses.push(await post(port, token, call.path, call.body));
      log(`[companion] perf: ${name} ${statuses.join(' ')} in ${String(Math.round(now() - t0))} ms`);
      log(statuses.every((s) => s === ok) ? done : failed);
    })().catch(() => {
      log(failed);
    });
  };
  const started = startLocalServer({
    port: 0,
    // One per-run token; the via it reports is status only and nothing here reads it.
    tokens: () => [{ token, via: 'manual' }],
    routes: () => routes,
    limits: LOCAL_SERVER,
    now,
    log,
  }).then(
    (listening) => {
      server = listening;
      if (disposed) return;
      log(PERF_DEV_LOG.listening);
      const burst = PERF_HOOK_BURST.map((call) => ({
        path: call.path,
        body: JSON.stringify({ ...call.body, session_id: session }),
      }));
      const mcp = MCP_CALLS.map((call) => ({ path: '/mcp', body: JSON.stringify(call) }));
      timers.push(
        setTimeout(() => {
          callSet('hook burst', listening.port, burst, HOOK_OK, PERF_DEV_LOG.burst, PERF_DEV_LOG.burstFailed);
        }, timing.burstMs),
        setTimeout(() => {
          callSet('first MCP call', listening.port, mcp, MCP_OK, PERF_DEV_LOG.mcp, PERF_DEV_LOG.mcpFailed);
        }, timing.mcpMs),
      );
    },
    () => {
      log(PERF_DEV_LOG.listenFailed);
    },
  );
  return {
    async dispose() {
      disposed = true;
      for (const timer of timers) clearTimeout(timer);
      await started;
      await server?.close();
    },
  };
}

/** The settings a perf CI watch runs on: the store read through, every write kept in memory (`memoryOnly`). */
export interface PerfDevSettings extends Pick<SettingsStore, 'get' | 'set'> {
  readonly memoryOnly: true;
}

/**
 * `--perf-dev-ci-repo=` (M4-24 security review): the watcher and `perfCiWatch` get this view instead of the store, so a
 * perf run's repo pick and `dev.ci` never reach the settings file, whatever profile it runs on. Reads go to `base`
 * with the last written `dev` over them; any write is kept in memory (the watcher writes only `dev`).
 */
export function perfDevSettings(base: Pick<SettingsStore, 'get'>): PerfDevSettings {
  let dev: Settings['dev'] | null = null;
  return {
    memoryOnly: true,
    get() {
      const current = base.get();
      return dev === null ? current : { ...current, dev };
    },
    set(change) {
      if (change.dev !== undefined) dev = change.dev;
    },
  };
}

/**
 * `--perf-dev-ci-repo=<path>`: picks the folder like the settings (`pickRepo`: repo guard, `origin`, `gh repo view`),
 * then turns `dev.ci` on in `perfDevSettings` (memory only) so the real watcher polls. Logs `ciWatching`, or
 * `ciFailed` plus the pick's code (a fixed enum). After a quit (`closed`) it writes, syncs and logs nothing. Never
 * rejects (the caller keeps the promise).
 */
export async function perfCiWatch(
  path: string,
  {
    gitCi,
    settings,
    closed,
    log,
  }: {
    readonly gitCi: Pick<GitCi, 'pickRepo' | 'sync'> | undefined;
    readonly settings: PerfDevSettings;
    readonly closed: () => boolean;
    readonly log: (line: string) => void;
  },
): Promise<void> {
  if (gitCi === undefined) {
    log(`${PERF_DEV_LOG.ciFailed}: no runner`);
    return;
  }
  const picked = await gitCi.pickRepo(path).catch(() => ({ ok: false, code: 'failed' }) as const);
  if (closed()) return;
  if (!picked.ok) {
    log(`${PERF_DEV_LOG.ciFailed}: ${picked.code}`);
    return;
  }
  try {
    settings.set({ dev: { ...settings.get().dev, ci: true } });
    gitCi.sync();
  } catch {
    log(`${PERF_DEV_LOG.ciFailed}: failed`);
    return;
  }
  log(PERF_DEV_LOG.ciWatching);
}
