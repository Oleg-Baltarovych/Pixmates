// M4B-03, criterion 2 (ADR 021 §4): the plugin's `send.ps1` (hook sender) and `mcp-headers.ps1` (MCP headersHelper).
// Everywhere: the numbers, event list and file rule the scripts copy are tied to `content/dev.ts`, `shared/hooks.ts`
// and `shared/claude-code.ts`; the connection-file block is the same text in both scripts; no construct that evaluates
// input. On Windows only (CI windows `build`, M4B-09): real `powershell.exe` against the real `startLocalServer` +
// guard, with a temp `APPDATA` whose path has spaces and Cyrillic — delivery, rotation, every refused file, a dead pid,
// a live pid that is not a `Pixmates` process (M4B-10 review S2), the tombstone, a dead port and a silent server within
// the time bound, exit 0 with nothing on stdout / stderr; the helper also through `cmd.exe /d /s /c` with the exact
// `.mcp.json` command line (Claude Code runs it under cmd, M4B-00 finding B), `%` in the plugin root included.
// The live «Pixmates» is a copy of this test's own node.exe named `Pixmates.exe`, idling until the file ends.
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  CONNECTION_FILE_MAX,
  HOOK_BODY_MAX,
  HOOK_DRAIN_MAX,
  LOCAL_SERVER,
  PLUGIN_SCRIPT_CONNECT_MS,
  PLUGIN_SCRIPT_IO_MS,
} from '../../../src/content/dev.ts';
import { rateBucket } from '../../../src/main/companion/guard.ts';
import { createHookRoutes } from '../../../src/main/companion/hooks-route.ts';
import { type HookRoute, type LocalServer, startLocalServer } from '../../../src/main/companion/server.ts';
import { MCP_SERVER_NAME } from '../../../src/shared/dev-config.ts';
import {
  CONNECTION_FILE_DIR,
  CONNECTION_FILE_NAME,
  CONNECTION_FILE_TOMBSTONE,
  type ConnectionFile,
  serializeConnectionFile,
  type TokenVia,
} from '../../../src/shared/claude-code.ts';
import { HOOK_EVENT_NAMES, HOOK_EVENTS, type HookEvent, type HookFields } from '../../../src/shared/hooks.ts';

const PLUGIN_DIR = join(import.meta.dirname, '..', '..', '..', 'plugins', 'pixmates');
const SCRIPTS_DIR = join(PLUGIN_DIR, 'scripts');
const PACKAGE_JSON = join(import.meta.dirname, '..', '..', '..', 'package.json');
const SEND = join(SCRIPTS_DIR, 'send.ps1');
const HEADERS = join(SCRIPTS_DIR, 'mcp-headers.ps1');
const sendText = readFileSync(SEND, 'utf8');
const headersText = readFileSync(HEADERS, 'utf8');

/** `$Name = <value>` on its own line in a script; throws when missing (the test then names the variable). */
function scriptValue(text: string, name: string): string {
  const match = new RegExp(`^\\$${name} = (.+)$`, 'm').exec(text);
  if (match?.[1] === undefined) throw new Error(`no $${name} line`);
  return match[1];
}
const quoted = (value: string): string => {
  const match = /^'([^']*)'$/.exec(value);
  if (match?.[1] === undefined) throw new Error(`not a single-quoted string: ${value}`);
  return match[1];
};

/** The block both scripts carry between these markers (no dot-source / modules: ADR 021 §4). */
const BLOCK = /# >>> connection file v1[^\n]*\n([\s\S]*?)# <<< connection file v1/;
const blockOf = (text: string): string => {
  const match = BLOCK.exec(text);
  if (match?.[1] === undefined) throw new Error('no connection file block');
  return match[1];
};

/**
 * The script's file pattern as a JS regex: the final .NET `\z` becomes JS `$` (the same without the multiline flag).
 * Any other .NET-only construct would change meaning in JS, so the translated source must hold none.
 */
const filePattern = (): RegExp => {
  const source = quoted(scriptValue(blockOf(sendText), 'FilePattern')).replace(/\\z$/, '$');
  for (const construct of ['\\z', '\\Z', '\\A', '(?<', '(?('])
    if (source.includes(construct)) throw new Error(`.NET-only ${construct} in the pattern`);
  return new RegExp(source);
};

