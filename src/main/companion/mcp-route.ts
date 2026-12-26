// `POST /mcp` (ADR 018 §3): the MCP SDK is loaded on the first request only (dynamic `import()` → the named chunk
// `chunks/mcp-server.js`), so a listener that only ever serves hooks never pays for it. Once loaded it stays: main
// cannot unload a module (ADR 017). The tools are built here (`mcp-tools.ts`, main's bundle) and handed to the chunk.
// A body with a `__proto__` key anywhere is refused here, before the SDK (M4-11 review m4): the SDK's zod `record`
// for tool `arguments` drops such a key silently, so no tool schema could see it and refuse the call.
import { MCP_BODY_MAX, MCP_RATE } from '../../content/dev.ts';
import type { TokenVia } from '../../shared/claude-code.ts';
import { rateBucket } from './guard.ts';
import { createMcpTools, type McpTool, type McpToolDeps } from './mcp-tools.ts';
import type { WebRoute } from './server.ts';

/** JSON-RPC «Invalid params» (the code the SDK uses for bad params). */
const INVALID_PARAMS = -32602;
export const PROTO_KEY_REFUSAL = 'Invalid params: a __proto__ key is not allowed.';

/**
 * The JSON-RPC id of a body that has a `__proto__` key at any depth (a number / string id, else null); undefined when
 * it has none or is not JSON (the SDK answers that). The body is already capped by the listener (`MCP_BODY_MAX`).
 */
function protoKeyRequestId(text: string): string | number | null | undefined {
  // An object, not a `let`: the reviver's write is invisible to control-flow narrowing.
  const seen = { protoKey: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text, (key, value: unknown) => {
      if (key === '__proto__') seen.protoKey = true;
      return value;
    });
  } catch {
    return undefined;
  }
  if (!seen.protoKey) return undefined;
  const id = typeof parsed === 'object' && parsed !== null && 'id' in parsed ? parsed.id : null;
  return typeof id === 'string' || typeof id === 'number' ? id : null;
}

/** The fixed `400` JSON-RPC error for a body with a `__proto__` key; nothing of the body is echoed but its id. */
const protoKeyResponse = (id: string | number | null): Response =>
  Response.json({ jsonrpc: '2.0', id, error: { code: INVALID_PARAMS, message: PROTO_KEY_REFUSAL } }, { status: 400 });

type McpFetch = (request: Request, via: TokenVia) => Promise<Response>;

/** The `/mcp` handler; the SDK chunk is imported on its first call and reused after. */
export function createMcpRoute(tools: readonly McpTool[]): McpFetch {
  let loading: Promise<McpFetch> | undefined;
  return async (request, via) => {
    const refusedId = protoKeyRequestId(await request.clone().text());
    if (refusedId !== undefined) return protoKeyResponse(refusedId);
    loading ??= import('./mcp-server.ts').then(
      ({ createMcpFetch }) => createMcpFetch(tools),
      (error: unknown) => {
        // A failed load is retried by the next request instead of failing every later one.
        loading = undefined;
        throw error;
      },
    );
    const fetch = await loading;
    return fetch(request, via);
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
