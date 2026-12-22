// The dev companion listener's lifecycle (ADR 018 §1, §5; ADR 021 §2, §3): it runs only while hooks or MCP is enabled
// in settings.
// - Port: chosen once, at the first enable, and stored in `dev.port`: the preferred port (`DEV_PLUGIN_PORT`, which the
//   plugin's MCP url names) when it binds, else any free port (0). A later start binds the stored port and, when that
//   bind fails (`EADDRINUSE`: another socket holds it), reports `port-busy` until the user picks «new port», which tries
//   the preferred port again, then 0, and also rotates the token (the old one may have leaked with the old port; the
//   configs must be copied again either way). A stored port is never moved silently.
// - Tokens: the stored `devToken` (`secrets.ts`, the manual config; without `safeStorage` or with a locked secrets file
//   the listener never starts: `no-secrets`) and a plugin token minted at each listener start (memory only, ADR 021
//   §2). The listener accepts both (`via` manual / plugin). «Rotate token» rotates both.
// - `onConfig`: the plugin config (port, plugin token, features) after every change, null when nothing listens; it
//   drives the connection file (`connection-file.ts`) and is awaited. One that did not land (false) is handed again at
//   the next call, and the first call always publishes (a file left from before is unknown). A close publishes null
//   right after the listener stops accepting, before its in-flight handlers end (M4B-10 review S3).
// Calls are serialized, so a toggle during a start never leaves two listeners. M4-16 drives it from the settings IPC.
import { randomBytes } from 'node:crypto';
import { LOCAL_SERVER_CLOSE_MAX_MS, type LocalServerLimits } from '../../content/dev.ts';
import { settledWithin } from '../app/lifecycle.ts';
import type { SecretsStore } from '../storage/secrets.ts';
import type { SettingsStore } from '../storage/settings.ts';
import type { PluginConfig } from './connection-file.ts';
import type { AcceptedToken } from './guard.ts';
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
   * The plugin config while listening (the per-start plugin token), for main only: the connection file is fed through
   * `onConfig`; this serves the prompt / clipboard masks. Never for IPC. Null otherwise.
   */
  pluginConfig(): PluginConfig | null;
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
  /** Tried first at the first enable and on «new port» (`DEV_PLUGIN_PORT`); then any free port. 0 = none. */
  readonly preferredPort: number;
  /**
   * The plugin config after each change (deduplicated), null when nothing listens; awaited inside the serialized
   * calls. Resolves true once the file is as wanted; false = hand it again at the next call. Must not throw.
   */
  readonly onConfig: (config: PluginConfig | null) => boolean | Promise<boolean>;
  readonly now: () => number;
  /** Fixed text, route + status and error codes only. */
  readonly log: (line: string) => void;
}

/** A listen error's code (`EADDRINUSE`, `EACCES` for a reserved range, …), never its message. */
const codeOf = (error: unknown): string =>
  error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'unknown';

/** Random bytes in a plugin token: 43 base64url characters, like the stored token (`PLUGIN_TOKEN_PATTERN`). */
const PLUGIN_TOKEN_BYTES = 32;
const mintPluginToken = (): string => randomBytes(PLUGIN_TOKEN_BYTES).toString('base64url');

const sameConfig = (a: PluginConfig | null, b: PluginConfig | null): boolean =>
  a === b ||
  (a !== null && b !== null && a.port === b.port && a.token === b.token && a.hooks === b.hooks && a.mcp === b.mcp);