/** The pid every valid test file names: the fake live Pixmates on Windows, this process elsewhere (pattern tests). */
let livePid = process.pid;
/** The fake Pixmates: a copy of node.exe named Pixmates.exe (the scripts check the process name, not the path). */
let fakePixmates: ChildProcess | undefined;
let fakeDir = '';
beforeAll(async () => {
  if (process.platform !== 'win32') return;
  fakeDir = mkdtempSync(join(tmpdir(), 'pixmates-fake-'));
  const exe = join(fakeDir, 'Pixmates.exe');
  cpSync(process.execPath, exe);
  const child = spawn(exe, ['-e', 'setInterval(() => undefined, 60_000)'], { windowsHide: true, stdio: 'ignore' });
  fakePixmates = child;
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  if (child.pid === undefined) throw new Error('no pid');
  livePid = child.pid;
}, 60_000);
afterAll(async () => {
  const child = fakePixmates;
  if (child !== undefined && child.exitCode === null) {
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill();
    await exited;
  }
  if (fakeDir !== '') rmSync(fakeDir, { recursive: true, force: true });
});

const newToken = (): string => randomBytes(32).toString('base64url');
const fileOf = (over: Partial<ConnectionFile> = {}): ConnectionFile => ({
  v: 1,
  port: 47_311,
  token: newToken(),
  pid: livePid,
  hooks: true,
  mcp: true,
  ...over,
});

