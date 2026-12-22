// The companion listener's lifecycle (ADR 018 §1, §5; plan M4-09) on real loopback sockets: off unless hooks or MCP
// is on; the first enable binds port 0 and stores it; a later start binds the stored port, and a held port reports
// `port-busy` until «new port»; no token → `no-secrets` and nothing listens; route switches keep the port; a rotated
// token applies at once; close on quit.
import { createServer, type Server } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOCAL_SERVER, LOCAL_SERVER_CLOSE_MAX_MS } from '../../../src/content/dev.ts';
import { createHookRoutes } from '../../../src/main/companion/hooks-route.ts';
import type { PluginConfig } from '../../../src/main/companion/connection-file.ts';
import { type CompanionServer, createCompanionServer } from '../../../src/main/companion/lifecycle.ts';
import { mcpRoute } from '../../../src/main/companion/mcp-route.ts';
import type { DevTokenResult } from '../../../src/main/storage/secrets.ts';
import { DEFAULT_SETTINGS, type Settings } from '../../../src/main/storage/settings.ts';
import { PLUGIN_TOKEN_PATTERN, type TokenVia } from '../../../src/shared/claude-code.ts';
import { goodHeaders, mcpDeps, type Outcome, raw, settlesWithin, TEST_TOKEN } from './companion-client.ts';

const OTHER_TOKEN = 'b'.repeat(43);

let settings: Settings;
let tokenRead: DevTokenResult;
let tokenReads: number;
let rotation: DevTokenResult;
let logs: string[];
let companion: CompanionServer;
let squatters: Server[];
/** Every config the lifecycle published for the connection file (`onConfig`), in order. */
let configs: (PluginConfig | null)[];
/** What the fake connection file answers `onConfig` (false = the file is not as wanted yet). */
let landed: boolean;
/** The via of each served hook call. */
let vias: TokenVia[];

const fakeSettings = {
  get: () => settings,
  set: (change: Partial<Settings>) => {
    settings = { ...settings, ...change };
  },
};

const fakeSecrets = {
  getOrCreateDevToken: (): Promise<DevTokenResult> => {
    tokenReads++;
    return Promise.resolve(tokenRead);
  },
  // Like the real store: a rotated token is saved, so the next read returns it.
  rotateDevToken: (): Promise<DevTokenResult> => {
    if (rotation.ok) tokenRead = rotation;
    return Promise.resolve(rotation);
  },
};

const enable = (dev: Partial<Settings['dev']>): void => {
  settings = { ...settings, dev: { ...settings.dev, ...dev } };
};

beforeEach(() => {
  settings = DEFAULT_SETTINGS;
  tokenRead = { ok: true, token: TEST_TOKEN, replaced: false };
  tokenReads = 0;
  rotation = { ok: true, token: OTHER_TOKEN, replaced: false };
  logs = [];
  squatters = [];
  configs = [];
  landed = true;
  vias = [];
  companion = makeCompanion();
});

/** The lifecycle under test; `preferredPort` 0 = no preferred port (the M4 tests: any free port). */
function makeCompanion(preferredPort = 0): CompanionServer {
  return createCompanionServer({
    settings: fakeSettings,
    secrets: fakeSecrets,
    hookRoutes: createHookRoutes((_fields, via) => vias.push(via)),
    mcpRoute: mcpRoute(mcpDeps()),
    limits: LOCAL_SERVER,
    preferredPort,
    onConfig: (config) => {
      configs.push(config);
      return landed;
    },
    now: () => 0,
    log: (line) => logs.push(line),
  });
}

afterEach(async () => {
  await companion.close();
  await Promise.all(squatters.map((s) => new Promise((resolve) => s.close(resolve))));
});

const STOP = JSON.stringify({ hook_event_name: 'Stop', session_id: 's' });
const hook = (port: number, token = TEST_TOKEN): Promise<Outcome> =>
  raw({ port, path: '/hook/stop', headers: goodHeaders(port, token) }, STOP);
const mcp = (port: number): Promise<Outcome> =>
  raw(
    { port, headers: goodHeaders(port) },
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '0' } },
    }),
  );

const portOf = (status: ReturnType<CompanionServer['status']>): number => {
  if (status.kind !== 'listening') throw new Error(`not listening: ${status.kind}`);
  return status.port;
};

