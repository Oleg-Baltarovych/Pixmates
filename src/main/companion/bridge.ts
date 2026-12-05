// Node `http` ↔ web-standard `Request` / `Response` (ADR 018 §3: our own bridge, not `@modelcontextprotocol/node`,
// which pulls Hono). Both bodies stream: the request body goes to the handler unread (the MCP SDK bounds what it reads,
// `maxRequestBodySize`), and the response body is piped through as it comes, because the SDK answers 2025-era
// clients with a short SSE stream (one event, then close; M4-00), not a JSON body.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/**
 * The request body as a web stream, read from the socket only as the handler pulls (one chunk queued at most). A
 * cancel (or the end of the exchange, {@link toWebRequest}) stops reading and drains the rest: it never destroys the
 * request, whose socket must stay up for the answer (a destroyed one would reach the client as a reset, not a status).
 */
function streamOf(req: IncomingMessage): { body: ReadableStream<Uint8Array<ArrayBuffer>>; release(): void } {
  let released = false;
  let onData: ((chunk: Buffer) => void) | undefined;
  let onEnd: (() => void) | undefined;
  let onError: ((error: Error) => void) | undefined;
  let onClose: (() => void) | undefined;
  const release = (): void => {
    if (released) return;
    released = true;
    if (onData !== undefined) req.off('data', onData);
    if (onEnd !== undefined) req.off('end', onEnd);
    if (onError !== undefined) req.off('error', onError);
    if (onClose !== undefined) req.off('close', onClose);
    // No `data` listener is left, so a flowing request discards what still arrives.
    req.resume();
  };
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      // No `setEncoding` is ever called on it, so a Node request stream yields Buffers (typings say `any`).
      onData = (chunk) => {
        controller.enqueue(new Uint8Array(chunk));
        if ((controller.desiredSize ?? 0) <= 0) req.pause();
      };
      onEnd = () => {
        release();
        controller.close();
      };
      onError = (error) => {
        release();
        controller.error(error);
      };
      onClose = () => {
        // Closed before its end (`end` releases first): the client went away mid-body.
        release();
        controller.error(new Error('request closed before its end'));
      };
      req.on('data', onData).on('end', onEnd).on('error', onError).on('close', onClose).pause();
    },
    pull() {
      if (!released) req.resume();
    },
    cancel() {
      release();
    },
  });
  return { body, release };
}

/**
 * A web `Request` for a Node request on the loopback listener (`url` = the request target, path + query). Its
 * `signal` aborts when the response closes before it finished (the client went away); once the response is done, a
 * body the handler left unread is drained.
 */
export function toWebRequest(req: IncomingMessage, res: ServerResponse, origin: string): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  const method = req.method ?? 'GET';
  const hasBody = method !== 'GET' && method !== 'HEAD';
  const stream = hasBody ? streamOf(req) : undefined;
  const abort = new AbortController();
  res.once('close', () => {
    stream?.release();
    if (!res.writableFinished) abort.abort();
  });
  return new Request(new URL(req.url ?? '/', origin), {
    method,
    headers,
    signal: abort.signal,
    ...(stream === undefined ? {} : { body: stream.body, duplex: 'half' as const }),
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
