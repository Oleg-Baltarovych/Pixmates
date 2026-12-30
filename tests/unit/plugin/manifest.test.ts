// M4B-02, criterion 1 (ADR 021 §4): the plugin and marketplace JSON files at the repo root, parsed with zod. Names and
// source; `hooks.json` = exactly the 9 hook events in exec form (no shell), async on the 6 non-ending events,
// `timeout` on `Stop` / `StopFailure`, none on `SessionEnd` (it shares Claude Code's 1.5 s budget); the `.mcp.json` url
// on `DEV_PLUGIN_PORT` with a headersHelper that `cmd.exe` runs (M4B-00 finding B); `plugin.json` version = the app's.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { DEV_PLUGIN_PORT, PLUGIN_HOOK_TIMEOUT_S } from '../../../src/content/dev.ts';
import { MCP_SERVER_NAME } from '../../../src/shared/dev-config.ts';
import {
  MARKETPLACE_NAME,
  PLUGIN_MCP_SERVER_ID,
  PLUGIN_MCP_URL,
  PLUGIN_NAME,
} from '../../../src/shared/claude-code.ts';
import { HOOK_EVENT_NAMES, HOOK_EVENTS, type HookEvent } from '../../../src/shared/hooks.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const PLUGIN_DIR = join(ROOT, 'plugins', 'pixmates');
const readJson = (...parts: string[]): unknown => JSON.parse(readFileSync(join(ROOT, ...parts), 'utf8'));
const readText = (...parts: string[]): string => readFileSync(join(PLUGIN_DIR, ...parts), 'utf8');

const appVersion = z.object({ version: z.string() }).parse(readJson('package.json')).version;

/** Events that end a turn or the process stay sync: an async hook is cancelled at exit (ADR 021 §4). */
const SYNC_EVENTS: readonly HookEvent[] = ['stop', 'stop-failure', 'session-end'];
const TIMED_EVENTS: readonly HookEvent[] = ['stop', 'stop-failure'];

/**
 * Absolute: a bare name can resolve from the current folder, which for a hook is the repo the user opened (a planted
 * `powershell.exe` would run). Claude Code blocks that lookup itself today; the plugin does not rely on it.
 */
const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
/** Exec form: no shell; `${CLAUDE_PLUGIN_ROOT}` is substituted per argument (spaces safe). */
const PS_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'] as const;
const SEND_SCRIPT = '${CLAUDE_PLUGIN_ROOT}/scripts/send.ps1';
/** Runs under `cmd.exe` on Windows (M4B-00 B): one quoted path, no shell syntax besides it. */
const HEADERS_HELPER = `${POWERSHELL} -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "\${CLAUDE_PLUGIN_ROOT}/scripts/mcp-headers.ps1"`;

const marketplaceSchema = z
  .object({
    $schema: z.string().optional(),
    name: z.literal(MARKETPLACE_NAME),
    owner: z.object({ name: z.string().min(1), url: z.url().optional() }).strict(),
    metadata: z.object({ description: z.string().min(1) }).strict(),
    plugins: z.tuple([
      z
        .object({
          name: z.literal(PLUGIN_NAME),
          source: z.literal('./plugins/pixmates'),
          description: z.string().min(1),
          category: z.string().optional(),
        })
        .strict(),
    ]),
  })
  .strict();

const pluginSchema = z
  .object({
    name: z.literal(PLUGIN_NAME),
    version: z.literal(appVersion),
    description: z.string().min(1),
    author: z.object({ name: z.string().min(1), url: z.url().optional() }).strict(),
    license: z.literal('MIT'),
    homepage: z.url(),
    repository: z.url(),
    keywords: z.array(z.string()).optional(),
    network: z.object({ hosts: z.tuple([z.literal('127.0.0.1')]) }).strict(),
  })
  .strict();

const commandHookSchema = z
  .object({
    type: z.literal('command'),
    command: z.literal(POWERSHELL),
    args: z.array(z.string()),
    async: z.literal(true).optional(),
    timeout: z.number().int().positive().optional(),
  })
  .strict();
