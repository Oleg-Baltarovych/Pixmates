// User settings (plan M1-18, SPEC §9, ADR 008: electron-store for settings, SQLite for everything else). The zod
// schema is the one source of the shape and the defaults. The file is untrusted: an unreadable or invalid file gives
// the defaults for the session and one log line (never its contents); the next change rewrites it whole. A file from
// a newer app version is read for the fields this version knows and never overwritten. No secrets here (safeStorage).
import Store from 'electron-store';
import { z } from 'zod';
import {
  DEFAULT_CHARACTER,
  DEFAULT_LAYER,
  DEFAULT_SIZE_PRESET,
  LAYERS,
  SIZE_PRESETS_DIP,
} from '../../content/stage.ts';
import type { SizePreset } from '../../content/stage.ts';
import { PACK_ID } from '../../shared/pack.ts';

/** Bump with a migration from the previous version (none yet: v1 is the first, anything older is invalid). */
export const SETTINGS_VERSION = 1;
const SETTINGS_NAME = 'settings';
export const SETTINGS_FILE = `${SETTINGS_NAME}.json`;

const sizePreset = z.custom<SizePreset>((v) => typeof v === 'string' && Object.hasOwn(SIZE_PRESETS_DIP, v));

const settingsSchema = z.object({
  /** Pack id of the character on stage; whether that pack still exists is the registry's call, not this file's. */
  activeCharacter: z.string().regex(PACK_ID).default(DEFAULT_CHARACTER),
  sizePreset: sizePreset.default(DEFAULT_SIZE_PRESET),
  layer: z.enum(LAYERS).default(DEFAULT_LAYER),
});

export type Settings = z.infer<typeof settingsSchema>;

export const DEFAULT_SETTINGS: Settings = settingsSchema.parse({});

const versionSchema = z.object({ version: z.int().min(0) });

export interface SettingsStore {
  get(): Settings;
  /** Validates and saves the change. Throws on a value outside the schema (a caller bug); a disk error is logged. */
  set(change: Partial<Settings>): void;
}

export interface SettingsOptions {
  /** Directory of `settings.json`: `app.getPath('userData')`, a temp dir in tests. */
  readonly dir: string;
  readonly log: (message: string) => void;
}

interface Loaded {
  readonly settings: Settings;
  /** False for a file from a newer version: it stays as written. */
  readonly writable: boolean;
}

export function openSettings({ dir, log }: SettingsOptions): SettingsStore {
  // conf throws on an unparseable file already in its constructor: the file is read tolerantly instead, and what was
  // wrong with it is kept for the one log line.
  let unreadable: string | undefined;
  const deserialize = (text: string): Record<string, unknown> => {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      // The parse error quotes the file: only the fact is kept.
      unreadable = 'is not valid JSON';
      return {};
    }
    if (isRecord(value)) return value;
    unreadable = 'is not a JSON object';
    return {};
  };
  const report = (why: string): void => {
    log(`[settings] ${SETTINGS_FILE} ${why}`);
  };
  let store: Store | undefined;
  let loaded: Loaded;
  try {
    store = new Store<Record<string, unknown>>({
      cwd: dir,
      name: SETTINGS_NAME,
      deserialize,
      clearInvalidConfig: false,
    });
    loaded = unreadable === undefined ? load(store.store, report) : fallback(unreadable, report);
  } catch (error) {
    // Unreadable for another reason (permissions, a file in place of the directory): defaults, kept in memory only.
    report(`unreadable (${errorCode(error)}): using the defaults, changes not saved`);
    loaded = { settings: DEFAULT_SETTINGS, writable: false };
  }
  const writer = loaded.writable ? store : undefined;
  let current = loaded.settings;
  return {
    get: () => current,
    set(change) {
      current = settingsSchema.parse({ ...current, ...change });
      if (writer === undefined) return;
      try {
        writer.store = { version: SETTINGS_VERSION, ...current };
      } catch (error) {
        report(`not saved (${errorCode(error)})`);
      }
    },
  };
}

function fallback(why: string, report: (why: string) => void): Loaded {
  report(`${why}: using the defaults`);
  return { settings: DEFAULT_SETTINGS, writable: true };
}

function load(raw: Record<string, unknown>, report: (why: string) => void): Loaded {
  // No file yet (or an empty object): first run.
  if (Object.keys(raw).length === 0) return { settings: DEFAULT_SETTINGS, writable: true };
  const version = versionSchema.safeParse(raw);
  if (!version.success) return fallback('has no valid version', report);
  const v = version.data.version;
  if (v < SETTINGS_VERSION) return fallback(`version ${String(v)} has no migration`, report);
  const parsed = settingsSchema.safeParse(raw);
  if (v > SETTINGS_VERSION) {
    const why = `is from a newer version (${String(v)} > ${String(SETTINGS_VERSION)}): kept unchanged`;
    report(parsed.success ? `${why}, known fields read` : `${why}, using the defaults`);
    return { settings: parsed.success ? parsed.data : DEFAULT_SETTINGS, writable: false };
  }
  if (!parsed.success) return fallback(`has invalid fields (${invalidFields(parsed.error)})`, report);
  return { settings: parsed.data, writable: true };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Schema keys only (unknown keys are stripped, never reported), so no file text reaches the log. */
function invalidFields(error: z.ZodError): string {
  const keys = new Set(Object.keys(settingsSchema.shape));
  const fields = error.issues.map((issue) => String(issue.path[0])).filter((key) => keys.has(key));
  return [...new Set(fields)].join(', ');
}

function errorCode(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  const code = 'code' in error ? error.code : undefined;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/u.test(code) ? code : error.name;
}
