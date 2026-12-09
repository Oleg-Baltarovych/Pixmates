// The CI facts of a red run as one plain sentence (M4-24, shared by the notice card and main's `explain-ci` template):
// a named workflow is quoted, an unread one is left out (no «без назви» in quotes); then the job and step when known.
// The names are values (i18next inserts them as is), never keys; the caller escapes them for Markdown where it needs to.
import type { MessageKey, MessageValues } from './translator.ts';

export interface CiNames {
  readonly workflow: string | null;
  readonly job: string | null;
  readonly step: string | null;
}

export function ciFactsText(t: (key: MessageKey, values?: MessageValues) => string, names: CiNames): string {
  const { workflow, job, step } = names;
  if (workflow === null) {
    if (job === null) return t('chat.ci.redAnon');
    if (step === null) return t('chat.ci.redAnonNamed', { job });
    return t('chat.ci.redAnonNamedStep', { job, step });
  }
  if (job === null) return t('chat.ci.red', { workflow });
  if (step === null) return t('chat.ci.redNamed', { workflow, job });
  return t('chat.ci.redNamedStep', { workflow, job, step });
}