const hooksSchema = z
  .object({
    description: z.string().optional(),
    hooks: z.record(z.string(), z.tuple([z.object({ hooks: z.tuple([commandHookSchema]) }).strict()])),
  })
  .strict();

const mcpSchema = z
  .object({
    mcpServers: z
      .object({
        [MCP_SERVER_NAME]: z.object({ type: z.literal('http'), url: z.string(), headersHelper: z.string() }).strict(),
      })
      .strict(),
  })
  .strict();

describe('marketplace + plugin manifest (M4B-02, criterion 1)', () => {
  it('the marketplace at the repo root lists one plugin, pixmates, from ./plugins/pixmates', () => {
    expect(marketplaceSchema.safeParse(readJson('.claude-plugin', 'marketplace.json')).error).toBeUndefined();
  });

  it('plugin.json names pixmates, carries the app version, allows only 127.0.0.1 and has no `engines`', () => {
    const parsed = pluginSchema.safeParse(readJson('plugins', 'pixmates', '.claude-plugin', 'plugin.json'));
    expect(parsed.error).toBeUndefined();
    expect(parsed.data?.version).toBe(appVersion);
  });
});

describe('hooks.json (M4B-02, criterion 1)', () => {
  const { hooks } = hooksSchema.parse(readJson('plugins', 'pixmates', 'hooks', 'hooks.json'));
  const handler = (event: HookEvent): z.infer<typeof commandHookSchema> => {
    const group = hooks[HOOK_EVENT_NAMES[event]];
    if (group === undefined) throw new Error(`no ${HOOK_EVENT_NAMES[event]} hook`);
    return group[0].hooks[0];
  };

  it('registers exactly the 9 hook events, one group each with no matcher', () => {
    expect(Object.keys(hooks).toSorted()).toStrictEqual(HOOK_EVENTS.map((e) => HOOK_EVENT_NAMES[e]).toSorted());
  });

  it.each(HOOK_EVENTS)('%s runs send.ps1 with its kebab path in exec form', (event) => {
    expect(handler(event).args).toStrictEqual([...PS_ARGS, SEND_SCRIPT, event]);
  });

  it.each(HOOK_EVENTS)('%s is async unless it ends a turn or the process', (event) => {
    expect(handler(event).async ?? false).toBe(!SYNC_EVENTS.includes(event));
  });

  it.each(HOOK_EVENTS)('%s has a timeout only on Stop / StopFailure (SessionEnd shares the 1.5 s budget)', (event) => {
    expect(handler(event).timeout).toBe(TIMED_EVENTS.includes(event) ? PLUGIN_HOOK_TIMEOUT_S : undefined);
  });
});

describe('.mcp.json (M4B-02, criterion 1)', () => {
  const { mcpServers } = mcpSchema.parse(readJson('plugins', 'pixmates', '.mcp.json'));
  const server = mcpServers[MCP_SERVER_NAME];

  it('points at 127.0.0.1 on DEV_PLUGIN_PORT, overridable by PIXMATES_MCP_PORT', () => {
    expect(server.url).toBe(PLUGIN_MCP_URL);
    expect(server.url).toContain(`:-${String(DEV_PLUGIN_PORT)}}`);
  });

  it('/mcp lists it as plugin:<plugin>:<server key> (M4B-00 probe), the name settings show', () => {
    expect(Object.keys(mcpServers)).toEqual([MCP_SERVER_NAME]);
    expect(PLUGIN_MCP_SERVER_ID).toBe(`plugin:${PLUGIN_NAME}:${MCP_SERVER_NAME}`);
    expect(PLUGIN_MCP_SERVER_ID).toBe('plugin:pixmates:pixmates');
  });

  it('gets its header from mcp-headers.ps1, one command line cmd.exe runs', () => {
    expect(server.headersHelper).toBe(HEADERS_HELPER);
  });
});

describe('plugin scripts (ADR 021 §4: ASCII only, LF)', () => {
  it.each(['send.ps1', 'mcp-headers.ps1'])('%s exists, ASCII only, no CR', (name) => {
    const text = readText('scripts', name);
    expect(text.length).toBeGreaterThan(0);
    expect(/^[\t\n\x20-\x7e]*$/.test(text)).toBe(true);
  });
});
