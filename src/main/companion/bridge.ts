// Node `http` ↔ web-standard `Request` / `Response` (ADR 018 §3: our own bridge, not `@modelcontextprotocol/node`,
// which pulls Hono). The request body arrives already read and capped by the listener (`server.ts`, the route's
// `bodyMax`, M4-09), so the SDK never reads past our cap; the response body is piped through as it comes, because the
// SDK answers 2025-era clients with a short SSE stream (one event, then close; M4-00), not a JSON body.
import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * Credentials the listener already checked; the SDK never needs them, so they stay in the listener (the Bearer token
 * would otherwise sit in every `Request` the SDK holds, M4-09 security review m3).
 */
const STRIPPED = new Set(['authorization', 'cookie', 'proxy-authorization']);

/**
 * A web `Request` for a Node request on the loopback listener (`url` = the request target, path + query) with the body
 * the listener read, without the `STRIPPED` headers. Its `signal` aborts when the response closes before it finished
 * (the client went away).
 */
export function toWebRequest(
  req: IncomingMessage,
  res: ServerResponse,
  origin: string,
  body: Uint8Array<ArrayBuffer>,
): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    // Node lower-cases incoming header names.
    if (value === undefined || STRIPPED.has(name)) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  const method = req.method ?? 'GET';
  const abort = new AbortController();
  res.once('close', () => {
    if (!res.writableFinished) abort.abort();
  });
  const hasBody = method !== 'GET' && method !== 'HEAD';
  return new Request(new URL(req.url ?? '/', origin), {
    method,
    headers,
    signal: abort.signal,
    ...(hasBody ? { body } : {}),
  });
}

/**
 * Writes a web `Response` to a Node response: status, headers, then the body streamed to the end. A response that
 * closes first (the client went away, or the listener's `close` dropped the socket), or had closed before this ran,
 * cancels the body's reader, which also ends a read still pending, so this always settles; that is not an error worth
 * reporting. The reader is cancelled on every exit, so the body never outlives the response.
 * Not `pipeline(Readable.from(body), res)`: its teardown waits for the pending read, so with a body that had nothing
 * more to send it never settled and held the listener's `close` (M4-25 finding 5).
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
  const reader: ReadableStreamDefaultReader<Uint8Array> = response.body.getReader();
  const onClose = (): void => {
    reader.cancel().catch(() => undefined);
  };
  res.once('close', onClose);
  // The client may have left while the route was still answering: `close` already fired, and a body with nothing
  // more to send would hold the read (and the listener's `close`) forever.
  if (res.destroyed || res.closed) onClose();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || res.destroyed) break;
      if (!res.write(value)) await drained(res);
    }
    if (!res.destroyed) res.end();
  } catch {
    // The source failed mid-stream; nothing is left to answer.
    res.destroy();
  } finally {
    res.off('close', onClose);
    // A loop left on `res.destroyed` runs before that `close` event; a finished body ignores the cancel.
    reader.cancel().catch(() => undefined);
  }
}

/** Resolves on `drain`, or on `close` (the reader is cancelled then, so the next read ends). */
function drained(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      res.off('drain', done).off('close', done);
      resolve();
    };
    res.once('drain', done).once('close', done);
  });
}
