// The port's prompt as AI SDK 7 call fields (M2-15 / M2-16), for the AI worker. Its own module, apart from
// `prompt.ts` (main's prompt assembly): the worker imports only this, so its bundle never loads the personas or the
// other prompt-building content (ADR 017 §3, `tools/check-build.ts`).
import type { ModelMessage, SystemModelMessage } from 'ai';
import type { PromptMessage } from './prompt.ts';

/** The Anthropic cache breakpoint on the instructions (the middleware lets exactly this through, `providers.ts`). */
const CACHE_BREAKPOINT = { anthropic: { cacheControl: { type: 'ephemeral' } } } as const;

/**
 * The port's `{system, messages}` as AI SDK 7 call fields (M2-16): `instructions` = one system message with the
 * cache breakpoint (other providers ignore it; AI SDK 7 refuses a `system` message inside `messages`), `messages` =
 * user / assistant text only.
 */
export function toModelPrompt(prompt: { readonly system: string; readonly messages: readonly PromptMessage[] }): {
  instructions: SystemModelMessage;
  messages: ModelMessage[];
} {
  return {
    instructions: { role: 'system', content: prompt.system, providerOptions: CACHE_BREAKPOINT },
    messages: prompt.messages.map((m): ModelMessage => ({ role: m.role, content: m.text })),
  };
}
