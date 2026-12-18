// The guard's Bearer rung with two accepted credentials (ADR 021 §2, plan M4b criterion 3): the stored token →
// `via: manual`, the per-start plugin token → `via: plugin`, anything else → 401. The presented token is compared with
// every accepted digest (no early exit on a match), and the token list is read per request, so a rotated plugin token
// applies from the next request. On plain values (no socket); the socket path is `companion-server.test.ts`.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type AcceptedToken, createGuard, type GuardRoute } from '../../../src/main/companion/guard.ts';

// Hoisted above the import: the guard sees this `timingSafeEqual`, which counts its calls.
const compares = vi.hoisted(() => ({ count: 0 }));
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return {
    ...actual,
    timingSafeEqual: (a: NodeJS.ArrayBufferView, b: NodeJS.ArrayBufferView): boolean => {
      compares.count++;
      return actual.timingSafeEqual(a, b);
    },
  };
});

const PORT = 47_311;
const MANUAL = 'm'.repeat(43);
const PLUGIN = 'p'.repeat(43);

const route: GuardRoute = {
  kind: 'web',
  path: '/mcp',
  method: 'POST',
  bodyMax: 1024,
  rate: { take: () => true },
};

function guardOver(tokens: () => readonly AcceptedToken[]) {
  const guard = createGuard({ routes: () => [route], port: PORT, tokens });
  return (authorization: string | undefined) =>
    guard.check({
      method: 'POST',
      path: '/mcp',
      host: `127.0.0.1:${String(PORT)}`,
      origin: undefined,
      authorization,
      contentType: 'application/json',
      contentLength: 2,
      now: 0,
    });
}

const both = (): readonly AcceptedToken[] => [
  { token: MANUAL, via: 'manual' },
  { token: PLUGIN, via: 'plugin' },
];

afterEach(() => {
  compares.count = 0;
});

describe('two accepted tokens (criterion 3)', () => {
  it('the stored token is served as via manual, the plugin token as via plugin', () => {
    const check = guardOver(both);
    expect(check(`Bearer ${MANUAL}`)).toEqual({ kind: 'serve', route, via: 'manual' });
    expect(check(`Bearer ${PLUGIN}`)).toEqual({ kind: 'serve', route, via: 'plugin' });
  });

  it.each([
    ['another token', `Bearer ${'x'.repeat(43)}`],
    ['a plugin token prefix', `Bearer ${PLUGIN.slice(0, -1)}`],
    ['the plugin token with a suffix', `Bearer ${PLUGIN}x`],
    ['both tokens glued', `Bearer ${MANUAL}${PLUGIN}`],
    ['no Bearer prefix', PLUGIN],
    ['an empty Bearer', 'Bearer '],
    ['no header', undefined],
  ])('%s → 401', (_name, authorization) => {
    expect(guardOver(both)(authorization)).toEqual({ kind: 'reject', status: 401 });
  });

  it('no accepted token at all → 401 for any Bearer', () => {
    expect(guardOver(() => [])(`Bearer ${MANUAL}`)).toEqual({ kind: 'reject', status: 401 });
  });

  it.each([
    ['the first token', MANUAL],
    ['the last token', PLUGIN],
    ['no token', 'x'.repeat(43)],
  ])('compares every accepted digest when the Bearer matches %s (no early exit)', (_name, token) => {
    guardOver(both)(`Bearer ${token}`);
    expect(compares.count).toBe(2);
  });

  it('reads the token list per request: a rotated plugin token applies from the next request', () => {
    let plugin = PLUGIN;
    const check = guardOver(() => [
      { token: MANUAL, via: 'manual' },
      { token: plugin, via: 'plugin' },
    ]);
    expect(check(`Bearer ${PLUGIN}`)).toMatchObject({ kind: 'serve', via: 'plugin' });
    plugin = 'q'.repeat(43);
    expect(check(`Bearer ${PLUGIN}`)).toEqual({ kind: 'reject', status: 401 });
    expect(check(`Bearer ${plugin}`)).toMatchObject({ kind: 'serve', via: 'plugin' });
    expect(check(`Bearer ${MANUAL}`)).toMatchObject({ kind: 'serve', via: 'manual' });
  });
});
