// User settings (plan M1-18, SPEC §9, ADR 008: electron-store for settings, SQLite for everything else). The zod
// schema is the one source of the shape and the defaults. The file is untrusted and read here, not by conf: a field
// that fails its schema falls back to its default alone; a file with no usable structure (bad JSON, not an object,
// oversized, no valid version, an older version without a migration) gives the defaults, and its bytes are copied to
// the one backup slot before the first overwrite. Logs name the reason or the fields, never the file text. A file
// from a newer app version is read for the fields this version knows and never overwritten. No secrets here: API keys
// live in `secrets.ts` (safeStorage); an unknown field (a pasted `apiKey`) is dropped on load and on the next write.
// v2 (plan M2-11) adds `ai`: preset (none pre-selected, D-36), model, endpoint, daily token budget (floor
// `DAILY_BUDGET_MIN`, one worst-case turn: there is no "off"; a smaller hand-edited value falls back to the default)
// and the destination whose data disclosure the user acknowledged: an origin exactly as `destinationOf` gives it,
// compared with `===` only (M2-10/11 review; a loopback destination needs none and main stores null for it, so any
// change of destination asks again). A v1 file migrates by adding the `ai` defaults; each `ai` field falls back alone.
// v3 (plan M4-08, ADR 018 / 019) adds `dev`: the dev companion's toggles (all off), the listener's port (chosen once
// by binding port 0 at the first enable, M4-09; null until then) and the repo the user picked (drive-letter absolute
// path in canonical form + the `owner/name` slug `gh repo view` gave; null until picked). A v1 or v2 file migrates by
// adding the `dev` defaults; each `dev` field falls back alone (a repo with a bad path or slug falls back to null as
// a whole). The dev token is not here: it lives in `secrets.ts` (`devToken`).
import { copyFileSync, readFileSync, statSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { ipcMain } from 'electron';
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
import { DAILY_BUDGET_MIN, DAILY_TOKEN_BUDGET } from '../../content/ai.ts';
import { PRESET_IDS } from '../../content/providers.ts';
import { baseUrlSchema, destinationSchema } from '../../shared/ai-worker.ts';
import { AI_WORKER_LIMITS } from '../../shared/limits.ts';
import { PACK_ID } from '../../shared/pack.ts';
import type { StoragePersistence } from './persistence.ts';

/** Bump with a migration in `MIGRATIONS` from the previous version (v1 is the first, anything older is unusable). */
export const SETTINGS_VERSION = 3;
/**
 * Raw object of version N → the shape of version N + 1, keyed by N. Fields stay untrusted: `readFields` validates
 * them after the last step.
 */
const MIGRATIONS: Readonly<Record<number, (raw: Record<string, unknown>) => Record<string, unknown>>> = {
  // v1 → v2: `ai` is new; its defaults come from the schema.
  1: (raw) => raw,
  // v2 → v3: `dev` is new; its defaults come from the schema.
  2: (raw) => raw,
};
/** Oldest version a file can be migrated from. */
const OLDEST_VERSION = 1;
const SETTINGS_NAME = 'settings';
export const SETTINGS_FILE = `${SETTINGS_NAME}.json`;
/** The one backup slot: the last unusable file, copied before it is first overwritten. */
export const SETTINGS_BACKUP_FILE = `${SETTINGS_FILE}.bak`;
/** A settings file is a few hundred bytes; anything past this is not one and is not read. */
export const SETTINGS_MAX_BYTES = 64 * 1024;
/** electron-store's sync channel (userData path + app version) for renderer-side stores; this app has none. */
const ELECTRON_STORE_CHANNEL = 'electron-store-get-data';

const sizePreset = z.custom<SizePreset>((v) => typeof v === 'string' && Object.hasOwn(SIZE_PRESETS_DIP, v));

/** Each field has its own default, so a bad one falls back alone (`readFields`). */
const aiSchema = z.object({
  /** The chosen preset; null until the user picks one (D-36). */
  preset: z.enum(PRESET_IDS).nullable().default(null),
  /** A model id for the presets that take one (local, custom); null = the preset's own. */
  model: z.string().min(1).max(AI_WORKER_LIMITS.modelIdMax).nullable().default(null),
  /** The endpoint of a local or custom preset (`https:`, or `http:` to loopback); null = the preset's default. */
  baseUrl: baseUrlSchema.nullable().default(null),
  /** Tokens per local day, at least one worst-case turn (`DAILY_BUDGET_MIN`; `ai:set` and the UI enforce it, M2-23). */
  dailyTokenBudget: z.int().min(DAILY_BUDGET_MIN).max(AI_WORKER_LIMITS.tokensMax).default(DAILY_TOKEN_BUDGET),
  /**
   * The destination (`destinationOf`) whose disclosure the user acknowledged; any other destination asks again, a
   * loopback one needs none and main writes null when it is selected (M2-18/M2-19).
   */
  disclosureAck: destinationSchema.nullable().default(null),
});

/** Longest repo path kept (a folder dialog path; Windows long paths beyond this are not supported for the repo). */
export const REPO_PATH_MAX = 1024;
/** GitHub caps an owner at 39 characters and a repo name at 100: a slug past this is not one. */
export const REPO_SLUG_MAX = 140;
/** Highest TCP port. */
const PORT_MAX = 0xffff;
/** A drive-letter absolute path (`C:\…`): no UNC (`\\host`), device (`\\?\`) or relative path. */
const DRIVE_ABSOLUTE = /^[A-Za-z]:\\/u;

/**
 * Characters Win32 refuses in a name after the drive (`:` included, so no `C:\repo:stream` alternate data stream),
 * and the C0 controls (NUL included).
 */
const PATH_FORBIDDEN = /[<>:"|?*\u0000-\u001f]/u;
/** A segment Win32 silently changes (it drops a trailing `.` or space), so the folder opened is not the one named. */
const SEGMENT_TRAILING = /[. ]$/u;
/** A reserved device name, with or without an extension (`nul.txt` is NUL): Win32 opens the device, not a folder. */
const DEVICE_NAME = /^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³]) *(?:\.|$)/iu;