/** Another program holding `host:port` (port 0 = any free one); resolves its port. */
async function squat(host: string, port = 0): Promise<number> {
  const server = createServer();
  squatters.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host, port, exclusive: true }, resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no address');
  return address.port;
}

describe('companion lifecycle', () => {
  it('stays off with both features off (the default): no listener, no token made', async () => {
    expect(await companion.sync()).toEqual({ kind: 'off' });
    expect(tokenReads).toBe(0);
    expect(settings.dev.port).toBeNull();
  });

  it('first enable binds a free port, stores it in dev.port and serves with the stored token', async () => {
    enable({ hooks: true });
    const status = await companion.sync();
    const port = portOf(status);
    expect(settings.dev.port).toBe(port);
    expect(companion.status()).toEqual(status);
    expect(await hook(port)).toEqual({ status: 204, body: '' });
  });

  it('a later start binds the stored port again', async () => {
    enable({ mcp: true });
    const first = portOf(await companion.sync());
    enable({ mcp: false });
    expect(await companion.sync()).toEqual({ kind: 'off' });
    expect(await hook(first)).toEqual({ closed: true });
    enable({ hooks: true });
    expect(await companion.sync()).toEqual({ kind: 'listening', port: first });
    expect(settings.dev.port).toBe(first);
  });

  it('reports port-busy when another socket holds 127.0.0.1 on the stored port; newPort binds and stores a fresh one', async () => {
    const held = await squat('127.0.0.1');
    enable({ hooks: true, port: held });
    expect(await companion.sync()).toEqual({ kind: 'port-busy' });
    expect(logs).toContain('[companion] port busy (EADDRINUSE)');
    expect(settings.dev.port).toBe(held);
    // Retried on the next sync, still busy.
    expect(await companion.sync()).toEqual({ kind: 'port-busy' });
    const fresh = portOf(await companion.newPort());
    expect(fresh).not.toBe(held);
    expect(settings.dev.port).toBe(fresh);
    expect(await hook(fresh, OTHER_TOKEN)).toEqual({ status: 204, body: '' });
  });

  // Windows binds the more specific address: a wildcard holder does not block us, and loopback requests (where Claude
  // Code sends the token) reach our listener, not the holder (M4-08 port-squatting note).
  // Windows-only: Linux refuses 127.0.0.1 while another socket holds 0.0.0.0 on the port (the app is Windows-only in v1).
  it.skipIf(process.platform !== 'win32')(
    'owns 127.0.0.1 on the stored port even when another socket holds 0.0.0.0 on it',
    async () => {
      let squatterAccepted = 0;
      const held = await squat('0.0.0.0');
      squatters[0]?.on('connection', (socket) => {
        squatterAccepted++;
        socket.destroy();
      });
      enable({ hooks: true, port: held });
      expect(await companion.sync()).toEqual({ kind: 'listening', port: held });
      expect(await hook(held)).toEqual({ status: 204, body: '' });
      expect(squatterAccepted).toBe(0);
    },
  );

  it('newPort while running moves the listener; while off it only forgets the stored port', async () => {
    enable({ hooks: true });
    const first = portOf(await companion.sync());
    const second = portOf(await companion.newPort());
    expect(settings.dev.port).toBe(second);
    expect(await hook(first)).toEqual({ closed: true });
    expect(await hook(second, OTHER_TOKEN)).toEqual({ status: 204, body: '' });
    enable({ hooks: false });
    await companion.sync();
    expect(await companion.newPort()).toEqual({ kind: 'off' });
    expect(settings.dev.port).toBeNull();
  });

  // The old token may have leaked with the old port (M4-09 security review m1): «new port» never keeps it.
  it('newPort rotates the token: the old one gets 401 on the new port, the new one is served', async () => {
    enable({ hooks: true });
    portOf(await companion.sync());
    const port = portOf(await companion.newPort());
    expect(await hook(port, TEST_TOKEN)).toEqual({ status: 401, body: '' });
    expect(await hook(port, OTHER_TOKEN)).toEqual({ status: 204, body: '' });
    expect(logs.join(' ')).not.toContain(OTHER_TOKEN);
  });

  it.each(['no-secrets', 'locked', 'write-failed'] as const)(
    'newPort whose rotation fails (%s) reports no-secrets, stops the listener and binds nothing',
    async (code) => {
      enable({ hooks: true });
      const first = portOf(await companion.sync());
      rotation = { ok: false, code };
      expect(await companion.newPort()).toEqual({ kind: 'no-secrets' });
      expect(companion.status()).toEqual({ kind: 'no-secrets' });
      expect(await hook(first)).toEqual({ closed: true });
      expect(settings.dev.port).toBeNull();
      expect(logs).toContain(`[companion] new port: token not rotated (${code})`);
    },
  );

  it('newPort while off with a failing rotation stays off', async () => {
    rotation = { ok: false, code: 'locked' };
    expect(await companion.newPort()).toEqual({ kind: 'off' });
  });

  it.each(['no-secrets', 'locked', 'write-failed'] as const)(
    'reports no-secrets and never listens when the token read is %s',
    async (code) => {
      tokenRead = { ok: false, code };
      enable({ hooks: true, mcp: true });
      expect(await companion.sync()).toEqual({ kind: 'no-secrets' });
      expect(settings.dev.port).toBeNull();
      expect(logs).toEqual([`[companion] not started: no token (${code})`]);
    },
  );

  it('switches routes on the running listener without changing the port', async () => {
    enable({ hooks: true });
    const port = portOf(await companion.sync());
    expect(await mcp(port)).toEqual({ status: 404, body: '' });
    enable({ mcp: true });
    expect(await companion.sync()).toEqual({ kind: 'listening', port });
    expect(await mcp(port)).toMatchObject({ status: 200 });
    enable({ hooks: false });
    expect(await companion.sync()).toEqual({ kind: 'listening', port });
    expect(await hook(port)).toEqual({ status: 404, body: '' });
  });

  it('rotateToken applies from the next request and never returns the token', async () => {
    enable({ hooks: true });
    const port = portOf(await companion.sync());
    expect(await companion.rotateToken()).toEqual({ ok: true });
    expect(await hook(port, TEST_TOKEN)).toEqual({ status: 401, body: '' });
    expect(await hook(port, OTHER_TOKEN)).toEqual({ status: 204, body: '' });
  });

  it('logs a replaced token without the token', async () => {
    tokenRead = { ok: true, token: TEST_TOKEN, replaced: true };
    enable({ hooks: true });
    portOf(await companion.sync());
    expect(logs).toEqual(['[companion] token replaced: copy the configs again']);
  });

  it('serializes overlapping calls: a toggle during a start never leaves a second listener', async () => {
    enable({ hooks: true });
    const [a, b] = await Promise.all([companion.sync(), companion.sync()]);
    expect(a).toEqual(b);
    expect(tokenReads).toBe(1);
  });

  it('config (main-only, for «Copy»): the live port and token while listening, null otherwise (M4-16)', async () => {
    expect(companion.config()).toBeNull();
    enable({ mcp: true });
    const port = portOf(await companion.sync());
    expect(companion.config()).toEqual({ port, token: TEST_TOKEN });
    await companion.rotateToken();
    expect(companion.config()).toEqual({ port, token: OTHER_TOKEN });
    enable({ mcp: false });
    await companion.sync();
    expect(companion.config()).toBeNull();
  });

  it('configEpoch grows on a replaced token, a rotation and a new port; not on a first token or a restart', async () => {
    enable({ hooks: true });
    await companion.sync();
    expect(companion.configEpoch()).toBe(0);
    enable({ hooks: false });
    await companion.sync();
    enable({ hooks: true });
    await companion.sync();
    expect(companion.configEpoch()).toBe(0);
    await companion.rotateToken();
    expect(companion.configEpoch()).toBe(1);
    await companion.newPort();
    expect(companion.configEpoch()).toBe(2);
    rotation = { ok: false, code: 'write-failed' };
    expect(await companion.rotateToken()).toEqual({ ok: false, code: 'write-failed' });
    expect(companion.configEpoch()).toBe(2);
  });

  it('a token replaced at start counts as a config change (copy the configs again)', async () => {
    tokenRead = { ok: true, token: TEST_TOKEN, replaced: true };
    enable({ hooks: true });
    await companion.sync();
    expect(companion.configEpoch()).toBe(1);
  });

  // M4-25 finding 5: a close that never settled held the serialized queue, so the toggle's `dev:set` (and every later
  // one) never answered while nothing listened any more. The toggle's stop is bounded and the status follows the toggle.
  it(
    'a toggle off settles within LOCAL_SERVER_CLOSE_MAX_MS while an MCP call never settles; later toggles still apply',
    async () => {
      let entered = (): void => undefined;
      const inside = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const stuck = createCompanionServer({
        settings: fakeSettings,
        secrets: fakeSecrets,
        hookRoutes: createHookRoutes(() => undefined),
        mcpRoute: {
          ...mcpRoute(mcpDeps()),
          handle: () => {
            entered();
            return new Promise<Response>(() => undefined);
          },
        },
        limits: LOCAL_SERVER,
        preferredPort: 0,
        onConfig: () => true,
        now: () => 0,
        log: (line) => logs.push(line),
      });
      try {
        enable({ hooks: true, mcp: true });
        const port = portOf(await stuck.sync());
        void mcp(port);
        await inside;
        enable({ hooks: false, mcp: false });
        expect(await settlesWithin(stuck.sync(), LOCAL_SERVER_CLOSE_MAX_MS + 1_000)).toBe(true);
        expect(stuck.status()).toEqual({ kind: 'off' });
        expect(stuck.config()).toBeNull();
        expect(logs).toContain('[companion] close timed out');
        expect(await hook(port)).toEqual({ closed: true });
        enable({ hooks: true });
        expect(await settlesWithin(stuck.sync(), 1_000)).toBe(true);
        expect(stuck.status()).toEqual({ kind: 'listening', port });
        expect(await hook(port)).toEqual({ status: 204, body: '' });
      } finally {
        await settlesWithin(stuck.close(), LOCAL_SERVER_CLOSE_MAX_MS + 1_000);
      }
    },
    (LOCAL_SERVER_CLOSE_MAX_MS + 1_000) * 3,
  );

  it('close stops the listener and later syncs stay off', async () => {
    enable({ hooks: true });
    const port = portOf(await companion.sync());
    await companion.close();
    expect(companion.status()).toEqual({ kind: 'off' });
    expect(await hook(port)).toEqual({ closed: true });
    expect(await companion.sync()).toEqual({ kind: 'off' });
  });
});

