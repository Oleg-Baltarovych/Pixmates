// `POST /mcp` (ADR 018 §3): the MCP SDK is loaded on the first request only (dynamic `import()` → the named chunk
// `chunks/mcp-server.js`), so a listener that only ever serves hooks never pays for it. Once loaded it stays: main
// cannot unload a module (ADR 017). The tools are built here (`mcp-tools.ts`, main's bundle) and handed to the chunk.
import { MCP_BODY_MAX, MCP_RATE } from '../../content/dev.ts';
import { rateBucket } from './guard.ts';
import { createMcpTools, type McpTool, type McpToolDeps } from './mcp-tools.ts';
import type { WebRoute } from './server.ts';

/** The `/mcp` handler; the SDK chunk is imported on its first call and reused after. */
export function createMcpRoute(tools: readonly McpTool[]): (request: Request) => Promise<Response> {
  let loading: Promise<(request: Request) => Promise<Response>> | undefined;
  return async (request) => {
    loading ??= import('./mcp-server.ts').then(
      ({ createMcpFetch }) => createMcpFetch(tools),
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

/** The `/mcp` route: `MCP_BODY_MAX` checked by the listener before the SDK reads anything, `MCP_RATE` → `429`. */
export function mcpRoute(deps: McpToolDeps): WebRoute {
  return {
    kind: 'web',
    path: '/mcp',
    method: 'POST',
    bodyMax: MCP_BODY_MAX,
    rate: rateBucket(MCP_RATE),
    handle: createMcpRoute(createMcpTools(deps)),
  };
}
