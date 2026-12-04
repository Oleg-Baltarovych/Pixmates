// The MCP SDK side of `POST /mcp` (ADR 018 §3). This module is the only one that imports `@modelcontextprotocol/server`;
// `mcp-route.ts` loads it with a dynamic `import()` on the first `/mcp` request, so it builds into the named chunk
// `chunks/mcp-server.js` and the SDK never sits in `index.js` (ADR 017 §3, tools/lib/dev-leak.ts). Stateless: the SDK
// builds a fresh server per request from `serverFactory`.
// M4-01 spike: one trivial tool (`ping`); M4-11 replaces it with `say`, `emote`, `notify`, `get_handoff`.
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

const SERVER_INFO = { name: 'pixmates', version: '1' } as const;

function serverFactory(): McpServer {
  const server = new McpServer(SERVER_INFO);
  server.registerTool(
    'ping',
    { description: 'Answers pong.', inputSchema: z.strictObject({}), annotations: { readOnlyHint: true } },
    () => ({ content: [{ type: 'text', text: 'pong' }] }),
  );
  return server;
}

/** The web-standard `/mcp` handler. `keepAliveMs: 0`: the 2025-era SSE answer is one event, then close (M4-00). */
export function createMcpFetch(): (request: Request) => Promise<Response> {
  const handler = createMcpHandler(serverFactory, { responseMode: 'json', keepAliveMs: 0 });
  return (request) => handler.fetch(request);
}
