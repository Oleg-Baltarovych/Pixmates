// Dev `--capture-locale=<uk|en>` (language switch LS-07): the captures (`--capture-chat`, `--capture-settings`,
// `--capture-menu`) run in that language. Main's locale service takes it as an in-memory override: never written to
// settings. Pure; used only inside `import.meta.env.DEV` blocks (check-build).
import { LOCALES, type Locale } from '../i18n.ts';

export type CaptureLocaleArg =
  | { readonly kind: 'none' }
  | { readonly kind: 'locale'; readonly locale: Locale }
  | { readonly kind: 'error'; readonly error: string };

export function captureLocaleArg(raw: string | undefined): CaptureLocaleArg {
  if (raw === undefined) return { kind: 'none' };
  const locale = LOCALES.find((candidate) => candidate === raw);
  if (locale !== undefined) return { kind: 'locale', locale };
  return { kind: 'error', error: `--capture-locale wants one of ${LOCALES.join('|')}` };
}