describe('script constants are tied to the app (ADR 021 §4)', () => {
  it('send.ps1 timeouts are PLUGIN_SCRIPT_CONNECT_MS / PLUGIN_SCRIPT_IO_MS', () => {
    expect(Number(scriptValue(sendText, 'ConnectMs'))).toBe(PLUGIN_SCRIPT_CONNECT_MS);
    expect(Number(scriptValue(sendText, 'IoMs'))).toBe(PLUGIN_SCRIPT_IO_MS);
  });

  it('send.ps1 forwards at most HOOK_DRAIN_MAX bytes (the listener closes a larger declared body)', () => {
    expect(Number(scriptValue(sendText, 'BodyMax'))).toBe(HOOK_DRAIN_MAX);
  });

  it('send.ps1 accepts exactly the 9 hook paths, in HOOK_EVENTS order', () => {
    const list = scriptValue(sendText, 'Events');
    const events = [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(list.startsWith('@(')).toBe(true);
    expect(events).toStrictEqual([...HOOK_EVENTS]);
  });

  it('both scripts carry the same connection-file block', () => {
    expect(blockOf(headersText)).toBe(blockOf(sendText));
  });

  it('the block reads <APPDATA>/Pixmates/claude-code.json, capped at CONNECTION_FILE_MAX', () => {
    const block = blockOf(sendText);
    expect(quoted(scriptValue(block, 'FileDir'))).toBe(CONNECTION_FILE_DIR);
    expect(quoted(scriptValue(block, 'FileName'))).toBe(CONNECTION_FILE_NAME);
    expect(Number(scriptValue(block, 'FileMax'))).toBe(CONNECTION_FILE_MAX);
  });

  it('the pid must be a live process named like the installed app (productName → Pixmates.exe)', () => {
    const { productName } = z.object({ productName: z.string() }).parse(JSON.parse(readFileSync(PACKAGE_JSON, 'utf8')));
    expect(quoted(scriptValue(blockOf(sendText), 'ProcessName'))).toBe(productName);
  });

  it('the file is opened shared for read, write and delete (Pixmates replaces it by rename while a script reads)', () => {
    expect(blockOf(sendText)).toContain("[IO.FileShare]'ReadWrite, Delete'");
  });

  it('the file pattern accepts what main writes', () => {
    for (const file of [fileOf(), fileOf({ hooks: false }), fileOf({ mcp: false, port: 1, pid: 0xffff_ffff })])
      expect(filePattern().test(serializeConnectionFile(file))).toBe(true);
  });

  it.each([
    ['another version', (t: string) => t.replace('"v":1', '"v":2')],
    ['a short token', (t: string) => t.replace(/"token":"./, '"token":"')],
    ['a token with a quote', (t: string) => t.replace(/"token":"./, '"token":"\\"')],
    ['an extra key', (t: string) => t.replace('}', ',"x":1}')],
    ['a trailing newline', (t: string) => `${t}\n`],
    ['spaces', (t: string) => t.replaceAll(',', ', ')],
    ['a port with a leading zero', (t: string) => t.replace('"port":47311', '"port":047311')],
    ['a negative pid', (t: string) => t.replace(/"pid":/, '"pid":-')],
    ['a string flag', (t: string) => t.replace('"hooks":true', '"hooks":"true"')],
  ])('the file pattern refuses %s', (_name, change) => {
    expect(filePattern().test(change(serializeConnectionFile(fileOf())))).toBe(false);
  });

  it.each([
    ['send.ps1', sendText],
    ['mcp-headers.ps1', headersText],
  ])('%s never evaluates input, loads code or writes to the host', (_name, text) => {
    const code = text
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');
    for (const banned of [
      /Invoke-Expression/i,
      /\biex\b/i,
      /Import-Module/i,
      /Add-Type/i,
      /ConvertFrom-Json/i,
      /Write-(Host|Output|Error|Warning|Verbose|Information)/i,
      /^\s*\.\s/m,
      /\$Event\b/,
      /\$input\b/i,
    ])
      expect(code).not.toMatch(banned);
  });

  it('the helper reads CLAUDE_CODE_MCP_SERVER_URL as a [Uri] and only prints {} or the header', () => {
    expect(headersText).toContain('CLAUDE_CODE_MCP_SERVER_URL');
    expect(headersText).toContain('[Uri]::TryCreate');
    const writes = [...headersText.matchAll(/\[Console\]::Out\.Write\(/g)];
    expect(writes).toHaveLength(1);
    expect(sendText).not.toContain('[Console]::Out');
  });
});

// ---- Windows: the real scripts ----

interface Run {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly ms: number;
}

/** Slack over connect + I/O for a slow CI runner; a hang would still blow far past it. */
const TIMING_MARGIN_MS = 1_000;

const PS_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'] as const;

/** Names the test sets itself (Windows env names are case-insensitive, so any spelling is dropped first). */
const OWN_VARS = new Set(['APPDATA', 'CLAUDE_CODE_MCP_SERVER_URL']);

/** Our environment without the variables the scripts read, then a temp APPDATA and `extra`. */
function scriptEnv(appData: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const inherited = Object.entries(process.env).filter(([key]) => !OWN_VARS.has(key.toUpperCase()));
  return { ...Object.fromEntries(inherited), APPDATA: appData, ...extra };
}

function run(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  stdin: Uint8Array = new Uint8Array(),
  verbatim = false,
): Promise<Run> {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const child = spawn(command, args, { env, windowsHide: true, windowsVerbatimArguments: verbatim });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    // A script that stops reading early closes the pipe; that is not a test failure.
    child.stdin.on('error', () => undefined);
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        ms: performance.now() - started,
      });
    });
    child.stdin.end(stdin);
  });
}

/** A pid that was alive a moment ago and is not now. */
async function deadPid(): Promise<number> {
  const child = spawn('cmd.exe', ['/d', '/c', 'exit'], { windowsHide: true });
  const { pid } = child;
  await new Promise((resolve) => child.on('close', resolve));
  if (pid === undefined) throw new Error('no pid');
  return pid;
}

/** A loopback port nothing listens on (bound, then closed). */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

interface Received {
  readonly event: HookEvent;
  readonly via: TokenVia;
  /** The bytes within `HOOK_BODY_MAX`, or null for an oversize body (drained: the event without fields). */
  readonly bytes: Buffer | null;
}