/** A folder Win32 opens as named: no forbidden character after the drive and no changed or device segment. */
function isPlainWin32Path(value: string): boolean {
  const rest = value.slice('C:\\'.length);
  if (PATH_FORBIDDEN.test(rest)) return false;
  return rest === '' || rest.split('\\').every((part) => !SEGMENT_TRAILING.test(part) && !DEVICE_NAME.test(part));
}

/**
 * The picked repo's folder: drive-letter absolute, already canonical (`win32.resolve` leaves it unchanged: no `..`,
 * `/`, doubled or trailing separators), and plain (`isPlainWin32Path`; M4-08 security review). git gets it as
 * `-C <path>` (ADR 019 §2).
 */
const repoPathSchema = z
  .string()
  .min(3)
  .max(REPO_PATH_MAX)
  .refine((value) => DRIVE_ABSOLUTE.test(value) && isPlainWin32Path(value) && win32.resolve(value) === value, {
    message: 'not a canonical drive-absolute path',
  });

/**
 * `owner/name` as `gh repo view --json nameWithOwner` gives it (ADR 019 §1), by GitHub's rules (M4-08 security
 * review): an owner is 1–39 letters, digits or `-`; a name is 1–100 letters, digits, `_`, `.` or `-`; neither starts
 * with `-` (never an option), and `.` / `..` are not names.
 */
export const repoSlugSchema = z
  .string()
  .max(REPO_SLUG_MAX)
  .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.][A-Za-z0-9_.-]{0,99}$/u)
  .refine((value) => value.split('/').every((part) => part !== '.' && part !== '..'), { message: 'dot segment' });

/** Each field has its own default, so a bad one falls back alone (`readFields`). */
const devSchema = z.object({
  /** Claude Code hooks route on (ADR 018 §2). */
  hooks: z.boolean().default(false),
  /** MCP route on (ADR 018 §3). */
  mcp: z.boolean().default(false),
  /** git / GitHub Actions watcher on (ADR 019). */
  ci: z.boolean().default(false),
  /** Proactive notices in the bubble (ADR 017 §1 reuse). */
  notices: z.boolean().default(false),
  /** The listener's port, chosen once by binding port 0 at the first enable (ADR 018 §1); null until then. */
  port: z.int().min(1).max(PORT_MAX).nullable().default(null),
  /** The repo the user picked (ADR 019 §1); null = none, git/CI features hidden. */
  repo: z.object({ path: repoPathSchema, slug: repoSlugSchema }).strict().nullable().default(null),
});

const settingsSchema = z.object({
  /** Pack id of the character on stage; whether that pack still exists is the registry's call, not this file's. */
  activeCharacter: z.string().regex(PACK_ID).default(DEFAULT_CHARACTER),
  sizePreset: sizePreset.default(DEFAULT_SIZE_PRESET),
  layer: z.enum(LAYERS).default(DEFAULT_LAYER),
  ai: aiSchema.default(aiSchema.parse({})),
  dev: devSchema.default(devSchema.parse({})),
});

export type Settings = z.infer<typeof settingsSchema>;

