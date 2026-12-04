// Node `http` ↔ web-standard `Request` / `Response` (ADR 018 §3: our own bridge, not `@modelcontextprotocol/node`,
// which pulls Hono). Both bodies stream: the request body goes to the handler unread (the MCP SDK bounds what it reads,
// `maxRequestBodySize`), and the response body is piped through as it comes, because the SDK answers 2025-era
// clients with a short SSE stream (one event, then close; M4-00), not a JSON body.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** The request body as a web stream, read from the socket only as the handler pulls (unbuffered). */
function streamOf(req: IncomingMessage): ReadableStream<Uint8Array<ArrayBuffer>> {
  // No `setEncoding` is ever called on it, so a Node request stream yields Buffers (Readable typings say `any`).
  const chunks = (req as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  return new ReadableStream({
    async pull(controller) {
      const next = await chunks.next();
      if (next.done === true) controller.close();
      else controller.enqueue(new Uint8Array(next.value));
    },
    async cancel() {
      await chunks.return?.();
    },
  });
}

/** A web `Request` for a Node request on the loopback listener (`url` = the request target, path + query). */
export function toWebRequest(req: IncomingMessage, origin: string): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  const method = req.method ?? 'GET';
  const hasBody = method !== 'GET' && method !== 'HEAD';
  return new Request(new URL(req.url ?? '/', origin), {
    method,
    headers,
    ...(hasBody ? { body: streamOf(req), duplex: 'half' as const } : {}),
  });
}

/**
 * Writes a web `Response` to a Node response: status, headers, then the body streamed to the end. A client that goes
 * away mid-stream cancels the source (`pipeline`); that is not an error worth reporting, so it resolves either way.
 */
export async function sendWebResponse(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, name) => {
    res.setHeader(name, value);
  });
  if (response.body === null) {
    res.end();
    return;
  }
  try {
    await pipeline(Readable.from(response.body), res);
  } catch {
    // The peer closed the connection before the end of the stream; nothing is left to answer.
    res.destroy();
  }
}
