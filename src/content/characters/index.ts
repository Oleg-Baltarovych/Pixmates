// Per-character content (M1-15), keyed by pack id (`pixmates.<id>`). A pack without an entry (an imported one) gets the
// shared set and the default cursor anims. Names and traits are i18n keys `character.<id>.name` / `.trait`.
import { catalogueOf } from '../activities.ts';
import type { ActivityDef, CharacterId } from '../../core/types.ts';
import type { Persona } from '../lines.ts';
import { CODER_ACTIVITIES, CODER_CURSOR, CODER_PERSONA, CODER_TUNING } from './coder.ts';
import { GOTH_ACTIVITIES, GOTH_CURSOR, GOTH_PERSONA, GOTH_TUNING } from './goth.ts';
import { KITSUNE_ACTIVITIES, KITSUNE_CURSOR, KITSUNE_PERSONA, KITSUNE_TUNING } from './kitsune.ts';
import { KNIGHT_ACTIVITIES, KNIGHT_CURSOR, KNIGHT_PERSONA, KNIGHT_TUNING } from './knight.ts';
import { MAID_ACTIVITIES, MAID_CURSOR, MAID_PERSONA, MAID_TUNING } from './maid.ts';
import { RONIN_ACTIVITIES, RONIN_CURSOR, RONIN_PERSONA, RONIN_TUNING } from './ronin.ts';
import { VAMPIRE_ACTIVITIES, VAMPIRE_CURSOR, VAMPIRE_PERSONA, VAMPIRE_TUNING } from './vampire.ts';
import { WITCH_ACTIVITIES, WITCH_CURSOR, WITCH_PERSONA, WITCH_TUNING } from './witch.ts';

export {
  CODER_ACTIVITIES,
  GOTH_ACTIVITIES,
  KITSUNE_ACTIVITIES,
  KNIGHT_ACTIVITIES,
  MAID_ACTIVITIES,
  RONIN_ACTIVITIES,
  VAMPIRE_ACTIVITIES,
  WITCH_ACTIVITIES,
};

/** The per-character activity ids (the union `ActivityId` extends the shared set with these). */
export type OwnActivityId =
  | (typeof MAID_ACTIVITIES)[number]['id']
  | (typeof KITSUNE_ACTIVITIES)[number]['id']
  | (typeof GOTH_ACTIVITIES)[number]['id']
  | (typeof WITCH_ACTIVITIES)[number]['id']
  | (typeof RONIN_ACTIVITIES)[number]['id']
  | (typeof KNIGHT_ACTIVITIES)[number]['id']
  | (typeof CODER_ACTIVITIES)[number]['id']
  | (typeof VAMPIRE_ACTIVITIES)[number]['id'];

/** The roster in the order of the test roster (`ROSTER`), as pack ids. */
export const BUILTIN_CHARACTERS = [
  'pixmates.maid',
  'pixmates.kitsune',
  'pixmates.witch',
  'pixmates.goth',
  'pixmates.ronin',
  'pixmates.coder',
  'pixmates.knight',
  'pixmates.vampire',
] as const;

export const ACTIVITY_CATALOGUES: Readonly<Record<CharacterId, readonly ActivityDef[]>> = {
  'pixmates.maid': catalogueOf(MAID_TUNING, MAID_ACTIVITIES),
  'pixmates.kitsune': catalogueOf(KITSUNE_TUNING, KITSUNE_ACTIVITIES),
  'pixmates.goth': catalogueOf(GOTH_TUNING, GOTH_ACTIVITIES),
  'pixmates.witch': catalogueOf(WITCH_TUNING, WITCH_ACTIVITIES),
  'pixmates.ronin': catalogueOf(RONIN_TUNING, RONIN_ACTIVITIES),
  'pixmates.knight': catalogueOf(KNIGHT_TUNING, KNIGHT_ACTIVITIES),
  'pixmates.coder': catalogueOf(CODER_TUNING, CODER_ACTIVITIES),
  'pixmates.vampire': catalogueOf(VAMPIRE_TUNING, VAMPIRE_ACTIVITIES),
};

/** Persona cursor overrides over `DEFAULT_CURSOR_ANIMS` (read by `content/cursor.ts`). */
export const CURSOR_OVERRIDES = {
  'pixmates.maid': MAID_CURSOR,
  'pixmates.kitsune': KITSUNE_CURSOR,
  'pixmates.goth': GOTH_CURSOR,
  'pixmates.witch': WITCH_CURSOR,
  'pixmates.ronin': RONIN_CURSOR,
  'pixmates.knight': KNIGHT_CURSOR,
  'pixmates.coder': CODER_CURSOR,
  'pixmates.vampire': VAMPIRE_CURSOR,
} as const;

/** System-prompt personas (M2-04), keyed by pack id; an imported pack has none (its text is untrusted data, SPEC §6.5). */
export const PERSONAS = {
  'pixmates.maid': MAID_PERSONA,
  'pixmates.kitsune': KITSUNE_PERSONA,
  'pixmates.witch': WITCH_PERSONA,
  'pixmates.goth': GOTH_PERSONA,
  'pixmates.ronin': RONIN_PERSONA,
  'pixmates.coder': CODER_PERSONA,
  'pixmates.knight': KNIGHT_PERSONA,
  'pixmates.vampire': VAMPIRE_PERSONA,
} as const satisfies Record<(typeof BUILTIN_CHARACTERS)[number], Persona>;
