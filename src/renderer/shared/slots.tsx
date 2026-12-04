// One i18n string with element slots (M2-29 review: no sentence built from fragments). The string names each slot as a
// variable (`{{send}}`); `withSlots` fills them with private markers, then splits the translated text at the markers and
// puts the given nodes there, so word order stays the translator's.
import { Fragment, type ReactNode } from 'react';
import type { MessageKey, Translate } from '../../i18n/translator.ts';

/** A marker no translation contains (private-use characters around the slot name). */
const marker = (name: string): string => `\u{E000}${name}\u{E001}`;
const MARKER = /\u{E000}([a-z]+)\u{E001}/u;

export function withSlots(t: Translate, key: MessageKey, slots: Readonly<Record<string, ReactNode>>): ReactNode {
  const values = Object.fromEntries(Object.keys(slots).map((name) => [name, marker(name)]));
  const parts = t(key, values).split(MARKER);
  // `split` with a capture group alternates text, slot name, text, …
  return parts.map((part, i) =>
    i % 2 === 0 ? part === '' ? null : <Fragment key={i}>{part}</Fragment> : <Fragment key={i}>{slots[part]}</Fragment>,
  );
}
