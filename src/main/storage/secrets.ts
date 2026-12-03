// API keys (plan M2-11, SPEC §10, rules/security.md): only through Electron `safeStorage` (DPAPI on Windows), in
// `userData/secrets.json` as base64 blobs, never in `settings.json`, logs, errors or IPC responses. `safeStorage` is
// injected so tests use a fake. A key is decrypted per turn (`getKey`) and goes to the worker only inside that turn's
// message (ADR 017). Slots: Haiku and Opus share the Anthropic key, the OpenAI-compatible endpoint has its own, Ollama
// has none. A key is trimmed, then validated with `apiKeySchema` (the port's own key schema) before it is stored, and
// again after it is decrypted. `no-secrets` (the plan's `planTurn` provider state): encryption is unavailable, or a
// stored blob does not decrypt (another Windows user or machine) or decrypts to something that is not a key. Logs name
// the slot and a code, never a key, a blob or an error message (it may quote input).
// The custom endpoint's key is bound to its destination (M2-10/11 review): stored with the `https:` origin it was
// saved for (`destinationOf`, shared), and `getKey` / `hasKey` answer `none` / false for any other origin, so a changed
// base URL never receives the old key. A key is never saved for a plain `http:` destination (a loopback server needs
// none). Version 1 files stored the custom blob without an origin: it is dropped on read (fail closed, logged).
// A file this version cannot read (a newer version, an unknown shape, not JSON, oversized, a read error other than
// "missing") gives no keys and is never overwritten: `setKey` / `clearKey` fail until the user confirms
// «Reset keys» in settings (`reset`: the file moves to `secrets.json.bak`, the store starts empty; M2-23).
// Protection: DPAPI binds a blob to this Windows user, so any process running as the same user can decrypt it (SPEC
// §10). The file `mode 0o600` is no protection on NTFS (Node ignores it there); it only matters elsewhere. Writes are
// durable: temp file written and fsynced, then renamed over the old one.
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { PresetId } from '../../content/providers.ts';
import { apiKeySchema, destinationOf } from '../../shared/ai-worker.ts';

export const SECRETS_FILE = 'secrets.json';
/** Where «Reset keys» moves a file this version cannot use (M2-23); an older backup is replaced. */
export const SECRETS_BACKUP_FILE = `${SECRETS_FILE}.bak`;
/** v2: the custom endpoint's entry is `{ blob, origin }` (v1: a bare blob, read with that entry dropped). */
const SECRETS_VERSION = 2;
/**
 * A few base64 blobs; a larger main file is not this file and is not read (there is no journal sidecar: the size
 * gate is on `secrets.json` itself).
 */
const SECRETS_MAX_BYTES = 64 * 1024;
/** A blob of a key of `keyMax` chars is well under this (DPAPI adds a header of a few hundred bytes). */
const BLOB_MAX_CHARS = 8 * 1024;

export const KEY_SLOTS = ['anthropic', 'openai-compatible'] as const;
export type KeySlot = (typeof KEY_SLOTS)[number];

const SLOT_OF: Readonly<Record<PresetId, KeySlot | null>> = {
  haiku: 'anthropic',
  opus: 'anthropic',
  'openai-compatible': 'openai-compatible',
  ollama: null,
};

/** The key slot a preset reads; null for a preset that takes no key (Ollama). */
export const keySlotOf = (preset: PresetId): KeySlot | null => SLOT_OF[preset];

/** The slice of Electron `safeStorage` used here. */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

/** `available`: keys can be saved and read; `no-secrets`: `safeStorage` cannot encrypt (cloud presets disabled). */
export type SecretsState = 'available' | 'no-secrets';

export type KeyRead =
  | { readonly kind: 'key'; readonly key: string }
  /** No key saved for that slot and destination (or the preset takes none). */
  | { readonly kind: 'none' }
  /** A key is saved but cannot be read now. */
  | { readonly kind: 'no-secrets' };