/** The real listener + guard, accepting `plugin` and `manual` tokens, with routes that record the raw bodies. */
async function listener(tokens: { plugin: string; manual: string }): Promise<{ server: LocalServer; got: Received[] }> {
  const got: Received[] = [];
  const routes: HookRoute[] = HOOK_EVENTS.map((event) => ({
    kind: 'hook',
    path: `/hook/${event}`,
    method: 'POST',
    bodyMax: HOOK_BODY_MAX,
    drainMax: HOOK_DRAIN_MAX,
    rate: rateBucket({ burst: 1000, perMin: 60_000 }),
    receive(body, via) {
      got.push({ event, via, bytes: body.kind === 'body' ? Buffer.from(body.bytes) : null });
    },
  }));
  const server = await startLocalServer({
    port: 0,
    tokens: () => [
      { token: tokens.plugin, via: 'plugin' },
      { token: tokens.manual, via: 'manual' },
    ],
    routes: () => routes,
    limits: LOCAL_SERVER,
    now: Date.now,
    log: () => undefined,
  });
  return { server, got };
}

const payload = (event: HookEvent, extra: Record<string, unknown> = {}): Buffer =>
  Buffer.from(JSON.stringify({ hook_event_name: HOOK_EVENT_NAMES[event], session_id: 's-1', ...extra }), 'utf8');

const SILENT: Pick<Run, 'code' | 'stdout' | 'stderr'> = { code: 0, stdout: '', stderr: '' };
const quiet = (r: Run): Pick<Run, 'code' | 'stdout' | 'stderr'> => ({
  code: r.code,
  stdout: r.stdout,
  stderr: r.stderr,
});

