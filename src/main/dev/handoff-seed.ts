// Dev `--dev-handoff-seed` (D-50 Q7; dev only, behind the dev gate, tree-shaken from a production build): the key-free
// handoff check without any AI provider. Each time the chat bubble opens (`show`, not a notice bubble), once its page
// has loaded, one fixed sample draft goes into the real draft store (`companion/handoffs.ts` `create`, the call the
// `draft_handoff` tool makes): the same schema and secret check, cap, TTL and `disabled` refusal (the MCP server is
// off), then the normal `chat:handoff` draft card. Transfer, cancel and `get_handoff` are the production paths. The
// sample is fixed text, never tainted, attached to the current conversation (null before any turn).
import type { HandoffDrafts } from '../companion/handoffs.ts';
import type { Locale } from '../i18n.ts';

const SWITCH = '--dev-handoff-seed';

/** The switch is on: the exact flag in argv, and dev surfaces allowed (`devSurfaces`: dev build, unpackaged). */
export function handoffSeedOn(argv: readonly string[], devSurfacesAllowed: boolean): boolean {
  return devSurfacesAllowed && argv.includes(SWITCH);
}

/** The sample draft, as a model would draft it (plain Markdown task, no secrets). */
export const HANDOFF_SEED_TEXT: Readonly<Record<Locale, { readonly title: string; readonly body: string }>> = {
  uk: {
    title: 'Додати в README розділ «Як запустити»',
    body: 'Додай у `README.md` розділ «Як запустити»:\n\n1. `pnpm install`\n2. `pnpm dev`\n\nНічого іншого не змінюй.',
  },
  en: {
    title: 'Add a "How to run" section to the README',
    body: 'Add a "How to run" section to `README.md`:\n\n1. `pnpm install`\n2. `pnpm dev`\n\nChange nothing else.',
  },
};

export interface HandoffSeederDeps {
  readonly drafts: Pick<HandoffDrafts, 'create'>;
  /** The chat's current conversation (`ChatTurns.currentConversation`); undefined = none yet. */
  readonly conversation: () => number | null | undefined;
  readonly locale: () => Locale;
  readonly log: (line: string) => void;
}

export interface HandoffSeeder {
  /** A new bubble window is being created: its page has not loaded. */
  windowCreated(): void;
  /** The bubble window's page loaded. */
  pageLoaded(): void;
  /** The bubble was shown as the chat (an open). */
  chatShown(): void;
}

/** One seeded draft per chat open, made once the page can show its card (open and load come in either order). */
export function createHandoffSeeder(deps: HandoffSeederDeps): HandoffSeeder {
  let loaded = false;
  let pending = false;
  const flush = (): void => {
    if (!pending || !loaded) return;
    pending = false;
    const made = deps.drafts.create({
      conversationId: deps.conversation() ?? null,
      ...HANDOFF_SEED_TEXT[deps.locale()],
      tainted: false,
    });
    deps.log(
      made.ok
        ? '[dev] handoff seed: draft made'
        : `[dev] handoff seed refused (${made.code})${made.code === 'disabled' ? ': turn on the MCP server in Settings' : ''}`,
    );
  };
  return {
    windowCreated() {
      loaded = false;
    },
    pageLoaded() {
      loaded = true;
      flush();
    },
    chatShown() {
      pending = true;
      flush();
    },
  };
}
