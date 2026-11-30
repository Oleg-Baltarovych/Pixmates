// The message keys of the locale files, without i18next: what `src/shared` contracts may name (no free text crosses
// into a page). Both locales have the same keys (tests/unit/main/services.test.ts), so `uk` is the key set.
import uk from './locales/uk.json';

export type MessageKey = keyof typeof uk;

/** Whether `key` is a message key. */
export const isMessageKey = (key: string): key is MessageKey => Object.hasOwn(uk, key);

/** A character's display-name key (`character.<id>.name`). */
export type CharacterNameKey = Extract<MessageKey, `character.${string}.name`>;

/** Whether `key` is a character's name key that the locales carry. */
export const isCharacterNameKey = (key: string): key is CharacterNameKey =>
  isMessageKey(key) && /^character\.[a-z][a-z0-9-]*\.name$/.test(key);

/** Every character name the locales carry: the `menu:state` gallery names a cell by one of these. */
export const CHARACTER_NAME_KEYS: readonly CharacterNameKey[] = Object.keys(uk).filter(isCharacterNameKey);