/** A port that was free a moment ago (bound and released): the preferred port in a test, never 47311. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen({ host: '127.0.0.1', port: 0 }, resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no address');
  await new Promise((resolve) => server.close(resolve));
  return address.port;
}

/** The last published config, which must be a live one. */
const lastConfig = (): PluginConfig => {
  const config = configs.at(-1);
  if (config === undefined || config === null) throw new Error(`no live config: ${String(config)}`);
  return config;
};

describe('plugin token (ADR 021 §2, criterion 3 / 4)', () => {
  it('a per-start plugin token (43 base64url) is accepted beside the stored token, each with its via', async () => {
    enable({ hooks: true });
    const port = portOf(await companion.sync());
    const { token } = lastConfig();
    expect(token).toMatch(PLUGIN_TOKEN_PATTERN);
    expect(token).not.toBe(TEST_TOKEN);
    expect(await hook(port, token)).toEqual({ status: 204, body: '' });
    expect(await hook(port, TEST_TOKEN)).toEqual({ status: 204, body: '' });
    expect(await hook(port, 'z'.repeat(43))).toEqual({ status: 401, body: '' });
    expect(vias).toEqual(['plugin', 'manual']);
  });

  it('each listener start mints a new plugin token; the old one is refused', async () => {
    enable({ hooks: true });
    const port = portOf(await companion.sync());
    const first = lastConfig().token;
    enable({ hooks: false });
    await companion.sync();
    enable({ hooks: true });
    expect(portOf(await companion.sync())).toBe(port);
    const second = lastConfig().token;
    expect(second).not.toBe(first);
    expect(await hook(port, first)).toEqual({ status: 401, body: '' });
    expect(await hook(port, second)).toEqual({ status: 204, body: '' });
  });

  it('rotateToken rotates both tokens from the next request and republishes the config', async () => {
    enable({ hooks: true });
    const port = portOf(await companion.sync());
    const before = lastConfig().token;
    expect(await companion.rotateToken()).toEqual({ ok: true });
    const after = lastConfig();
    expect(after).toEqual({ port, token: after.token, hooks: true, mcp: false });
    expect(after.token).toMatch(PLUGIN_TOKEN_PATTERN);
    expect(after.token).not.toBe(before);
    expect(await hook(port, before)).toEqual({ status: 401, body: '' });
    expect(await hook(port, TEST_TOKEN)).toEqual({ status: 401, body: '' });
    expect(await hook(port, after.token)).toEqual({ status: 204, body: '' });
    expect(await hook(port, OTHER_TOKEN)).toEqual({ status: 204, body: '' });
  });

  it('a failed stored rotation changes neither token and publishes nothing', async () => {
    enable({ hooks: true });
    const port = portOf(await companion.sync());
    const published = configs.length;
    const { token } = lastConfig();
    rotation = { ok: false, code: 'write-failed' };
    expect(await companion.rotateToken()).toEqual({ ok: false, code: 'write-failed' });
    expect(configs).toHaveLength(published);
    expect(await hook(port, token)).toEqual({ status: 204, body: '' });
  });

  it('the plugin token and config never reach a log line', async () => {
    enable({ hooks: true, mcp: true });
    await companion.sync();
    await companion.rotateToken();
    await companion.newPort();
    for (const config of configs) if (config !== null) expect(logs.join(' ')).not.toContain(config.token);
  });

  it('pluginConfig (main-only: the masks) is the last published config, null when not listening', async () => {
    expect(companion.pluginConfig()).toBeNull();
    enable({ mcp: true });
    await companion.sync();
    expect(companion.pluginConfig()).toEqual(lastConfig());
    enable({ mcp: false });
    await companion.sync();
    expect(companion.pluginConfig()).toBeNull();
  });
});