/** Why the file cannot be written: it is from a newer version, or this version cannot read it (kept as it is). */
export type WriteRefusal = 'write-failed' | 'newer-file';

export type SetKeyResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: 'invalid' | 'invalid-destination' | 'no-slot' | 'no-secrets' | WriteRefusal;
    };

export type ClearKeyResult = { readonly ok: true } | { readonly ok: false; readonly code: WriteRefusal };

/** `write-failed`: the file could not be moved aside (or the empty set not written); nothing changed. */
export type ResetResult = { readonly ok: true } | { readonly ok: false; readonly code: 'write-failed' };

/**
 * `destination` = `destinationOf(baseUrl)` of the endpoint the key is for. The custom endpoint's slot requires it
 * (compared with `===`); the Anthropic slot ignores it (the SDK's own endpoint).
 */
export interface SecretsStore {
  state(): SecretsState;
  /**
   * A key is saved for the preset's slot (and, for the custom endpoint, for this destination), readable or not. Never
   * the key itself: this is what IPC may show.
   */
  hasKey(preset: PresetId, destination?: string): boolean;
  /** Decrypts the slot's key for one turn; the caller must not keep it. */
  getKey(preset: PresetId, destination?: string): KeyRead;
  /**
   * Trims and validates the pasted key, then stores it encrypted, replacing the slot's key. The custom endpoint's key
   * needs an `https:` destination (`invalid-destination` otherwise).
   */
  setKey(preset: PresetId, pasted: string, destination?: string): SetKeyResult;
  /** Removes the slot's key (ok when there is none). A disk error is logged. */
  clearKey(preset: PresetId): ClearKeyResult;
  /** The file is there but this version cannot use it (`setKey` / `clearKey` refuse): «Reset keys» is the way out. */
  locked(): boolean;
  /**
   * «Reset keys» (M2-23, the user confirmed): a locked file is moved to `SECRETS_BACKUP_FILE` (replacing an older one,
   * which is restored when the move fails)
   * and the store starts empty; a readable file has every key removed (a readable key is never copied aside).
   */
  reset(): ResetResult;
}

export interface SecretsOptions {
  /** Directory of `secrets.json`: `app.getPath('userData')`, a temp dir in tests. */
  readonly dir: string;
  readonly log: (message: string) => void;
  /** Electron's `safeStorage` (usable after `app` ready), a fake in tests. */
  readonly safeStorage: SafeStorageLike;
  /** `fs.renameSync`; tests inject a failing one for `reset`'s recovery path. */
  readonly renameSync?: (from: string, to: string) => void;
}

const blobSchema = z.base64().min(1).max(BLOB_MAX_CHARS);
/** An `https:` origin exactly as `destinationOf` gives it (a key never goes over plain `http:`). */
const keyOriginSchema = z
  .string()
  .refine((value) => value.startsWith('https:') && destinationOf(value) === value, { message: 'not an https origin' });
const customEntrySchema = z.object({ blob: blobSchema, origin: keyOriginSchema }).strict();
const fileSchema = z
  .object({
    version: z.literal(SECRETS_VERSION),
    keys: z.object({ anthropic: blobSchema.optional(), 'openai-compatible': customEntrySchema.optional() }).strict(),
  })
  .strict();
const fileSchemaV1 = z.object({ version: z.literal(1), keys: z.partialRecord(z.enum(KEY_SLOTS), blobSchema) }).strict();
const versionSchema = z.object({ version: z.int() });

interface Entries {
  readonly anthropic?: string | undefined;
  readonly 'openai-compatible'?: { readonly blob: string; readonly origin: string } | undefined;
}

type FileRead =
  | { readonly kind: 'ok'; readonly entries: Entries }
  /** Unreadable or unknown: no keys, never overwritten. */
  | { readonly kind: 'locked'; readonly refusal: WriteRefusal };

