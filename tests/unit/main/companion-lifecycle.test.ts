// The companion listener's lifecycle (ADR 018 §1, §5; plan M4-09) on real loopback sockets: off unless hooks or MCP
// is on; the first enable binds port 0 and stores it; a later start binds the stored port, and a held port reports
// `port-busy` until «new port»; no token → `no-secrets` and nothing listens; route switches keep the port; a rotated
// token applies at once; close on quit.
import { createServer, type Server } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOCAL_SERVER, LOCAL_SERVER_CLOSE_MAX_MS } from '../../../src/content/dev.ts';
import { createHookRoutes } from '../../../src/main/companion/hooks-route.ts';
import { type CompanionServer, createCompanionServer } from '../../../src/main/companion/lifecycle.ts';
import { mcpRoute } from '../../../src/main/companion/mcp-route.ts';
import type { DevTokenResult } from '../../../src/main/storage/secrets.ts';
import { DEFAULT_SETTINGS, type Settings } from '../../../src/main/storage/settings.ts';
import { goodHeaders, mcpDeps, type Outcome, raw, settlesWithin, TEST_TOKEN } from './companion-client.ts';

const OTHER_TOKEN = 'b'.repeat(43);

let settings: Settings;
let tokenRead: DevTokenResult;
let tokenReads: number;
let rotation: DevTokenResult;
let logs: string[];
let companion: CompanionServer;
let squatters: Server[];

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
  companion = createCompanionServer({
    settings: fakeSettings,
    secrets: fakeSecrets,
    hookRoutes: createHookRoutes(() => undefined),
    mcpRoute: mcpRoute(mcpDeps()),
    limits: LOCAL_SERVER,
    now: () => 0,
    log: (line) => logs.push(line),
  });
});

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
