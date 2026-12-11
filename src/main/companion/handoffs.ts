// Handoff drafts (SPEC §7, plan M4 Design → Main `handoffs.ts`, M4-15). `draft_handoff` makes a draft card; only the
// user's «Передати» turns it into a `ready` row of the DB queue (`Db.handoffs.insertReady`) that Claude Code can take
// with `get_handoff`. Drafts live only here, in main's memory — never in the DB — so an untransferred draft cannot be
// taken by construction.
// - A draft belongs to the conversation it was drafted in and carries `tainted`: the tool host's taint snapshot when
//   the model drafted it (history taint included, the same one `decideToolCall` uses). The user's edits never clear
//   it: the text is still the model's after outside data (D-50 Q5 → `drafted_after_external_data`).
// - Text is checked twice, at drafting and at transfer (the user may have edited it): the tool's own args schema
//   (cleaned, bounded: `DEV_TOOL_ARGS.draft_handoff`), then `looksLikeSecret` on the title and the body (SPEC §7:
//   secrets never go into a handoff). A refusal keeps the draft so the user can fix it.
// - Transfer refuses while the MCP server is off (`disabled`: Claude Code could not take it), and passes the queue's
//   own refusals on (`queue-full`, `not-stored`); a store that throws (a caller bug) is `not-stored`.
// - Bounded: `HANDOFF_DRAFTS_MAX` drafts across all conversations (the oldest expires past it), and a draft expires
//   `HANDOFF_TTL_MS` after drafting (checked on every call; no timer runs). A clock that stepped back expires it too.
// - Every change is an event for the chat (`chat:handoff`, wired in M4-16). Titles and bodies are never logged.
import { HANDOFF_DRAFTS_MAX, HANDOFF_TTL_MS } from '../../content/dev.ts';
import { DEV_TOOL_ARGS } from '../../shared/tools.ts';
import { looksLikeSecret } from '../ai-host/secret-like.ts';
import type { HandoffStore } from '../storage/db.ts';

/** A draft card as the chat shows it. */
export interface HandoffDraft {
  readonly draftId: string;
  /** The conversation it was drafted in; null when the chat stored none. */
  readonly conversationId: number | null;
  readonly title: string;
  readonly body: string;
  readonly tainted: boolean;
  /** Wall-clock ms. */
  readonly createdAt: number;
}

/** What the chat learns about a draft (M4-16 maps these to `chat:handoff`). */
export type DraftEvent =
  | { readonly kind: 'draft'; readonly draft: HandoffDraft }
  | { readonly kind: 'ready'; readonly draftId: string; readonly handoffId: number }
  | { readonly kind: 'cancelled'; readonly draftId: string }
  | { readonly kind: 'expired'; readonly draftId: string };

export type CreateDraftResult =
  | { readonly ok: true; readonly draftId: string }
  | { readonly ok: false; readonly code: 'secret' | 'invalid' | 'disabled' };

/** Why a transfer was refused (the plan's `chat:handoff-transfer` codes). */
export const TRANSFER_CODES = ['unknown-draft', 'queue-full', 'secret', 'invalid', 'not-stored', 'disabled'] as const;
export type TransferCode = (typeof TRANSFER_CODES)[number];

export type TransferResult =
  { readonly ok: true; readonly handoffId: number } | { readonly ok: false; readonly code: TransferCode };

export interface HandoffDraftsDeps {
  readonly store: Pick<HandoffStore, 'insertReady'>;
  /** The MCP server is on (`settings.dev.mcp`): only then can Claude Code take a handoff. */
  readonly enabled: () => boolean;
  /** Wall-clock ms (`Date.now()`): a draft's `createdAt`, the queue row's `created_at`. */
  readonly now: () => number;
  /** A fresh unique id (`crypto.randomUUID`). */
  readonly newId: () => string;
  readonly onEvent: (event: DraftEvent) => void;
  /** Fixed text and error names only. */
  readonly log: (line: string) => void;
}

