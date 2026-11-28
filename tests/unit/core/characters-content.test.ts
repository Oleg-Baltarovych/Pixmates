// M1-15 content integrity: every built-in has a catalogue, cursor anims and i18n name/trait; ids, numbers and the
// 30 % variety rule hold for each character's own mix (every band, floor and window top), and the mixes really differ.
import { describe, expect, it } from 'vitest';
import { SHARED_ACTIVITIES } from '../../../src/content/activities.ts';
import {
  ACTIVITY_CATALOGUES,
  BUILTIN_CHARACTERS,
  CURSOR_OVERRIDES,
  CODER_ACTIVITIES,
  GOTH_ACTIVITIES,
  KITSUNE_ACTIVITIES,
  KNIGHT_ACTIVITIES,
  MAID_ACTIVITIES,
  RONIN_ACTIVITIES,
  VAMPIRE_ACTIVITIES,
  WITCH_ACTIVITIES,
} from '../../../src/content/characters/index.ts';
import { CURSOR_ANIMS, DEFAULT_CURSOR_ANIMS } from '../../../src/content/cursor.ts';
import { startActivity, type PickContext } from '../../../src/core/activities.ts';
import { seedRng } from '../../../src/core/rng.ts';
import { advanceTravel } from '../../../src/core/travel.ts';
import type { ActivityDef, CoreState, MoodBand, Surface } from '../../../src/core/types.ts';
import en from '../../../src/i18n/locales/en.json';
import uk from '../../../src/i18n/locales/uk.json';
import { ROSTER } from '../../fixtures/builtin-packs.ts';
import { makeCoreState, makeWorld } from '../../fixtures/core-state.ts';

/** The 16 animations every built-in pack has. */
const PACK_ANIMS = [
  'idle_a',
  'idle_b',
  'walk',
  'turn',
  'sit_edge',
  'sleep',
  'drag',
  'fall',
  'land',
  'talk',
  'think',
  'happy',
  'worried',
  'wave',
  'petted',
  'startle',
];
const OWN = [
  MAID_ACTIVITIES,
  KITSUNE_ACTIVITIES,
  GOTH_ACTIVITIES,
  WITCH_ACTIVITIES,
  RONIN_ACTIVITIES,
  KNIGHT_ACTIVITIES,
  CODER_ACTIVITIES,
  VAMPIRE_ACTIVITIES,
];
const BANDS = ['low', 'mid', 'high'] as const satisfies readonly MoodBand[];
const MAX_SHARE = 0.3;
const PICKS = 4_000;
const SEEDS = [2026, 99_991];
const NOON_MS = 12 * 3_600_000 - 120 * 60_000; // local 12:00 at tzOffsetMin 120
const WORLD = makeWorld({ scale: 4, scaleFactor: 1.25 });
const TOP: Surface = { kind: 'window_top', id: 'w1', left: 400, right: 1400, y: 500 };

const catalogueOf = (packId: string): readonly ActivityDef[] => {
  const catalogue = ACTIVITY_CATALOGUES[packId];
  if (catalogue === undefined) throw new Error(`no catalogue for ${packId}`);
  return catalogue;
};

describe('roster coverage', () => {
  it('the content table names exactly the 8 built-ins, in the roster order', () => {
    expect([...BUILTIN_CHARACTERS]).toEqual(ROSTER.map((id) => `pixmates.${id}`));
    expect(Object.keys(ACTIVITY_CATALOGUES).sort()).toEqual([...BUILTIN_CHARACTERS].sort());
    expect(Object.keys(CURSOR_ANIMS).sort()).toEqual([...BUILTIN_CHARACTERS].sort());
    expect(Object.keys(CURSOR_OVERRIDES).sort()).toEqual([...BUILTIN_CHARACTERS].sort());
  });

  it('every built-in has i18n name and trait in uk and en, short and non-empty', () => {
    for (const id of ROSTER) {
      for (const [locale, table] of [
        ['uk', uk],
        ['en', en],
      ] as const) {
        for (const kind of ['name', 'trait'] as const) {
          const key = `character.${id}.${kind}`;
          const text = (table as Record<string, string>)[key];
          expect(text, `${locale} ${key}`).toBeTypeOf('string');
          expect(text?.trim().length ?? 0, `${locale} ${key}`).toBeGreaterThan(0);
          expect(text?.length ?? 0, `${locale} ${key}`).toBeLessThanOrEqual(kind === 'name' ? 24 : 80);
        }
      }
      // The Ukrainian text is its own, not the English one copied.
      expect((uk as Record<string, string>)[`character.${id}.trait`]).not.toBe(
        (en as Record<string, string>)[`character.${id}.trait`],
      );
    }
  });
});