export function createCompanionServer({
  settings,
  secrets,
  hookRoutes,
  mcpRoute,
  limits,
  preferredPort,
  onConfig,
  now,
  log,
}: CompanionOptions): CompanionServer {
  let status: CompanionStatus = { kind: 'off' };
  let server: LocalServer | undefined;
  /** The stored token and the plugin token while a listener is up; both null otherwise. */
  let token: string | null = null;
  let pluginToken: string | null = null;
  let routes: readonly (HookRoute | WebRoute)[] = [];
  /** The features the running listener serves (what the connection file says). */
  let features = { hooks: false, mcp: false };
  let closed = false;
  let epoch = 0;
  let published: PluginConfig | null = null;
  /** Whether `onConfig` took the last config; false at first, so the first call always publishes. */
  let landed = false;
  let queue: Promise<unknown> = Promise.resolve();

  const accepted = (): readonly AcceptedToken[] => [
    ...(token === null ? [] : [{ token, via: 'manual' as const }]),
    ...(pluginToken === null ? [] : [{ token: pluginToken, via: 'plugin' as const }]),
  ];

  const pluginConfig = (): PluginConfig | null =>
    status.kind === 'listening' && pluginToken !== null
      ? { port: status.port, token: pluginToken, hooks: features.hooks, mcp: features.mcp }
      : null;

  /**
   * Hands a changed plugin config to `onConfig` (the connection file); nothing when it did not change and the last one
   * landed.
   */
  const publish = async (): Promise<void> => {
    const next = pluginConfig();
    if (landed && sameConfig(next, published)) return;
    published = next;
    landed = await onConfig(next);
  };

  /** Every public call: one at a time, and the config published once it is done. */
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(async () => {
      const result = await run();
      await publish();
      return result;
    });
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
    pluginToken = null;
    if (running === undefined) return;
    if ((await settledWithin(running.close(), LOCAL_SERVER_CLOSE_MAX_MS)) === 'timed-out') {
      log('[companion] close timed out');
    }
  };

  const setPort = (port: number | null): void => {
    settings.set({ dev: { ...settings.get().dev, port } });
  };

  const listen = (port: number): Promise<LocalServer> =>
    startLocalServer({ port, tokens: accepted, routes: () => routes, limits, now, log });

  /** The stored port, or (none stored) the preferred port with any free port as the fallback. */
  const bind = async (stored: number | null): Promise<LocalServer> => {
    if (stored !== null) return listen(stored);
    if (preferredPort !== 0) {
      try {
        return await listen(preferredPort);
      } catch {
        // Held or reserved: any free port instead (the settings then offer to move to it later, ADR 021 §3).
      }
    }
    return listen(0);
  };

  const apply = async (): Promise<CompanionStatus> => {
    const { dev } = settings.get();
    routes = [...(dev.hooks ? hookRoutes : []), ...(dev.mcp ? [mcpRoute] : [])];
    features = { hooks: dev.hooks, mcp: dev.mcp };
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
    pluginToken = mintPluginToken();
    try {
      server = await bind(dev.port);
    } catch (error) {
      log(`[companion] port busy (${codeOf(error)})`);
      token = null;
      pluginToken = null;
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
        // The stopped listener's file goes now: the new one (if any) is published after the bind.
        status = { kind: 'off' };
        await publish();
        setPort(null);
        const rotated = await secrets.rotateDevToken();
        if (!rotated.ok) {
          log(`[companion] new port: token not rotated (${rotated.code})`);
          const { dev } = settings.get();
          status = dev.hooks || dev.mcp ? { kind: 'no-secrets' } : { kind: 'off' };
          return status;
        }
        epoch += 1;
        // `apply` reads the rotated token back from the store and mints a new plugin token.
        return apply();
      }),
    rotateToken: () =>
      serial(async (): Promise<RotateResult> => {
        const rotated = await secrets.rotateDevToken();
        if (!rotated.ok) return { ok: false, code: rotated.code };
        epoch += 1;
        // Held only while a listener is up; otherwise the next start reads the stored one and mints its own.
        if (token !== null) {
          token = rotated.token;
          pluginToken = mintPluginToken();
        }
        return { ok: true };
      }),
    close: () =>
      serial(async () => {
        closed = true;
        // `stop` stops accepting and drops both tokens at once; the file goes before the (bounded) wait for in-flight
        // handlers, so the quit's own bound of the same length never cuts the removal off (M4B-10 review S3).
        const stopping = stop();
        status = { kind: 'off' };
        await publish();
        await stopping;
      }),
    config: () => (status.kind === 'listening' && token !== null ? { port: status.port, token } : null),
    pluginConfig: () => published,
    configEpoch: () => epoch,
  };
}