export function openSecrets({ dir, log, safeStorage, renameSync: rename = renameSync }: SecretsOptions): SecretsStore {
  const path = join(dir, SECRETS_FILE);
  const report = (why: string): void => {
    log(`[secrets] ${SECRETS_FILE} ${why}`);
  };
  const read = readFile(path, report);
  let entries: Entries = read.kind === 'ok' ? read.entries : {};
  let locked: WriteRefusal | undefined = read.kind === 'locked' ? read.refusal : undefined;
  /** Slots whose blob did not decrypt, reported once each per session. */
  const reported = new Set<KeySlot>();

  const available = (): boolean => {
    try {
      return safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  };

  /** The slot's blob for this destination (the custom slot only for its own origin). */
  const blobFor = (slot: KeySlot, destination: string | undefined): string | undefined => {
    if (slot === 'anthropic') return entries.anthropic;
    const entry = entries['openai-compatible'];
    return entry !== undefined && destination !== undefined && entry.origin === destination ? entry.blob : undefined;
  };

  /** Writes `next` durably (temp file, fsync, rename); false when it did not reach the disk. */
  const save = (next: Entries): boolean => {
    const tmp = `${path}.tmp`;
    let fd: number | undefined;
    try {
      // `mode` has no effect on NTFS (see the header); DPAPI is the protection.
      fd = openSync(tmp, 'w', 0o600);
      writeSync(fd, JSON.stringify({ version: SECRETS_VERSION, keys: next }));
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(tmp, path);
      entries = next;
      return true;
    } catch (error) {
      report(`not saved (${errorCode(error)})`);
      if (fd !== undefined) closeQuietly(fd);
      rmSync(tmp, { force: true });
      return false;
    }
  };

  return {
    state: () => (available() ? 'available' : 'no-secrets'),
    hasKey(preset, destination) {
      const slot = keySlotOf(preset);
      return slot !== null && blobFor(slot, destination) !== undefined;
    },
    getKey(preset, destination) {
      const slot = keySlotOf(preset);
      const blob = slot === null ? undefined : blobFor(slot, destination);
      if (slot === null || blob === undefined) return { kind: 'none' };
      if (!available()) return { kind: 'no-secrets' };
      let plain: string;
      try {
        plain = safeStorage.decryptString(Buffer.from(blob, 'base64'));
      } catch {
        if (!reported.has(slot)) report(`${slot} key cannot be decrypted: treated as no-secrets`);
        reported.add(slot);
        return { kind: 'no-secrets' };
      }
      const key = apiKeySchema.safeParse(plain);
      if (!key.success) {
        if (!reported.has(slot)) report(`${slot} key is not a valid key: treated as no-secrets`);
        reported.add(slot);
        return { kind: 'no-secrets' };
      }
      return { kind: 'key', key: key.data };
    },
    setKey(preset, pasted, destination) {
      const slot = keySlotOf(preset);
      if (slot === null) return { ok: false, code: 'no-slot' };
      const key = apiKeySchema.safeParse(pasted.trim());
      if (!key.success) return { ok: false, code: 'invalid' };
      const origin = slot === 'openai-compatible' ? keyOriginSchema.safeParse(destination) : undefined;
      if (origin?.success === false) return { ok: false, code: 'invalid-destination' };
      if (locked !== undefined) return { ok: false, code: locked };
      if (!available()) return { ok: false, code: 'no-secrets' };
      let blob: string;
      try {
        blob = safeStorage.encryptString(key.data).toString('base64');
      } catch {
        // The error text may quote the input: only the fact is logged.
        report(`${slot} key not encrypted`);
        return { ok: false, code: 'write-failed' };
      }
      const next: Entries =
        origin === undefined
          ? { ...entries, anthropic: blob }
          : { ...entries, 'openai-compatible': { blob, origin: origin.data } };
      if (!save(next)) return { ok: false, code: 'write-failed' };
      reported.delete(slot);
      return { ok: true };
    },
    clearKey(preset) {
      const slot = keySlotOf(preset);
      if (slot === null) return { ok: true };
      // A locked file may hold this slot in a shape this version cannot read: never reported as cleared.
      if (locked !== undefined) return { ok: false, code: locked };
      if (entries[slot] === undefined) return { ok: true };
      return save({ ...entries, [slot]: undefined }) ? { ok: true } : { ok: false, code: 'write-failed' };
    },
    locked: () => locked !== undefined,
    reset() {
      if (locked === undefined) {
        if (Object.values(entries).every((entry) => entry === undefined)) return { ok: true };
        if (!save({})) return { ok: false, code: 'write-failed' };
        reported.clear();
        report('reset: every key removed');
        return { ok: true };
      }
      // The older backup is moved aside (never deleted first), the locked file takes its name, then the aside copy
      // goes; a failed main move puts the older backup back. Only a file is replaced: a directory as the backup fails.
      const backup = join(dir, SECRETS_BACKUP_FILE);
      const aside = `${backup}.old`;
      let movedAside = false;
      try {
        if (exists(backup)) {
          if (!statSync(backup).isFile()) throw Object.assign(new Error('backup is not a file'), { code: 'EISDIR' });
          rmSync(aside, { force: true });
          rename(backup, aside);
          movedAside = true;
        }
        rename(path, backup);
      } catch (error) {
        if (movedAside) {
          try {
            rename(aside, backup);
          } catch (restore) {
            report(`older backup left as ${SECRETS_BACKUP_FILE}.old (${errorCode(restore)})`);
          }
        }
        report(`not reset (${errorCode(error)}): kept as it is`);
        return { ok: false, code: 'write-failed' };
      }
      if (movedAside) {
        try {
          rmSync(aside, { force: true });
        } catch (error) {
          report(`older backup not removed (${errorCode(error)})`);
        }
      }
      entries = {};
      locked = undefined;
      reported.clear();
      report(`reset: moved to ${SECRETS_BACKUP_FILE}, starting with no keys`);
      return { ok: true };
    },
  };
}

/** Something (a file or not) is at `target`. */
function exists(target: string): boolean {
  try {
    statSync(target);
    return true;
  } catch {
    return false;
  }
}

/** The stored entries (empty when missing), or `locked` (logged): the file is there but this version cannot use it. */
function readFile(path: string, report: (why: string) => void): FileRead {
  const lockedBecause = (why: string, refusal: WriteRefusal = 'write-failed'): FileRead => {
    report(`${why}: no keys, kept as it is (not overwritten)`);
    return { kind: 'locked', refusal };
  };
  let text: string;
  try {
    if (statSync(path).size > SECRETS_MAX_BYTES) {
      return lockedBecause(`is larger than ${String(SECRETS_MAX_BYTES)} bytes`);
    }
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { kind: 'ok', entries: {} };
    return lockedBecause(`unreadable (${errorCode(error)})`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // The parse error quotes the file: only the fact is kept.
    return lockedBecause('is not valid JSON');
  }
  const version = versionSchema.safeParse(json);
  if (version.success && version.data.version > SECRETS_VERSION) {
    return lockedBecause(`is from a newer version (${String(version.data.version)})`, 'newer-file');
  }
  const current = fileSchema.safeParse(json);
  if (current.success) return { kind: 'ok', entries: current.data.keys };
  const v1 = fileSchemaV1.safeParse(json);
  if (!v1.success) return lockedBecause('has an unknown shape');
  const { anthropic, 'openai-compatible': custom } = v1.data.keys;
  if (custom !== undefined) report('openai-compatible key has no saved endpoint (version 1): dropped, set it again');
  return { kind: 'ok', entries: anthropic === undefined ? {} : { anthropic } };
}

function closeQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // Already reported through the write error.
  }
}

function errorCode(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  const code = 'code' in error ? error.code : undefined;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/u.test(code) ? code : error.name;
}
