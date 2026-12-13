// Dev notices in main (plan M4 Design → Main, M4-17; ADR 017 §1 reuse, ADR 018 §6): the core's `Notice` effect says
// that something may be told now (it already applied quiet hours, the line gap, hidden / away); this fills the text and
// hands the `chat:notice` payload to the chat controller (the open bubble's log, or the notice bubble).
// - `line{moment}`: the character's line `line.<id>.<moment>` (M4-20), else the plain UI line
//   `chat.notice.line.<moment>` (no built-in character on stage);
// - `ci-red{runId}`: the run's names from the git/CI watcher (`failureNames`, read before the red signal), null names
//   when that run is not held; `say` = the character's `ciRedNamed` line (with the job) or `ciRed` (no job name);
// - `quote` / `notify` / `handoff-taken`: the agent's words held in `pending-quotes.ts`, taken once; nothing is shown
//   without them. The text is shown as the agent's (attributed, plain), never stored, logged or sent to a model.
// `dev.notices` off → nothing is shown (the held text is still taken, so it never lingers); the reaction on stage is
// the core's and plays anyway.
// - `welcome` (M-DIST MD-07): the first-run welcome, not a dev notice, so never gated by `dev.notices`; `say` = the
//   character's `line.<id>.welcome`. Without a built-in character on stage there is no such line and nothing is shown
//   (logged): the card needs a speaker. A first run starts with the default built-in (imported packs come later, M5),
//   so this only skips the card, never the save: `welcomed` is written from the core's `PersistWelcomed` regardless.
import type { Notice, RunId } from '../../core/dev/signals.ts';
import type { CharacterId, WelcomeNotice } from '../../core/types.ts';
import { isMessageKey, type MessageKey, type MessageValues } from '../../i18n/translator.ts';
import type { NoticeLineMoment } from '../../content/lines.ts';
import type { ChatNotice } from '../../shared/ipc.ts';
import { BUILTIN_PREFIX } from '../../shared/pack.ts';
import type { CiFailureNames } from './git-ci.ts';
import type { PendingQuotes } from './pending-quotes.ts';

type LineMoment = Extract<Notice, { kind: 'line' }>['moment'];

/** The plain line a `line` notice shows while the character has none of its own. */
const LINE_FALLBACK: Readonly<Record<LineMoment, MessageKey>> = {
  ciGreen: 'chat.notice.line.ciGreen',
  helpers: 'chat.notice.line.helpers',
};

const UNNAMED: CiFailureNames = { workflow: null, job: null, step: null };

export interface NoticesDeps {
  /** `dev.notices` now. */
  readonly enabled: () => boolean;
  /** The character on stage (its lines); undefined = none. */
  readonly active: () => CharacterId | undefined;
  readonly translate: (key: MessageKey, values?: MessageValues) => string;
  /** The held CI failure's names for this run (`GitCi.failureNames`); absent = no watcher. */
  readonly ciNames?: (runId: RunId) => CiFailureNames | null;
  readonly quotes: Pick<PendingQuotes, 'take'>;
  /** Shows the payload (`ChatController.showNotice`). */
  readonly show: (id: string, notice: ChatNotice) => void;
  readonly newId: () => string;
  readonly log: (line: string) => void;
}

export interface Notices {
  /** The core's `Notice` effect. */
  notice(notice: Notice | WelcomeNotice): void;
}

export function createNotices(deps: NoticesDeps): Notices {
  /** The character's own line `line.<id>.<moment>`, when the locales carry it. */
  const characterLine = (moment: NoticeLineMoment, values?: MessageValues): string | null => {
    const id = deps.active();
    if (id === undefined || !id.startsWith(BUILTIN_PREFIX)) return null;
    const key = `line.${id.slice(BUILTIN_PREFIX.length)}.${moment}`;
    return isMessageKey(key) ? deps.translate(key, values) : null;
  };

  /** The payload, or null when there is nothing to show (no held text). Takes held text even if notices are off. */
  const build = (notice: Notice): ChatNotice | null => {
    switch (notice.kind) {
      case 'line':
        return { kind: 'line', say: characterLine(notice.moment) ?? deps.translate(LINE_FALLBACK[notice.moment]) };
      case 'ci-red': {
        const names = deps.ciNames?.(notice.runId) ?? UNNAMED;
        const say = names.job === null ? characterLine('ciRed') : characterLine('ciRedNamed', { job: names.job });
        return { kind: 'ci-red', say, ...names };
      }
      case 'quote': {
        const text = deps.quotes.take('quote');
        return text === null ? null : { kind: 'quote', text };
      }
      case 'notify': {
        const title = deps.quotes.take('notify');
        return title === null ? null : { kind: 'notify', level: notice.level, title };
      }
      case 'handoff-taken': {
        const title = deps.quotes.take('handoff-taken');
        return title === null ? null : { kind: 'handoff-taken', say: characterLine('handoffTaken'), title };
      }
    }
  };

  return {
    notice(notice) {
      if (notice.kind === 'welcome') {
        const say = characterLine('welcome');
        if (say === null) deps.log('[companion] notice welcome: no line');
        else deps.show(deps.newId(), { kind: 'welcome', say });
        return;
      }
      const payload = build(notice);
      if (!deps.enabled()) return;
      if (payload === null) {
        deps.log(`[companion] notice ${notice.kind}: no text held`);
        return;
      }
      deps.show(deps.newId(), payload);
    },
  };
}
