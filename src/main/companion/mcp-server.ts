// The MCP SDK side of `POST /mcp` (ADR 018 §3). This module is the only one that imports `@modelcontextprotocol/server`;
// `mcp-route.ts` loads it with a dynamic `import()` on the first `/mcp` request, so it builds into the named chunk
// `chunks/mcp-server.js` and the SDK never sits in `index.js` (ADR 017 §3, tools/lib/dev-leak.ts). Stateless: the SDK
// builds a fresh server per request from the factory. The tools (`mcp-tools.ts`) come in as data + callbacks, so this
// chunk imports nothing of main at runtime (types only). No server `instructions` (ADR 018 §3).
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import type { McpTool } from './mcp-tools.ts';

const SERVER_INFO = { name: 'pixmates', version: '1' } as const;

function serverFactory(tools: readonly McpTool[]): McpServer {
  const server = new McpServer(SERVER_INFO);
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.inputSchema,
        // Every tool changes something in the app (a reaction, a notice, a handoff taken), none outside it.
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      // Invalid args never get here: the SDK answers them with a tool error. A throw (`McpToolRefusal`) becomes a tool
      // error with its fixed message.
      (args) => ({ content: [{ type: 'text', text: tool.call(args) }] }),
    );
  }
  return server;
}

/** The web-standard `/mcp` handler. `keepAliveMs: 0`: the 2025-era SSE answer is one event, then close (M4-00). */
export function createMcpFetch(tools: readonly McpTool[]): (request: Request) => Promise<Response> {
  const handler = createMcpHandler(() => serverFactory(tools), { responseMode: 'json', keepAliveMs: 0 });
  return (request) => handler.fetch(request);
}