export const DEFAULT_SETTINGS: Settings = settingsSchema.parse({});

const versionSchema = z.object({ version: z.int().min(0) });

export interface SettingsStore {
  get(): Settings;
  /**
   * Validates and saves the change. Throws on a value outside the schema or a key holding `undefined` (a caller bug);
   * a disk error is logged and shows in `persistence()`.
   */
  set(change: Partial<Settings>): void;
  /** `unavailable`: the file could not be opened; the first change retries the open once. */
  persistence(): StoragePersistence;
}

export interface SettingsOptions {
  /** Directory of `settings.json`: `app.getPath('userData')`, a temp dir in tests. */
  readonly dir: string;
  readonly log: (message: string) => void;
}

type Loaded =
  | { readonly settings: Settings; readonly writable: true; readonly backup: boolean }
  /** A file from a newer version: it stays as written. */
  | { readonly settings: Settings; readonly writable: false };

type FileRead =
  | { readonly kind: 'missing' }
  | { readonly kind: 'unusable'; readonly why: string }
  | {
      readonly kind: 'parsed';
      readonly value: unknown;
    };

interface Opened {
  readonly store: Store;
  readonly loaded: Loaded;
}

type Report = (why: string) => void;

export function openSettings({ dir, log }: SettingsOptions): SettingsStore {
  const report: Report = (why) => {
    log(`[settings] ${SETTINGS_FILE} ${why}`);
  };
  const path = join(dir, SETTINGS_FILE);
  let writer: Store | undefined;
  let backupDue = false;
  let state: StoragePersistence = 'unavailable';
  let current = DEFAULT_SETTINGS;
  let retryOpen = false;

  const adopt = ({ store, loaded }: Opened): void => {
    current = loaded.settings;
    if (loaded.writable) {
      writer = store;
      backupDue = loaded.backup;
      state = 'persistent';
    } else {
      state = 'read-only';
    }
  };

  const opened = tryOpen(dir, path, report);
  if (opened instanceof Error) {
    // Permissions, a file in place of the directory: defaults in memory, one retry on the first change.
    report(`unreadable (${errorCode(opened)}): using the defaults, changes not saved`);
    retryOpen = true;
  } else {
    adopt(opened);
  }

  return {
    get: () => current,
    persistence: () => state,
    set(change) {
      // Typed out by exactOptionalPropertyTypes; a JS caller or a spread of a wider type still gets here.
      const values: readonly unknown[] = Object.values(change);
      if (values.includes(undefined)) throw new TypeError('[settings] a change key holds undefined');
      current = settingsSchema.parse({ ...current, ...change });
      if (retryOpen) {
        retryOpen = false;
        const reopened = tryOpen(dir, path, report);
        if (!(reopened instanceof Error)) {
          adopt(reopened);
          current = settingsSchema.parse({ ...current, ...change });
        }
      }
      if (writer === undefined) return;
      if (backupDue) {
        backupDue = false;
        try {
          copyFileSync(path, join(dir, SETTINGS_BACKUP_FILE));
        } catch (error) {
          report(`not backed up (${errorCode(error)})`);
        }
      }
      try {
        writer.store = { version: SETTINGS_VERSION, ...current };
        if (state === 'write-failed') report('saved again');
        state = 'persistent';
      } catch (error) {
        if (state !== 'write-failed') report(`not saved (${errorCode(error)})`);
        state = 'write-failed';
      }
    },
  };
}

/** The store as the writer plus what the file holds; the error when either cannot be opened. */
function tryOpen(dir: string, path: string, report: Report): Opened | Error {
  let store: Store;
  try {
    // conf's own read is not used: the file is read below, so conf never sees (or throws on) its text.
    store = new Store<Record<string, unknown>>({
      cwd: dir,
      name: SETTINGS_NAME,
      deserialize: () => ({}),
      clearInvalidConfig: false,
    });
  } catch (error) {
    return toError(error);
  } finally {
    // The constructor registers this channel once per process; no page uses it, and it is outside the zod contracts.
    ipcMain.removeAllListeners(ELECTRON_STORE_CHANNEL);
  }
  try {
    return { store, loaded: load(readSettingsFile(path), report) };
  } catch (error) {
    return toError(error);
  }
}

/** Throws for a file that is there but cannot be read (the caller's open failure). */
function readSettingsFile(path: string): FileRead {
  let size: number;
  try {
    size = statSync(path).size;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { kind: 'missing' };
    throw error;
  }
  if (size > SETTINGS_MAX_BYTES) return { kind: 'unusable', why: `is larger than ${String(SETTINGS_MAX_BYTES)} bytes` };
  // An editor (Notepad) may save a byte order mark, which is not JSON.
  const text = readFileSync(path, 'utf8').replace(/^﻿/u, '');
  try {
    return { kind: 'parsed', value: JSON.parse(text) };
  } catch {
    // The parse error quotes the file: only the fact is kept.
    return { kind: 'unusable', why: 'is not valid JSON' };
  }
}

