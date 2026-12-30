// `POST /mcp` (ADR 018 §3, M4-01 review): the SDK chunk is imported on the first request; a failed import is retried by
// the next request instead of failing every later one, and a loaded chunk is reused.
import { afterEach, describe, expect, it, vi } from 'vitest';

const MCP_SERVER = '../../../src/main/companion/mcp-server.ts';

afterEach(() => {
  vi.doUnmock(MCP_SERVER);
  vi.resetModules();
});

describe('createMcpRoute', () => {
  it('retries the SDK chunk import after a failed load, then reuses the loaded handler', async () => {
    let imports = 0;
    const fetch = vi.fn<(request: Request, via: string) => Promise<Response>>(() =>
      Promise.resolve(new Response(null, { status: 202 })),
    );
    vi.doMock(MCP_SERVER, () => {
      imports++;
      if (imports === 1) throw new Error('chunk missing');
      return { createMcpFetch: () => fetch };
    });
    const { createMcpRoute } = await import('../../../src/main/companion/mcp-route.ts');
    const route = createMcpRoute([]);
    const request = (): Request => new Request('http://127.0.0.1/mcp', { method: 'POST' });

    await expect(route(request(), 'manual')).rejects.toThrow();
    expect((await route(request(), 'plugin')).status).toBe(202);
    expect((await route(request(), 'manual')).status).toBe(202);
    expect(imports).toBe(2);
    expect(fetch).toHaveBeenCalledTimes(2);
    // The via reaches the chunk's handler with each request (the tools signal with it).
    expect(fetch.mock.calls.map((call) => call.slice(1))).toEqual([['plugin'], ['manual']]);
  });
});