export interface HandoffDrafts {
  /** A draft from `draft_handoff` (the tool host): checked, stored in memory, announced as a card. */
  create(input: {
    readonly conversationId: number | null;
    readonly title: string;
    readonly body: string;
    readonly tainted: boolean;
  }): CreateDraftResult;
  /** The user's «Передати» with the card's (possibly edited) text: a `ready` queue row, the draft gone. */
  transfer(draftId: string, edited: { readonly title: string; readonly body: string }): TransferResult;
  /** The user's «Скасувати» (or a turn that ended before its result was answered); false for an unknown id. */
  cancel(draftId: string): boolean;
  /** The live drafts of one conversation, oldest first (the bubble shows them again on reopen). */
  list(conversationId: number | null): readonly HandoffDraft[];
  /** «New chat» / another character: that conversation's drafts are cancelled. */
  dropConversation(conversationId: number | null): void;
  /** At quit: every draft dropped, nothing announced. */
  clear(): void;
}

type CheckedText =
  | { readonly ok: true; readonly title: string; readonly body: string }
  | { readonly ok: false; readonly code: 'invalid' | 'secret' };

/** The tool's own schema (cleaned, bounded), then the secret check on each part. */
function checkText(text: { readonly title: string; readonly body: string }): CheckedText {
  const parsed = DEV_TOOL_ARGS.draft_handoff.safeParse({ title: text.title, body: text.body });
  if (!parsed.success) return { ok: false, code: 'invalid' };
  const { title, body } = parsed.data;
  if (looksLikeSecret(title) || looksLikeSecret(body)) return { ok: false, code: 'secret' };
  return { ok: true, title, body };
}

export function createHandoffDrafts(deps: HandoffDraftsDeps): HandoffDrafts {
  /** Insertion order = drafting order (the first entry is the oldest). */
  const drafts = new Map<string, HandoffDraft>();

  const expire = (draftId: string): void => {
    drafts.delete(draftId);
    deps.onEvent({ kind: 'expired', draftId });
  };

  /** Drafts past `HANDOFF_TTL_MS` (or stamped after `now`: the clock stepped back) expire. */
  const prune = (now: number): void => {
    for (const draft of [...drafts.values()]) {
      if (draft.createdAt > now || now - draft.createdAt >= HANDOFF_TTL_MS) expire(draft.draftId);
    }
  };

  return {
    create(input) {
      const now = deps.now();
      prune(now);
      if (!deps.enabled()) return { ok: false, code: 'disabled' };
      const checked = checkText(input);
      if (!checked.ok) return checked;
      const draft: HandoffDraft = {
        draftId: deps.newId(),
        conversationId: input.conversationId,
        title: checked.title,
        body: checked.body,
        tainted: input.tainted,
        createdAt: now,
      };
      drafts.set(draft.draftId, draft);
      for (const oldest of drafts.keys()) {
        if (drafts.size <= HANDOFF_DRAFTS_MAX) break;
        expire(oldest);
      }
      deps.onEvent({ kind: 'draft', draft });
      return { ok: true, draftId: draft.draftId };
    },

    transfer(draftId, edited) {
      const now = deps.now();
      prune(now);
      const draft = drafts.get(draftId);
      if (draft === undefined) return { ok: false, code: 'unknown-draft' };
      if (!deps.enabled()) return { ok: false, code: 'disabled' };
      const checked = checkText(edited);
      if (!checked.ok) return checked;
      let stored;
      try {
        stored = deps.store.insertReady({ title: checked.title, body: checked.body, tainted: draft.tainted }, now);
      } catch (error: unknown) {
        deps.log(`[handoff] not stored (${error instanceof Error ? error.name : 'unknown'})`);
        return { ok: false, code: 'not-stored' };
      }
      if (!stored.ok) return stored;
      drafts.delete(draftId);
      deps.onEvent({ kind: 'ready', draftId, handoffId: stored.id });
      return { ok: true, handoffId: stored.id };
    },

    cancel(draftId) {
      if (!drafts.delete(draftId)) return false;
      deps.onEvent({ kind: 'cancelled', draftId });
      return true;
    },

    list(conversationId) {
      prune(deps.now());
      return [...drafts.values()].filter((draft) => draft.conversationId === conversationId);
    },

    dropConversation(conversationId) {
      for (const draft of [...drafts.values()]) {
        if (draft.conversationId !== conversationId) continue;
        drafts.delete(draft.draftId);
        deps.onEvent({ kind: 'cancelled', draftId: draft.draftId });
      }
    },

    clear() {
      drafts.clear();
    },
  };
}