describe.runIf(process.platform === 'win32')('send.ps1 on Windows PowerShell (criterion 2)', () => {
  let root = '';
  let appData = '';
  const servers: LocalServer[] = [];
  const sockets: Server[] = [];

  beforeAll(() => {
    // Spaces + Cyrillic, like a real profile path can have.
    root = mkdtempSync(join(tmpdir(), 'pixmates тест '));
    appData = join(root, 'App Data Роумінг');
    mkdirSync(join(appData, CONNECTION_FILE_DIR), { recursive: true });
  });
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => s.close()));
    await Promise.all(sockets.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
    rmSync(join(appData, CONNECTION_FILE_DIR, CONNECTION_FILE_NAME), { force: true });
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const writeFile = (text: string): void => {
    writeFileSync(join(appData, CONNECTION_FILE_DIR, CONNECTION_FILE_NAME), text);
  };
  const send = (args: readonly string[], stdin: Uint8Array): Promise<Run> =>
    run('powershell.exe', [...PS_ARGS, SEND, ...args], scriptEnv(appData), stdin);
  const start = async (): Promise<{ port: number; plugin: string; manual: string; got: Received[] }> => {
    const tokens = { plugin: newToken(), manual: newToken() };
    const { server, got } = await listener(tokens);
    servers.push(server);
    return { port: server.port, ...tokens, got };
  };

  it('POSTs the hook body to the file port with the plugin token: via plugin, bytes unchanged', async () => {
    const s = await start();
    writeFile(serializeConnectionFile(fileOf({ port: s.port, token: s.plugin })));
    const body = payload('stop', { last_assistant_message: 'Готово ✅ 🦊 — «done»' });
    const r = await send(['stop'], body);
    expect(quiet(r)).toStrictEqual(SILENT);
    expect(s.got).toHaveLength(1);
    expect(s.got[0]?.event).toBe('stop');
    expect(s.got[0]?.via).toBe('plugin');
    expect(s.got[0]?.bytes?.equals(body)).toBe(true);
  });

  it('a real hook route parses what the script sent', async () => {
    const tokens = { plugin: newToken(), manual: newToken() };
    const fields: { fields: HookFields; via: TokenVia }[] = [];
    const server = await startLocalServer({
      port: 0,
      tokens: () => [{ token: tokens.plugin, via: 'plugin' }],
      routes: () => createHookRoutes((f, via) => fields.push({ fields: f, via })),
      limits: LOCAL_SERVER,
      now: Date.now,
      log: () => undefined,
    });
    servers.push(server);
    writeFile(serializeConnectionFile(fileOf({ port: server.port, token: tokens.plugin })));
    const r = await send(['subagent-start'], payload('subagent-start', { agent_type: 'Explore' }));
    expect(quiet(r)).toStrictEqual(SILENT);
    expect(fields).toStrictEqual([
      { fields: { event: 'subagent-start', session: 's-1', agentType: 'Explore' }, via: 'plugin' },
    ]);
  });

  it('a body over HOOK_BODY_MAX arrives bare (drained), one over HOOK_DRAIN_MAX is not sent', async () => {
    const s = await start();
    writeFile(serializeConnectionFile(fileOf({ port: s.port, token: s.plugin })));
    expect(quiet(await send(['notification'], Buffer.alloc(HOOK_BODY_MAX + 1, 0x20)))).toStrictEqual(SILENT);
    expect(s.got).toStrictEqual([{ event: 'notification', via: 'plugin', bytes: null }]);
    expect(quiet(await send(['notification'], Buffer.alloc(HOOK_DRAIN_MAX + 1, 0x20)))).toStrictEqual(SILENT);
    expect(s.got).toHaveLength(1);
  });

  it('a rewritten file switches port and token between two calls', async () => {
    const a = await start();
    const b = await start();
    writeFile(serializeConnectionFile(fileOf({ port: a.port, token: a.plugin })));
    expect(quiet(await send(['stop'], payload('stop')))).toStrictEqual(SILENT);
    writeFile(serializeConnectionFile(fileOf({ port: b.port, token: b.plugin })));
    expect(quiet(await send(['session-end'], payload('session-end')))).toStrictEqual(SILENT);
    expect(a.got.map((g) => g.event)).toStrictEqual(['stop']);
    expect(b.got.map((g) => g.event)).toStrictEqual(['session-end']);
  });

  it('a token the listener does not accept delivers nothing (401), still silent', async () => {
    const s = await start();
    writeFile(serializeConnectionFile(fileOf({ port: s.port, token: newToken() })));
    expect(quiet(await send(['stop'], payload('stop')))).toStrictEqual(SILENT);
    expect(s.got).toHaveLength(0);
  });

  const refused: [string, (port: number, token: string) => Promise<string | null>][] = [
    ['no file', () => Promise.resolve(null)],
    ['bad JSON', (port, token) => Promise.resolve(serializeConnectionFile(fileOf({ port, token })).slice(0, -1))],
    [
      'v 2',
      (port, token) => Promise.resolve(serializeConnectionFile(fileOf({ port, token })).replace('"v":1', '"v":2')),
    ],
    [
      'a token outside the charset',
      (port) =>
        Promise.resolve(
          serializeConnectionFile(fileOf({ port })).replace(/"token":"[^"]+"/, `"token":"${'!'.repeat(43)}"`),
        ),
    ],
    ['a dead pid', async (port, token) => serializeConnectionFile(fileOf({ port, token, pid: await deadPid() }))],
    [
      'a live pid that is not Pixmates (a reused pid)',
      (port, token) => Promise.resolve(serializeConnectionFile(fileOf({ port, token, pid: process.pid }))),
    ],
    ['the tombstone', () => Promise.resolve(CONNECTION_FILE_TOMBSTONE)],
    ['hooks false', (port, token) => Promise.resolve(serializeConnectionFile(fileOf({ port, token, hooks: false })))],
    [
      'a file over CONNECTION_FILE_MAX',
      (port, token) =>
        Promise.resolve(serializeConnectionFile(fileOf({ port, token })) + ' '.repeat(CONNECTION_FILE_MAX)),
    ],
    ['an empty file', () => Promise.resolve('')],
  ];

  it.each(refused)('sends nothing with %s', async (_name, file) => {
    const s = await start();
    const text = await file(s.port, s.plugin);
    if (text !== null) writeFile(text);
    expect(quiet(await send(['stop'], payload('stop')))).toStrictEqual(SILENT);
    expect(s.got).toHaveLength(0);
  });

  it.each([
    ['an unknown event', ['user-prompt-submit']],
    ['a path-like event', ['../mcp']],
    ['a different case', ['Stop']],
    ['no event', []],
    ['two events', ['stop', 'stop']],
  ])('sends nothing for %s', async (_name, args) => {
    const s = await start();
    writeFile(serializeConnectionFile(fileOf({ port: s.port, token: s.plugin })));
    expect(quiet(await send(args, payload('stop')))).toStrictEqual(SILENT);
    expect(s.got).toHaveLength(0);
  });

  // The aim is catching a hang, not timing PowerShell: the baseline is the median of 3 runs that exit before any file
  // or network call (a refused event), and the bound has a margin for a slow runner.
  it(
    'a dead port or a silent listener costs at most connect + I/O timeouts (+ margin)',
    { timeout: 120_000 },
    async () => {
      const budget = PLUGIN_SCRIPT_CONNECT_MS + PLUGIN_SCRIPT_IO_MS + TIMING_MARGIN_MS;
      const starts: number[] = [];
      for (let i = 0; i < 3; i++) {
        const start = await send(['user-prompt-submit'], payload('stop'));
        expect(quiet(start)).toStrictEqual(SILENT);
        starts.push(start.ms);
      }
      const baseline = { ms: [...starts].sort((a, b) => a - b)[1] ?? Infinity };

      writeFile(serializeConnectionFile(fileOf({ port: await freePort() })));
      const dead = await send(['session-end'], payload('session-end'));
      expect(quiet(dead)).toStrictEqual(SILENT);
      expect(dead.ms - baseline.ms).toBeLessThan(budget);

      // Accepts the connection, reads the request, never answers.
      const held: Socket[] = [];
      const silent = createServer((socket) => {
        held.push(socket);
        socket.resume();
      });
      sockets.push(silent);
      await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
      const address = silent.address();
      if (address === null || typeof address === 'string') throw new Error('no port');
      writeFile(serializeConnectionFile(fileOf({ port: address.port })));
      const hung = await send(['stop'], payload('stop'));
      for (const socket of held) socket.destroy();
      expect(quiet(hung)).toStrictEqual(SILENT);
      expect(held.length).toBeGreaterThan(0);
      expect(hung.ms - baseline.ms).toBeLessThan(budget);
    },
  );
});