describe('onConfig → the connection file (criterion 4)', () => {
  it('publishes on start, a route toggle, a rotation and a new port; null when both features go off', async () => {
    enable({ hooks: true });
    const port = portOf(await companion.sync());
    expect(configs).toEqual([{ port, token: lastConfig().token, hooks: true, mcp: false }]);
    enable({ mcp: true });
    await companion.sync();
    expect(configs.at(-1)).toEqual({ port, token: configs[0]?.token, hooks: true, mcp: true });
    await companion.rotateToken();
    expect(lastConfig().token).not.toBe(configs[0]?.token);
    const moved = portOf(await companion.newPort());
    expect(lastConfig()).toMatchObject({ port: moved, hooks: true, mcp: true });
    enable({ hooks: false, mcp: false });
    await companion.sync();
    expect(configs.at(-1)).toBeNull();
  });

  it('a sync that changes nothing publishes nothing', async () => {
    enable({ hooks: true });
    await companion.sync();
    await companion.sync();
    expect(configs).toHaveLength(1);
  });

  it('newPort publishes null for the stopped listener before the new config', async () => {
    enable({ hooks: true });
    await companion.sync();
    configs = [];
    await companion.newPort();
    expect(configs[0]).toBeNull();
    expect(configs).toHaveLength(2);
    expect(configs[1]).not.toBeNull();
  });

  it('port-busy and no-secrets publish no live config', async () => {
    const held = await squat('127.0.0.1');
    enable({ hooks: true, port: held });
    expect(await companion.sync()).toEqual({ kind: 'port-busy' });
    tokenRead = { ok: false, code: 'locked' };
    enable({ port: null });
    expect(await companion.sync()).toEqual({ kind: 'no-secrets' });
    expect(configs.filter((config) => config !== null)).toEqual([]);
  });

  it('no-secrets after a live listener (failed new-port rotation) → null', async () => {
    enable({ hooks: true });
    await companion.sync();
    rotation = { ok: false, code: 'locked' };
    expect(await companion.newPort()).toEqual({ kind: 'no-secrets' });
    expect(configs.at(-1)).toBeNull();
  });

  it('a first sync with both features off still publishes null once (the file left from before is unknown)', async () => {
    await companion.sync();
    expect(configs).toEqual([null]);
    await companion.sync();
    expect(configs).toEqual([null]);
  });

  // M4B-10 review S1: a removal that did not land (the file may still be live) is retried by the next call.
  it('a publish that did not land is retried at the next call, even with nothing changed', async () => {
    enable({ hooks: true });
    await companion.sync();
    landed = false;
    enable({ hooks: false });
    await companion.sync();
    expect(configs.slice(-1)).toEqual([null]);
    await companion.sync();
    expect(configs.slice(-2)).toEqual([null, null]);
    landed = true;
    await companion.sync();
    await companion.sync();
    expect(configs.slice(-3)).toEqual([null, null, null]);
    expect(configs).toHaveLength(4);
  });

  // M4B-10 review S3: the quit's outer bound is the same `LOCAL_SERVER_CLOSE_MAX_MS`; the file must not wait for a hung
  // handler, or the quit cuts the removal off.
  it(
    'close publishes null at once, without waiting for an in-flight handler that never settles',
    async () => {
      let entered = (): void => undefined;
      const inside = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const published: { config: PluginConfig | null; at: number }[] = [];
      const stuck = createCompanionServer({
        settings: fakeSettings,
        secrets: fakeSecrets,
        hookRoutes: createHookRoutes(() => undefined),
        mcpRoute: {
          ...mcpRoute(mcpDeps()),
          handle: () => {
            entered();
            return new Promise<Response>(() => undefined);
          },
        },
        limits: LOCAL_SERVER,
        preferredPort: 0,
        onConfig: (config) => {
          published.push({ config, at: performance.now() });
          return true;
        },
        now: () => 0,
        log: (line) => logs.push(line),
      });
      enable({ hooks: true, mcp: true });
      const port = portOf(await stuck.sync());
      void mcp(port);
      await inside;
      const started = performance.now();
      const closing = stuck.close();
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(published.at(-1)?.config).toBeNull();
      expect((published.at(-1)?.at ?? Infinity) - started).toBeLessThan(LOCAL_SERVER_CLOSE_MAX_MS / 2);
      expect(await hook(port)).toEqual({ closed: true });
      await settlesWithin(closing, LOCAL_SERVER_CLOSE_MAX_MS + 1_000);
    },
    (LOCAL_SERVER_CLOSE_MAX_MS + 1_000) * 2,
  );

  it('close (quit) publishes null after the listener is closed, and the close waits for onConfig', async () => {
    let release = (): void => undefined;
    const removed: string[] = [];
    const slow = createCompanionServer({
      settings: fakeSettings,
      secrets: fakeSecrets,
      hookRoutes: createHookRoutes(() => undefined),
      mcpRoute: mcpRoute(mcpDeps()),
      limits: LOCAL_SERVER,
      preferredPort: 0,
      onConfig: (config) =>
        config === null
          ? new Promise<boolean>((resolve) => {
              release = () => {
                removed.push('removed');
                resolve(true);
              };
            })
          : true,
      now: () => 0,
      log: (line) => logs.push(line),
    });
    enable({ hooks: true });
    const port = portOf(await slow.sync());
    let closed = false;
    const closing = slow.close().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The listener is already closed when the file is removed.
    expect(await hook(port)).toEqual({ closed: true });
    expect(closed).toBe(false);
    release();
    await closing;
    expect(removed).toEqual(['removed']);
  });
});

