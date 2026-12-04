// `POST /mcp` (ADR 018 §3): the MCP SDK is loaded on the first request only (dynamic `import()` → the named chunk
// `chunks/mcp-server.js`), so a listener that only ever serves hooks never pays for it. Once loaded it stays: main
// cannot unload a module (ADR 017).

/** The `/mcp` handler; the SDK chunk is imported on its first call and reused after. */
export function createMcpRoute(): (request: Request) => Promise<Response> {
  let loading: Promise<(request: Request) => Promise<Response>> | undefined;
  return async (request) => {
    loading ??= import('./mcp-server.ts').then(
      ({ createMcpFetch }) => createMcpFetch(),
      (error: unknown) => {
        // A failed load is retried by the next request instead of failing every later one.
        loading = undefined;
        throw error;
      },
    );
    const fetch = await loading;
    return fetch(request);
  };
}
