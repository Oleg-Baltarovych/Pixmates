// The dev companion listener's lifecycle (ADR 018 §1, §5): it runs only while hooks or MCP is enabled in settings.
// The port is chosen once, by binding port 0 at the first enable, and stored in `dev.port`; a later start binds the
// stored port and, when that bind fails (`EADDRINUSE`: another socket holds it), reports `port-busy` until the user
// picks «new port», which also rotates the token (the old one may have leaked with the old port; the configs must be
// copied again either way). The token comes from `secrets.ts`; without `safeStorage` (or with a locked secrets file)
// the listener never starts (`no-secrets`).
// Calls are serialized, so a toggle during a start never leaves two listeners. M4-16 drives it from the settings IPC.
import { LOCAL_SERVER_CLOSE_MAX_MS, type LocalServerLimits } from '../../content/dev.ts';
import { settledWithin } from '../app/lifecycle.ts';
import type { SecretsStore } from '../storage/secrets.ts';
import type { SettingsStore } from '../storage/settings.ts';
import { type HookRoute, type LocalServer, startLocalServer, type WebRoute } from './server.ts';

export type CompanionStatus =
  | { readonly kind: 'off' }
  | { readonly kind: 'listening'; readonly port: number }
  /** The stored port could not be bound: «new port» picks another (the configs must be copied again). */
  | { readonly kind: 'port-busy' }
  /** No token: `safeStorage` cannot encrypt, the secrets file is locked or the token could not be saved. */
  | { readonly kind: 'no-secrets' };

/** «Rotate token»: the token itself never leaves main through this result (it would reach IPC, ADR 018 §5). */
export type RotateResult =
  { readonly ok: true } | { readonly ok: false; readonly code: 'no-secrets' | 'locked' | 'write-failed' };

export interface CompanionServer {
  status(): CompanionStatus;
  /** Starts, stops or re-routes the listener to match `dev.hooks` / `dev.mcp` now (a route switch keeps the port). */
  sync(): Promise<CompanionStatus>;
  /**
   * Stops the listener, forgets the stored port and rotates the token; when enabled, binds a fresh port (0) and stores
   * it. A failed rotation binds nothing: `no-secrets` while enabled (`off` otherwise).
   */
  newPort(): Promise<CompanionStatus>;
  /**
   * Replaces the stored token (queued after any start / stop in flight); a running listener accepts only the new one
   * from the next request.
   */
  rotateToken(): Promise<RotateResult>;
  /** Quit: closes the listener and its connections; later calls do nothing. */
  close(): Promise<void>;
  /**
   * The live config while listening (the port and the token the listener checks), for main's clipboard writer only
   * (`dev:copy`, M4-16): never for IPC. Null otherwise.
   */
  config(): { readonly port: number; readonly token: string } | null;
  /**
   * Grows whenever copied configs went stale: the stored token was replaced (unreadable), rotated, or «new port» ran.
   * `dev:get.copyAgain` compares it with the value at the last copy.
   */
  configEpoch(): number;
}

export interface CompanionOptions {
  readonly settings: Pick<SettingsStore, 'get' | 'set'>;
  readonly secrets: Pick<SecretsStore, 'getOrCreateDevToken' | 'rotateDevToken'>;
  readonly hookRoutes: readonly HookRoute[];
  readonly mcpRoute: WebRoute;
  readonly limits: LocalServerLimits;
  readonly now: () => number;
  /** Fixed text, route + status and error codes only. */
  readonly log: (line: string) => void;
}

/** A listen error's code (`EADDRINUSE`, `EACCES` for a reserved range, …), never its message. */
const codeOf = (error: unknown): string =>
  error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'unknown';

export function createCompanionServer({
  settings,
  secrets,
  hookRoutes,
  mcpRoute,
  limits,
  now,
  log,
}: CompanionOptions): CompanionServer {
  let status: CompanionStatus = { kind: 'off' };
  let server: LocalServer | undefined;
  let token: string | null = null;
  let routes: readonly (HookRoute | WebRoute)[] = [];
  let closed = false;
  let epoch = 0;
  let queue: Promise<unknown> = Promise.resolve();

  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run);
    queue = next.catch(() => undefined);
    return next;
  };

  /**
   * Bounded (M4-25 finding 5): the listener stops accepting at once, but its `close` also waits for in-flight handlers;
   * one that never settles must not hold the serialized queue (every later toggle, «new port», the quit) or leave the
   * status claiming a listener that is gone. Past the bound the handler is left to end on its own.
   */
  const stop = async (): Promise<void> => {
    const running = server;
    server = undefined;
    token = null;
    if (running === undefined) return;
    if ((await settledWithin(running.close(), LOCAL_SERVER_CLOSE_MAX_MS)) === 'timed-out') {
      log('[companion] close timed out');
    }
  };

  const setPort = (port: number | null): void => {
    settings.set({ dev: { ...settings.get().dev, port } });
  };

  const apply = async (): Promise<CompanionStatus> => {
    const { dev } = settings.get();
    routes = [...(dev.hooks ? hookRoutes : []), ...(dev.mcp ? [mcpRoute] : [])];
    if (closed || routes.length === 0) {
      await stop();
      status = { kind: 'off' };
      return status;
    }
    // Already up: the new route list applies from the next request, on the same port.
    if (server !== undefined) return status;
    const read = await secrets.getOrCreateDevToken();
    if (!read.ok) {
      log(`[companion] not started: no token (${read.code})`);
      status = { kind: 'no-secrets' };
      return status;
    }
    if (read.replaced) {
      log('[companion] token replaced: copy the configs again');
      epoch += 1;
    }
    token = read.token;
    try {
      server = await startLocalServer({
        port: dev.port ?? 0,
        tokens: () => (token === null ? [] : [{ token, via: 'manual' }]),
        routes: () => routes,
        limits,
        now,
        log,
      });
    } catch (error) {
      log(`[companion] port busy (${codeOf(error)})`);
      token = null;
      status = { kind: 'port-busy' };
      return status;
    }
    if (dev.port === null) setPort(server.port);
    status = { kind: 'listening', port: server.port };
    return status;
  };

  return {
    status: () => status,
    sync: () => serial(apply),
    newPort: () =>
      serial(async () => {
        await stop();
        if (closed) return apply();
        setPort(null);
        const rotated = await secrets.rotateDevToken();
        if (!rotated.ok) {
          log(`[companion] new port: token not rotated (${rotated.code})`);
          const { dev } = settings.get();
          status = dev.hooks || dev.mcp ? { kind: 'no-secrets' } : { kind: 'off' };
          return status;
        }
        epoch += 1;
        // `apply` reads the rotated token back from the store.
        return apply();
      }),
    rotateToken: () =>
      serial(async (): Promise<RotateResult> => {
        const rotated = await secrets.rotateDevToken();
        if (!rotated.ok) return { ok: false, code: rotated.code };
        epoch += 1;
        // Held only while a listener is up; otherwise the next start reads the stored one.
        if (token !== null) token = rotated.token;
        return { ok: true };
      }),
    close: () =>
      serial(async () => {
        closed = true;
        await stop();
        status = { kind: 'off' };
      }),
    config: () => (status.kind === 'listening' && token !== null ? { port: status.port, token } : null),
    configEpoch: () => epoch,
  };
}