describe('port preference (ADR 021 §3, criterion 5)', () => {
  it('first enable binds the preferred port when it is free and stores it', async () => {
    const preferred = await freePort();
    const pc = makeCompanion(preferred);
    try {
      enable({ hooks: true });
      expect(await pc.sync()).toEqual({ kind: 'listening', port: preferred });
      expect(settings.dev.port).toBe(preferred);
    } finally {
      await pc.close();
    }
  });

  it('first enable falls back to any free port when the preferred one is held', async () => {
    const preferred = await squat('127.0.0.1');
    const pc = makeCompanion(preferred);
    try {
      enable({ hooks: true });
      const port = portOf(await pc.sync());
      expect(port).not.toBe(preferred);
      expect(settings.dev.port).toBe(port);
      expect(logs).toEqual([]);
    } finally {
      await pc.close();
    }
  });

  it('newPort prefers the preferred port once it is free', async () => {
    const preferred = await squat('127.0.0.1');
    const pc = makeCompanion(preferred);
    try {
      enable({ hooks: true });
      const fallback = portOf(await pc.sync());
      await new Promise((resolve) => squatters[0]?.close(resolve));
      squatters = [];
      expect(await pc.newPort()).toEqual({ kind: 'listening', port: preferred });
      expect(settings.dev.port).toBe(preferred);
      expect(preferred).not.toBe(fallback);
    } finally {
      await pc.close();
    }
  });

  it('a stored non-default port is kept even when the preferred port is free', async () => {
    const preferred = await freePort();
    const stored = await freePort();
    const pc = makeCompanion(preferred);
    try {
      enable({ hooks: true, port: stored });
      expect(await pc.sync()).toEqual({ kind: 'listening', port: stored });
      expect(settings.dev.port).toBe(stored);
    } finally {
      await pc.close();
    }
  });
});