function load(read: FileRead, report: Report): Loaded {
  if (read.kind === 'missing') return { settings: DEFAULT_SETTINGS, writable: true, backup: false };
  if (read.kind === 'unusable') return unusable(read.why, report);
  const raw = read.value;
  if (!isRecord(raw)) return unusable('is not a JSON object', report);
  // An empty object: first run.
  if (Object.keys(raw).length === 0) return { settings: DEFAULT_SETTINGS, writable: true, backup: false };
  const version = versionSchema.safeParse(raw);
  if (!version.success) return unusable('has no valid version', report);
  const v = version.data.version;
  if (v < OLDEST_VERSION) return unusable(`version ${String(v)} has no migration`, report);
  const { settings, invalid } = readFields(migrateFrom(v, raw));
  const defaulted = invalid.length > 0 ? `invalid fields (${invalid.join(', ')}) use the defaults` : undefined;
  if (v > SETTINGS_VERSION) {
    const why = `is from a newer version (${String(v)} > ${String(SETTINGS_VERSION)}): kept unchanged, known fields read`;
    report(defaulted === undefined ? why : `${why}, ${defaulted}`);
    return { settings, writable: false };
  }
  if (defaulted !== undefined) report(`has ${defaulted}`);
  return { settings, writable: true, backup: false };
}

function unusable(why: string, report: Report): Loaded {
  report(`${why}: using the defaults`);
  return { settings: DEFAULT_SETTINGS, writable: true, backup: true };
}

/** Applies each migration from `version` up to the current one (a newer file is read as it is). */
function migrateFrom(version: number, raw: Record<string, unknown>): Record<string, unknown> {
  let migrated = raw;
  for (let v = version; v < SETTINGS_VERSION; v += 1) {
    const step = MIGRATIONS[v];
    if (step === undefined) throw new Error(`[settings] no migration from version ${String(v)}`);
    migrated = step(migrated);
  }
  return migrated;
}

/** The sections read field by field (`readFields`). */
const SECTIONS = { ai: aiSchema.shape, dev: devSchema.shape } as const satisfies Record<
  string,
  Readonly<Record<string, z.ZodType>>
>;

/**
 * Each field on its own, one object level deep (`ai.*`, `dev.*`): one that fails its schema gets its default. Only
 * schema keys are named, never values; unknown keys are dropped.
 */
function readFields(raw: Record<string, unknown>): { settings: Settings; invalid: string[] } {
  // A section object is read field by field; anything else in its place is one invalid field.
  const nested = Object.entries(SECTIONS).flatMap(([name, shape]) => {
    const value = raw[name];
    return isRecord(value) ? [{ name, ...validFields(shape, value, `${name}.`) }] : [];
  });
  const sectionNames = new Set(nested.map(({ name }) => name));
  const top = validFields(
    settingsSchema.shape,
    Object.fromEntries(Object.entries(raw).filter(([key]) => !sectionNames.has(key))),
    '',
  );
  const invalid = [...top.invalid, ...nested.flatMap((section) => section.invalid)];
  const valid = { ...top.valid, ...Object.fromEntries(nested.map(({ name, valid: fields }) => [name, fields])) };
  // Every field left passed its own schema, and the objects add no cross-field rule, so this cannot throw.
  return { settings: settingsSchema.parse(valid), invalid };
}

/** The fields of `raw` that pass their own schema in `shape`, and the names (with `prefix`) of those that do not. */
function validFields(
  shape: Readonly<Record<string, z.ZodType>>,
  raw: unknown,
  prefix: string,
): { valid: Record<string, unknown>; invalid: string[] } {
  if (!isRecord(raw)) return { valid: {}, invalid: [] };
  const invalid = Object.entries(shape)
    .filter(([key, field]) => key in raw && !field.safeParse(raw[key]).success)
    .map(([key]) => key);
  const valid = Object.fromEntries(
    Object.entries(raw).filter(([key]) => Object.hasOwn(shape, key) && !invalid.includes(key)),
  );
  return { valid, invalid: invalid.map((key) => `${prefix}${key}`) };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const toError = (error: unknown): Error => (error instanceof Error ? error : new Error('unknown error'));

function errorCode(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  const code = 'code' in error ? error.code : undefined;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/u.test(code) ? code : error.name;
}