describe('per-character catalogues', () => {
  describe.each(BUILTIN_CHARACTERS)('%s', (packId) => {
    const catalogue = catalogueOf(packId);

    it('is the shared set (tuned) plus own activities: ids unique, numbers sane, anims in the pack', () => {
      const ids = catalogue.map((a) => a.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.slice(0, SHARED_ACTIVITIES.length)).toEqual(SHARED_ACTIVITIES.map((a) => a.id));
      expect(ids.length).toBeGreaterThanOrEqual(SHARED_ACTIVITIES.length + 2);
      for (const a of catalogue) {
        expect(a.weight, a.id).toBeGreaterThan(0);
        expect(a.where.length, a.id).toBeGreaterThan(0);
        const range = a.does.kind === 'stroll' ? a.does.distanceArt : a.does.durationMs;
        expect(range.min, a.id).toBeGreaterThan(0);
        expect(range.min, a.id).toBeLessThanOrEqual(range.max);
        if (a.does.kind === 'play') expect(PACK_ANIMS, `${a.id} anim`).toContain(a.does.anim);
        for (const w of Object.values(a.moodWeight ?? {})) expect(w, a.id).toBeGreaterThan(0);
        for (const band of BANDS) {
          if (a.moodWeight?.[band] !== undefined) expect(a.moods?.includes(band) ?? true, `${a.id} ${band}`).toBe(true);
        }
      }
    });

    it('cursor anims are the defaults plus a persona poke anim that the pack has', () => {
      const anims = CURSOR_ANIMS[packId];
      if (anims === undefined) throw new Error('no cursor anims');
      expect(anims).toEqual({ ...DEFAULT_CURSOR_ANIMS, ...CURSOR_OVERRIDES[packId] });
      expect(Object.keys(CURSOR_OVERRIDES[packId])).toEqual(['poked']);
      for (const name of [anims.startle, anims.petted, anims.poked, anims.pokeBurst])
        expect(PACK_ANIMS, name).toContain(name);
    });
  });

  it('each own activity belongs to one character only and the union members are all in a catalogue', () => {
    const own = OWN.flatMap((list) => list.map((a) => a.id));
    expect(own.length).toBeGreaterThanOrEqual(16);
    expect(new Set(own).size).toBe(own.length);
    const inCatalogues = new Set(Object.values(ACTIVITY_CATALOGUES).flatMap((c) => c.map((a) => a.id)));
    for (const id of own) expect(inCatalogues.has(id), id).toBe(true);
  });

  it('characters differ: no two share an activity mix, and the poke anims are not all one', () => {
    const mixes = BUILTIN_CHARACTERS.map((id) => JSON.stringify(catalogueOf(id).map((a) => [a.id, a.weight])));
    expect(new Set(mixes).size).toBe(BUILTIN_CHARACTERS.length);
    const pokes = new Set(BUILTIN_CHARACTERS.map((id) => CURSOR_ANIMS[id]?.poked));
    expect(pokes.size).toBeGreaterThanOrEqual(5);
  });

  it('stern-look characters never get a cheerful poke reaction (happy)', () => {
    for (const id of ['pixmates.goth', 'pixmates.ronin', 'pixmates.coder'])
      expect(CURSOR_ANIMS[id]?.poked).not.toBe('happy');
  });
});

/** Consecutive starts as the engine makes them (a stroll driven to its real arrival); shares of picks and time. */
function simulate(start: CoreState, ctx: PickContext): { picks: Map<string, number>; time: Map<string, number> } {
  const count = new Map<string, number>();
  const time = new Map<string, number>();
  let state = start;
  let now = NOON_MS;
  for (let i = 0; i < PICKS; i++) {
    const began = now;
    state = startActivity(state, now, ctx).state;
    const started = state.recent[0];
    if (started?.at !== began) throw new Error(`nothing started at pick ${String(i)}`);
    for (;;) {
      if (state.wakeAt === null) throw new Error(`no wake after ${started.id}`);
      now = state.wakeAt;
      if (state.behavior.kind !== 'turn' && state.behavior.kind !== 'walk') break;
      state = advanceTravel(state, now).state;
    }
    count.set(started.id, (count.get(started.id) ?? 0) + 1);
    time.set(started.id, (time.get(started.id) ?? 0) + (now - began));
  }
  const total = now - NOON_MS;
  return {
    picks: new Map([...count].map(([id, n]) => [id, n / PICKS])),
    time: new Map([...time].map(([id, ms]) => [id, ms / total])),
  };
}

describe('variety per character (no activity > 30 % of picks or idle time; every one appears)', () => {
  describe.each(BUILTIN_CHARACTERS)('%s', (packId) => {
    const catalogue = catalogueOf(packId);
    const cases = BANDS.flatMap((band) => [[band, 'floor'] as const, [band, 'window top'] as const]);
    it.each(cases)('%s mood, %s', (band, where) => {
      const surface: Surface = where === 'floor' ? { kind: 'floor' } : TOP;
      const y = surface.kind === 'floor' ? WORLD.workArea.height : TOP.y;
      for (const seed of SEEDS) {
        const state = makeCoreState({
          world: WORLD,
          character: { id: packId, anims: PACK_ANIMS, idle: 'idle_a' },
          pos: { surface, x: 900, y },
          rng: seedRng(seed),
        });
        const { picks, time } = simulate(state, { band, catalogue });
        const expected = catalogue
          .filter((a) => a.where.includes(surface.kind) && (a.moods?.includes(band) ?? true))
          .map((a) => a.id);
        // Time-gated activities (a vampire's night stroll) may be out of window for the whole run; the rest must appear.
        for (const a of catalogue) {
          if (expected.includes(a.id) && a.hours === undefined)
            expect(picks.has(a.id), `${String(seed)} ${a.id} appears`).toBe(true);
        }
        for (const id of picks.keys()) expect(expected, `${String(seed)} ${id} allowed here`).toContain(id);
        for (const [id, share] of picks)
          expect(share, `${String(seed)} ${id} pick share`).toBeLessThanOrEqual(MAX_SHARE);
        for (const [id, share] of time)
          expect(share, `${String(seed)} ${id} time share`).toBeLessThanOrEqual(MAX_SHARE);
      }
    });
  });
});