const mcpJson = z
  .object({ mcpServers: z.record(z.string(), z.object({ headersHelper: z.string() }).loose()) })
  .parse(JSON.parse(readFileSync(join(PLUGIN_DIR, '.mcp.json'), 'utf8')));
const HELPER_LINE = ((): string => {
  const line = mcpJson.mcpServers[MCP_SERVER_NAME]?.headersHelper;
  if (line === undefined) throw new Error(`.mcp.json has no ${MCP_SERVER_NAME} headersHelper`);
  return line;
})();

describe.runIf(process.platform === 'win32')('mcp-headers.ps1 on Windows PowerShell (criterion 2)', () => {
  let root = '';
  let appData = '';
  let pluginRoot = '';

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'pixmates тест '));
    appData = join(root, 'App Data Роумінг');
    mkdirSync(join(appData, CONNECTION_FILE_DIR), { recursive: true });
    // A plugin cache path with spaces + Cyrillic (M4B-00: Claude Code substitutes it with backslashes).
    pluginRoot = join(root, 'плагін cache', 'pixmates', '0.1.0');
    cpSync(SCRIPTS_DIR, join(pluginRoot, 'scripts'), { recursive: true });
  });
  afterEach(() => {
    rmSync(join(appData, CONNECTION_FILE_DIR, CONNECTION_FILE_NAME), { force: true });
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const writeFile = (file: ConnectionFile): void => {
    writeFileSync(join(appData, CONNECTION_FILE_DIR, CONNECTION_FILE_NAME), serializeConnectionFile(file));
  };
  const urlEnv = (url: string | null): Record<string, string> =>
    url === null ? {} : { CLAUDE_CODE_MCP_SERVER_URL: url };
  const helper = (url: string | null): Promise<Run> =>
    run('powershell.exe', [...PS_ARGS, HEADERS], scriptEnv(appData, urlEnv(url)));
  /** Exactly what Claude Code runs: the `.mcp.json` line, plugin root substituted, through `cmd.exe /d /s /c`. */
  const helperViaCmd = (url: string, root = pluginRoot): Promise<Run> => {
    const line = HELPER_LINE.replace('${CLAUDE_PLUGIN_ROOT}', root);
    return run('cmd.exe', ['/d', '/s', '/c', `"${line}"`], scriptEnv(appData, urlEnv(url)), new Uint8Array(), true);
  };
  const header = (token: string): string => JSON.stringify({ Authorization: `Bearer ${token}` });

  it('prints the Bearer header when the URL port matches, the pid is alive and mcp is on', async () => {
    const file = fileOf({ port: 47_311, hooks: false });
    writeFile(file);
    const r = await helper('http://127.0.0.1:47311/mcp');
    expect(quiet(r)).toStrictEqual({ code: 0, stdout: header(file.token), stderr: '' });
  });

  it('the exact .mcp.json line through cmd.exe /d /s /c, plugin root with spaces + Cyrillic', async () => {
    expect(HELPER_LINE).toContain('"${CLAUDE_PLUGIN_ROOT}/scripts/mcp-headers.ps1"');
    const file = fileOf({ port: 47_398 });
    writeFile(file);
    expect(quiet(await helperViaCmd('http://127.0.0.1:47398/mcp'))).toStrictEqual({
      code: 0,
      stdout: header(file.token),
      stderr: '',
    });
    expect(quiet(await helperViaCmd('http://127.0.0.1:47311/mcp'))).toStrictEqual({
      code: 0,
      stdout: '{}',
      stderr: '',
    });
  });

  // M4B-10 review S4: cmd.exe expands `%NAME%` even inside the quotes. A lone `%` passes; a defined `%NAME%` in the
  // plugin root breaks the path, so the helper does not run and no header is printed. Only someone who can set the
  // user's environment can arrange that: same user, no new capability (README «Good to know»).
  it('a plugin root with % through cmd.exe: a lone % works, a defined %NAME% is expanded (no header)', async () => {
    const file = fileOf({ port: 47_398 });
    writeFile(file);
    const percent = join(root, '100% cache', 'pixmates');
    cpSync(SCRIPTS_DIR, join(percent, 'scripts'), { recursive: true });
    expect(quiet(await helperViaCmd('http://127.0.0.1:47398/mcp', percent))).toStrictEqual({
      code: 0,
      stdout: header(file.token),
      stderr: '',
    });
    const variable = join(root, '%APPDATA% cache', 'pixmates');
    cpSync(SCRIPTS_DIR, join(variable, 'scripts'), { recursive: true });
    const expanded = await helperViaCmd('http://127.0.0.1:47398/mcp', variable);
    expect(expanded.code).not.toBe(0);
    expect(expanded.stdout).not.toContain('Bearer');
  });

  const empty: [string, () => Promise<ConnectionFile | null>, string | null][] = [
    ['no file', () => Promise.resolve(null), 'http://127.0.0.1:47311/mcp'],
    ['mcp off', () => Promise.resolve(fileOf({ mcp: false })), 'http://127.0.0.1:47311/mcp'],
    ['another port in the URL', () => Promise.resolve(fileOf()), 'http://127.0.0.1:47312/mcp'],
    ['the default port in the URL, another in the file', () => Promise.resolve(fileOf()), 'http://127.0.0.1/mcp'],
    ['a host that is not 127.0.0.1', () => Promise.resolve(fileOf()), 'http://localhost:47311/mcp'],
    ['https', () => Promise.resolve(fileOf()), 'https://127.0.0.1:47311/mcp'],
    ['no URL', () => Promise.resolve(fileOf()), null],
    ['a URL that is not one', () => Promise.resolve(fileOf()), 'not a url'],
    ['a dead pid', async () => fileOf({ pid: await deadPid() }), 'http://127.0.0.1:47311/mcp'],
    [
      'a live pid that is not Pixmates',
      () => Promise.resolve(fileOf({ pid: process.pid })),
      'http://127.0.0.1:47311/mcp',
    ],
  ];

  it.each(empty)('prints {} with %s', async (_name, file, url) => {
    const f = await file();
    if (f !== null) writeFile(f);
    expect(quiet(await helper(url))).toStrictEqual({ code: 0, stdout: '{}', stderr: '' });
  });

  it('prints {} for a file that is not v1', async () => {
    writeFileSync(
      join(appData, CONNECTION_FILE_DIR, CONNECTION_FILE_NAME),
      serializeConnectionFile(fileOf()).replace('"v":1', '"v":2'),
    );
    expect(quiet(await helper('http://127.0.0.1:47311/mcp'))).toStrictEqual({ code: 0, stdout: '{}', stderr: '' });
  });
});
