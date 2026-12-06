// M4-07 (ADR 018 §5): the Claude Code snippets the settings page shows (masked) and «Copy» puts on the clipboard (real
// token). Formats per code.claude.com/docs/en/hooks and /mcp: `hooks → <Event> → [{hooks: [http handler]}]` for the 9
// events (no matcher: every occurrence; `Stop` has no matcher support), `timeout` = `HOOK_TIMEOUT_S` seconds; one
// `claude mcp add --transport http … --scope user --header "Authorization: Bearer …"` line.
import { describe, expect, it } from 'vitest';
import { HOOK_TIMEOUT_S } from '../../../src/content/dev.ts';
import {
  devSnippets,
  hooksConfig,
  hooksSnippet,
  maskToken,
  mcpAddLine,
  MCP_SERVER_NAME,
  TOKEN_MASK,
} from '../../../src/shared/dev-config.ts';
import { HOOK_EVENT_NAMES, HOOK_EVENTS } from '../../../src/shared/hooks.ts';

/**
 * base64url and 43 chars like the real `devToken`, one repeated letter so its entropy is 0 and no secret scanner
 * (gitleaks generic-api-key: entropy > 3.5) flags it (M4-07 security review).
 */
const TOKEN = 'a'.repeat(43);
const PORT = 49_731;

describe('hooksSnippet', () => {
  it('matches the snapshot (all 9 events, http handlers, timeout, bearer header)', () => {
    expect(hooksSnippet({ port: PORT, token: TOKEN })).toMatchSnapshot();
  });

  it('is the settings.json shape: one group per event, no matcher, one http handler on that event’s path', () => {
    const { hooks } = JSON.parse(hooksSnippet({ port: PORT, token: TOKEN })) as ReturnType<typeof hooksConfig>;
    expect(Object.keys(hooks)).toEqual(HOOK_EVENTS.map((e) => HOOK_EVENT_NAMES[e]));
    for (const event of HOOK_EVENTS) {
      expect(hooks[HOOK_EVENT_NAMES[event]]).toStrictEqual([
        {
          hooks: [
            {
              type: 'http',
              url: `http://127.0.0.1:${String(PORT)}/hook/${event}`,
              headers: { Authorization: `Bearer ${TOKEN}` },
              timeout: HOOK_TIMEOUT_S,
            },
          ],
        },
      ]);
    }
  });

  it('parses back to hooksConfig', () => {
    expect(JSON.parse(hooksSnippet({ port: PORT, token: TOKEN }))).toStrictEqual(
      hooksConfig({ port: PORT, token: TOKEN }),
    );
  });
});

describe('mcpAddLine', () => {
  it('matches the snapshot (real and masked)', () => {
    expect(mcpAddLine({ port: PORT, token: TOKEN })).toMatchSnapshot();
    expect(mcpAddLine({ port: PORT, token: TOKEN_MASK })).toMatchSnapshot();
  });

  it('is one line registering the user-scope http server at /mcp', () => {
    expect(mcpAddLine({ port: PORT, token: TOKEN })).toBe(
      `claude mcp add --transport http ${MCP_SERVER_NAME} http://127.0.0.1:${String(PORT)}/mcp --scope user ` +
        `--header "Authorization: Bearer ${TOKEN}"`,
    );
  });
});

describe('masking (the token never crosses IPC: the page shows masked snippets)', () => {
  it('maskToken shows no character run of the token', () => {
    expect(maskToken(TOKEN)).toBe(TOKEN_MASK);
    expect(maskToken('')).toBeNull();
    expect(maskToken(null)).toBeNull();
    for (const ch of new Set(TOKEN)) expect(TOKEN_MASK).not.toContain(ch);
  });

  it('masked snippets never contain the token or any 4-character piece of it', () => {
    const snippets = devSnippets(PORT, maskToken(TOKEN));
    if (snippets.kind !== 'ready') throw new Error('a token masks to the mask');
    const masked = [snippets.hooks, snippets.mcpAdd];
    for (const text of masked) {
      expect(text).not.toContain(TOKEN);
      for (let i = 0; i + 4 <= TOKEN.length; i += 1) expect(text).not.toContain(TOKEN.slice(i, i + 4));
      expect(text).toContain(`Bearer ${TOKEN_MASK}`);
    }
  });

  it('a masked snippet differs from the real one only in the token', () => {
    const real = hooksSnippet({ port: PORT, token: TOKEN });
    expect(hooksSnippet({ port: PORT, token: TOKEN_MASK })).toBe(real.replaceAll(TOKEN, TOKEN_MASK));
    expect(mcpAddLine({ port: PORT, token: TOKEN_MASK })).toBe(
      mcpAddLine({ port: PORT, token: TOKEN }).replace(TOKEN, TOKEN_MASK),
    );
  });
});

describe('inputs are checked (a programming error, never user text)', () => {
  it.each([0, -1, 65_536, 1.5, Number.NaN])('port %s → throws', (port) => {
    expect(() => hooksSnippet({ port, token: TOKEN })).toThrow(RangeError);
    expect(() => mcpAddLine({ port, token: TOKEN })).toThrow(RangeError);
  });

  it.each(['', 'a"b', 'a b', 'tok$en', 'a`b', 'a\nb', 'tök'])('token %j → throws', (token) => {
    expect(() => hooksSnippet({ port: PORT, token })).toThrow(RangeError);
    expect(() => mcpAddLine({ port: PORT, token })).toThrow(RangeError);
  });

  it('accepts the port range ends', () => {
    expect(mcpAddLine({ port: 1, token: TOKEN })).toContain('http://127.0.0.1:1/mcp ');
    expect(mcpAddLine({ port: 65_535, token: TOKEN })).toContain('http://127.0.0.1:65535/mcp ');
  });
});

describe('devSnippets (the no-token state is a result, never a throw: it runs in an IPC handler)', () => {
  it.each([null, '', maskToken(null), maskToken('')])('token %j → no-token', (token) => {
    expect(devSnippets(PORT, token)).toEqual({ kind: 'no-token' });
  });

  it('a token (real or masked) → both snippets', () => {
    for (const token of [TOKEN, TOKEN_MASK, maskToken(TOKEN)]) {
      if (token === null) throw new Error('a token masks to the mask');
      expect(devSnippets(PORT, token)).toEqual({
        kind: 'ready',
        hooks: hooksSnippet({ port: PORT, token }),
        mcpAdd: mcpAddLine({ port: PORT, token }),
      });
    }
  });

  it('a bad port is still a programming error', () => {
    expect(() => devSnippets(0, TOKEN)).toThrow(RangeError);
  });
});
