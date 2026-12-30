// M4B-01 (ADR 021 §1, §4): the connection file contract `v1` that main writes and the plugin scripts read, the
// install / update / uninstall commands settings show, and the plugin MCP url. Pure, Electron-free.
import { describe, expect, it } from 'vitest';
import { CONNECTION_FILE_MAX, DEV_PLUGIN_PORT } from '../../../src/content/dev.ts';
import {
  CLAUDE_CODE_COMMANDS,
  CONNECTION_FILE_DIR,
  CONNECTION_FILE_NAME,
  connectionFileSchema,
  MARKETPLACE_NAME,
  PLUGIN_ID,
  PLUGIN_MCP_PORT_VAR,
  PLUGIN_MCP_URL,
  PLUGIN_NAME,
  parseConnectionFile,
  serializeConnectionFile,
  type ConnectionFile,
} from '../../../src/shared/claude-code.ts';

/** 43 base64url characters like a real per-start token, one repeated letter (entropy 0: no secret-scanner hit). */
const TOKEN = 'b'.repeat(43);
const FILE: ConnectionFile = { v: 1, port: DEV_PLUGIN_PORT, token: TOKEN, pid: 4_242, hooks: true, mcp: false };
const json = (value: unknown): string => JSON.stringify(value);

describe('connection file v1 (ADR 021 §1)', () => {
  it('serializes to the exact compact shape, keys in contract order', () => {
    expect(serializeConnectionFile(FILE)).toBe(
      `{"v":1,"port":47311,"token":"${TOKEN}","pid":4242,"hooks":true,"mcp":false}`,
    );
  });

  it('serializes its own keys only, whatever order or extras the input object has', () => {
    const shuffled = { mcp: true, hooks: false, pid: 7, token: TOKEN, port: 1, v: 1 } as const;
    expect(serializeConnectionFile(shuffled)).toBe(
      `{"v":1,"port":1,"token":"${TOKEN}","pid":7,"hooks":false,"mcp":true}`,
    );
  });

  it('round-trips through parse', () => {
    expect(parseConnectionFile(serializeConnectionFile(FILE))).toStrictEqual(FILE);
  });

  it('the largest valid file fits CONNECTION_FILE_MAX', () => {
    const max = serializeConnectionFile({ ...FILE, port: 65_535, pid: 0xffff_ffff, hooks: true, mcp: true });
    expect(max.length).toBeLessThan(CONNECTION_FILE_MAX);
  });

  it.each([
    ['v 2', { ...FILE, v: 2 }],
    ['v as a string', { ...FILE, v: '1' }],
    ['port 0', { ...FILE, port: 0 }],
    ['port 65536', { ...FILE, port: 65_536 }],
    ['port not an integer', { ...FILE, port: 47_311.5 }],
    ['token 42 chars', { ...FILE, token: 'b'.repeat(42) }],
    ['token 44 chars', { ...FILE, token: 'b'.repeat(44) }],
    ['token outside base64url', { ...FILE, token: `${'b'.repeat(42)}=` }],
    ['token with a quote', { ...FILE, token: `${'b'.repeat(42)}"` }],
    ['pid 0', { ...FILE, pid: 0 }],
    ['pid negative', { ...FILE, pid: -1 }],
    ['pid over a DWORD', { ...FILE, pid: 0x1_0000_0000 }],
    ['hooks as a string', { ...FILE, hooks: 'true' }],
    ['both features off', { ...FILE, hooks: false, mcp: false }],
    ['an extra key', { ...FILE, extra: 1 }],
    ['a missing key', { v: 1, port: 1, token: TOKEN, pid: 1, hooks: true }],
  ])('schema and parse refuse %s', (_name, value) => {
    expect(connectionFileSchema.safeParse(value).success).toBe(false);
    expect(parseConnectionFile(json(value))).toBeNull();
  });

  it.each([
    ['empty text', ''],
    ['bad JSON', '{"v":1,'],
    ['a JSON array', '[1]'],
    ['JSON null', 'null'],
    ['over the size cap', json(FILE) + ' '.repeat(CONNECTION_FILE_MAX)],
  ])('parse refuses %s without throwing', (_name, text) => {
    expect(parseConnectionFile(text)).toBeNull();
  });

  it('serialize throws on an invalid file (a programming error), never writes it', () => {
    expect(() => serializeConnectionFile({ ...FILE, token: 'short' })).toThrow();
    expect(() => serializeConnectionFile({ ...FILE, hooks: false, mcp: false })).toThrow();
  });

  it('lives at <appData>/Pixmates/claude-code.json (never userData)', () => {
    expect([CONNECTION_FILE_DIR, CONNECTION_FILE_NAME]).toStrictEqual(['Pixmates', 'claude-code.json']);
  });
});

describe('Claude Code plugin commands and MCP url (ADR 021 §3, §4)', () => {
  it('names the plugin and the marketplace pixmates', () => {
    expect(PLUGIN_NAME).toBe('pixmates');
    expect(MARKETPLACE_NAME).toBe('pixmates');
    expect(PLUGIN_ID).toBe('pixmates@pixmates');
  });

  it('install is two constant commands, the marketplace one sparse (plan rev. 2 item 1)', () => {
    expect(CLAUDE_CODE_COMMANDS.marketplace).toBe(
      'claude plugin marketplace add Oleg-Baltarovych/pixmates --sparse .claude-plugin plugins',
    );
    expect(CLAUDE_CODE_COMMANDS.install).toBe('claude plugin install pixmates@pixmates');
  });

  it('update and uninstall name the same plugin and marketplace', () => {
    expect(CLAUDE_CODE_COMMANDS.update).toStrictEqual([
      'claude plugin marketplace update pixmates',
      'claude plugin update pixmates@pixmates',
    ]);
    expect(CLAUDE_CODE_COMMANDS.uninstall).toStrictEqual([
      'claude plugin uninstall pixmates@pixmates',
      'claude plugin marketplace remove pixmates',
    ]);
  });

  it('no command carries a character a shell would expand or split on', () => {
    const all = [
      CLAUDE_CODE_COMMANDS.marketplace,
      CLAUDE_CODE_COMMANDS.install,
      ...CLAUDE_CODE_COMMANDS.update,
      ...CLAUDE_CODE_COMMANDS.uninstall,
    ];
    for (const command of all) expect(command).toMatch(/^claude plugin [A-Za-z0-9 @./_-]+$/);
  });

  it('the plugin MCP url is loopback on DEV_PLUGIN_PORT, overridable by one user variable', () => {
    expect(PLUGIN_MCP_PORT_VAR).toBe('PIXMATES_MCP_PORT');
    expect(PLUGIN_MCP_URL).toBe(`http://127.0.0.1:\${PIXMATES_MCP_PORT:-${String(DEV_PLUGIN_PORT)}}/mcp`);
  });
});
