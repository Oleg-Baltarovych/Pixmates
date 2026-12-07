// The 4 tools of Pixmates' MCP server (ADR 018 §3, §6; SPEC §7): `say`, `emote`, `notify`, `get_handoff`. Built here,
// in main's own bundle, and handed to the lazy SDK chunk (`mcp-server.ts`) as plain data + callbacks, so the chunk
// imports nothing of main but types. Each tool has a strict, bounded zod schema (unknown keys refused), a short fixed
// description and a fixed or minimal result; nothing from the wire reaches a prompt or a log:
// - `say` / `notify` text is raw-capped, then cleaned (`cleanedText`), held for the notice (`pending-quotes.ts`) and
//   dispatched as an `mcp` dev signal; it is never stored in history or sent to a model;
// - `get_handoff` takes the oldest ready handoff once (`HandoffSource`, the DB from M4-12) and returns the user's own
//   text, written for Claude Code.
import { z } from 'zod';
import { CHAT_EMOTIONS } from '../../content/ai-actions.ts';
import { MCP_SAY_MAX, MCP_SAY_RATE, NOTIFY_TITLE_MAX } from '../../content/dev.ts';
import { type DevSignal, NOTIFY_LEVELS } from '../../core/dev/signals.ts';
import { cleanFactText } from '../../shared/text.ts';
import { cleanedText } from '../../shared/tools.ts';
import { rateBucket } from './guard.ts';
import type { PendingQuotes } from './pending-quotes.ts';

export const MCP_TOOL_NAMES = ['say', 'emote', 'notify', 'get_handoff'] as const;
export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

/** One handoff as `get_handoff` hands it over (SPEC §7: `title`, `body`, `created_at`, the external-data flag). */
export interface HandoffTake {
  readonly title: string;
  readonly body: string;
  /** Epoch ms. */
  readonly createdAt: number;
  /** Drafted after external data entered the conversation (SPEC §7 `drafted_after_external_data`). */
  readonly tainted: boolean;
}

/** The handoff queue as `get_handoff` sees it; M4-12 implements it on the DB (`takeOldest`: one atomic update). */
export interface HandoffSource {
  /** The oldest ready, unexpired handoff, marked taken; null when none is ready. */
  takeOldest(now: number): HandoffTake | null;
}

/** No queue yet (until M4-12 wires the DB): every `get_handoff` answers «none». */
export const NO_HANDOFFS: HandoffSource = { takeOldest: () => null };

export interface McpToolDeps {
  /** Clock (ms) for the `say` rate. */
  readonly now: () => number;
  /** Wall clock (epoch ms) for the handoff queue (TTL, `taken_at`). */
  readonly wallNow: () => number;
  /** The core decides whether and how the character reacts (`StageController.devEvent`). */
  readonly signal: (signal: DevSignal) => void;
  readonly quotes: PendingQuotes;
  readonly handoffs: HandoffSource;
}

/** What the SDK chunk registers: a name, fixed metadata, the schema the SDK validates with, and the call. */
export interface McpTool {
  readonly name: McpToolName;
  readonly description: string;
  readonly inputSchema: z.ZodType;
  /**
   * Runs with the arguments the SDK validated against `inputSchema`; returns the result text. Throws `McpToolRefusal`
   * (fixed text) when the call is refused; the SDK answers it as a tool error.
   */
  readonly call: (args: unknown) => string;
}

/** A refused call; `message` is fixed text (the SDK puts it in the tool error result). */
export class McpToolRefusal extends Error {}

/** Fixed result texts: a result never echoes the wire text back. */
export const MCP_RESULT = {
  sent: 'Sent to Pixmates.',
  sayRate: 'Too many say calls: try again in a minute.',
  noHandoff: 'No handoff is waiting.',
} as const;

const SCHEMAS = {
  say: z.strictObject({
    text: cleanedText(cleanFactText, MCP_SAY_MAX).describe('Short plain text shown as a quote from you'),
  }),
  emote: z.strictObject({ emotion: z.enum(CHAT_EMOTIONS) }),
  notify: z.strictObject({
    level: z.enum(NOTIFY_LEVELS),
    title: cleanedText(cleanFactText, NOTIFY_TITLE_MAX).describe('Short plain-text title'),
  }),
  get_handoff: z.strictObject({}),
} as const satisfies Record<McpToolName, z.ZodType>;

/**
 * A tool whose call parses its args with its own schema again: the SDK already validated them, and the second parse
 * types them without a cast (texts ≤ a few hundred chars, so the cost is nothing).
 */
function tool<S extends z.ZodType>(
  name: McpToolName,
  description: string,
  schema: S,
  run: (args: z.output<S>) => string,
): McpTool {
  return { name, description, inputSchema: schema, call: (args) => run(schema.parse(args)) };
}

/** The 4 tools, sharing one `say` rate bucket per call (the route builds them once). */
export function createMcpTools({ now, wallNow, signal, quotes, handoffs }: McpToolDeps): readonly McpTool[] {
  const sayRate = rateBucket(MCP_SAY_RATE);
  return [
    tool('say', 'Show a short message to the user as a quote from you.', SCHEMAS.say, ({ text }) => {
      if (!sayRate.take(now())) throw new McpToolRefusal(MCP_RESULT.sayRate);
      quotes.hold('quote', text);
      signal({ source: 'mcp', kind: 'say' });
      return MCP_RESULT.sent;
    }),
    tool('emote', 'Show an emotion on the desktop character.', SCHEMAS.emote, ({ emotion }) => {
      signal({ source: 'mcp', kind: 'emote', emotion });
      return MCP_RESULT.sent;
    }),
    tool('notify', 'Show a short notification to the user.', SCHEMAS.notify, ({ level, title }) => {
      quotes.hold('notify', title);
      signal({ source: 'mcp', kind: 'notify', level });
      return MCP_RESULT.sent;
    }),
    tool('get_handoff', 'Take the oldest task the user handed off to you, once.', SCHEMAS.get_handoff, () => {
      const taken = handoffs.takeOldest(wallNow());
      if (taken === null) return MCP_RESULT.noHandoff;
      quotes.hold('handoff-taken', taken.title);
      signal({ source: 'handoff', kind: 'taken' });
      return JSON.stringify({
        title: taken.title,
        body: taken.body,
        created_at: new Date(taken.createdAt).toISOString(),
        drafted_after_external_data: taken.tainted,
      });
    }),
  ];
}
