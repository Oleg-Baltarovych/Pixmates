// The agent's words a dev notice will show (ADR 018 §6, plan M4 Design → Core): the core's `Notice` effect carries no
// text, so main keeps the latest text per notice kind here, held just before the signal that may produce the notice
// is dispatched. M4-17 (`notices.ts`) takes it when it fills the notice. In memory only: never stored, logged, put in
// chat history or sent to a model.
import type { Notice } from '../../core/dev/signals.ts';

/** The notice kinds whose text comes from the wire: an MCP `say`, a `notify` title, a taken handoff's title. */
export type HeldNoticeKind = Extract<Notice['kind'], 'quote' | 'notify' | 'handoff-taken'>;

export interface PendingQuotes {
  /** Keeps `text` for the next notice of `kind`, replacing any text still held for it. */
  hold(kind: HeldNoticeKind, text: string): void;
  /** The text held for `kind`, once (null when none is held). */
  take(kind: HeldNoticeKind): string | null;
}

export function createPendingQuotes(): PendingQuotes {
  const held = new Map<HeldNoticeKind, string>();
  return {
    hold(kind, text) {
      held.set(kind, text);
    },
    take(kind) {
      const text = held.get(kind) ?? null;
      held.delete(kind);
      return text;
    },
  };
}
