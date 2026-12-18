// The settings' «General» channels in main (plan language switch LS-04, D-61). The router has already checked that the
// sender is the settings page and parsed the payload (a closed `uk | en` enum); the handlers only act. Rate gates:
// `settings:locale-get` `IPC_READ_RATE`, `settings:locale-set` `SETTINGS_WRITE_RATE` (own budgets).
import { IPC_READ_RATE, SETTINGS_WRITE_RATE } from '../../content/ai.ts';
import { CHANNEL } from '../../shared/ipc.ts';
import { rateOf, type IpcRouter } from '../ipc/handle.ts';
import type { LocaleService } from './locale.ts';

export function registerLocaleIpc(
  ipc: IpcRouter,
  locale: Pick<LocaleService, 'current' | 'set'>,
  /** Monotonic clock for the rate gates. */
  clock: () => number,
): void {
  ipc.handle(CHANNEL.settingsLocaleGet, () => ({ locale: locale.current() }), {
    rate: rateOf(IPC_READ_RATE, clock),
  });
  ipc.handle(CHANNEL.settingsLocaleSet, ({ locale: next }) => ({ locale: locale.set(next) }), {
    rate: rateOf(SETTINGS_WRITE_RATE, clock),
  });
}
