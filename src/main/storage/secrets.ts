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
// durable: temp file written and fsynced, then renamed over the old one. A leftover temp file is removed and the new
// one created exclusively (`wx`), so a link planted at that name is never written through (M4-08 security review).
// v3 (plan M4-08, ADR 018 §5) adds the dev companion's token, slot `devToken`: one per install, `DEV_TOKEN_BYTES`
// random bytes as base64url, encrypted like a key. `getOrCreateDevToken` makes it on first use (the first enable of
// hooks or MCP) and `rotateDevToken` replaces it («Rotate token»); both refuse without `safeStorage` (the dev servers
// then cannot be enabled, the reason shown) or with a locked file. A stored token that no longer decrypts (another
// Windows user or machine) or is not a token is replaced on the next `getOrCreateDevToken` (logged, `replaced: true`
// in the result): Claude Code's configs must be copied again, and M4-16/19 say so. The token goes to the listener and
// the clipboard writer in main only, never over IPC (the settings page shows masked snippets) and never into a log.
// «Reset keys» of a readable file removes the API keys and keeps the token (it is not an AI key; rotating is its own
// action); a locked file moves aside whole. A v2 file is read as v3 with no token.
// Async API (M4-25 finding 4, Electron 45 typings): the sync `encryptString` / `decryptString` /
// `isEncryptionAvailable` are deprecated (the first prints a console warning), so only `encryptStringAsync`,
// `decryptStringAsync` and `isAsyncEncryptionAvailable` are used. Per the typings, data encrypted with the sync API
// decrypts with `decryptStringAsync`, so existing files need no migration step; a blob it flags `shouldReEncrypt`
// (old key or security level) is re-encrypted in the background, only if it is still the stored one. Every write
// (keys, token, «Reset keys», a re-encryption) runs through one promise queue: two writes never interleave, so an
// encrypt awaited by one can never drop another's change. Availability is checked once at open (`ready`, also for a
// locked file; it decrypts the stored dev token for the sync `storedDevToken` mask), after «Reset keys» and before
// each encrypt / decrypt; `state()` / `devTokenState()` read that cache (fail closed: `no-secrets` until `ready`).
// `getKey` answers `none` when a write replaced the blob during its decrypt (a turn never gets a cleared key).
import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { PresetId } from '../../content/providers.ts';
import { apiKeySchema, destinationOf } from '../../shared/ai-worker.ts';

export const SECRETS_FILE = 'secrets.json';
/** Where «Reset keys» moves a file this version cannot use (M2-23); an older backup is replaced. */
export const SECRETS_BACKUP_FILE = `${SECRETS_FILE}.bak`;
/**
 * v3: `devToken` (M4-08). v2: the custom endpoint's entry is `{ blob, origin }` (v1: a bare blob, read with that entry
 * dropped).
 */
const SECRETS_VERSION = 3;
/**
 * A few base64 blobs; a larger main file is not this file and is not read (there is no journal sidecar: the size
 * gate is on `secrets.json` itself).
 */
const SECRETS_MAX_BYTES = 64 * 1024;
/** A blob of a key of `keyMax` chars is well under this (DPAPI adds a header of a few hundred bytes). */
const BLOB_MAX_CHARS = 8 * 1024;

export const KEY_SLOTS = ['anthropic', 'openai-compatible'] as const;
/** Random bytes in the dev token (ADR 018 §5): 43 base64url characters. */
export const DEV_TOKEN_BYTES = 32;
/** The dev token exactly as `getOrCreateDevToken` makes it: `DEV_TOKEN_BYTES` bytes, base64url without padding. */
export const DEV_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
export type KeySlot = (typeof KEY_SLOTS)[number];

const SLOT_OF: Readonly<Record<PresetId, KeySlot | null>> = {
  haiku: 'anthropic',
  opus: 'anthropic',
  'openai-compatible': 'openai-compatible',
  ollama: null,
};

/** The key slot a preset reads; null for a preset that takes no key (Ollama). */
export const keySlotOf = (preset: PresetId): KeySlot | null => SLOT_OF[preset];

/** The slice of Electron `safeStorage` used here: the async API only (the sync one is deprecated in Electron 45). */
export interface SafeStorageLike {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(plainText: string): Promise<Buffer>;
  /** `shouldReEncrypt`: the blob used an old key or security level; encrypt `result` again to refresh it. */
  decryptStringAsync(encrypted: Buffer): Promise<{ readonly shouldReEncrypt: boolean; readonly result: string }>;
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

/**
 * Whether the dev token can be made or read now: `no-secrets` = `safeStorage` cannot encrypt (the dev servers cannot
 * be enabled); `locked` = the file is there but this version cannot use it («Reset keys» first).
 */
export type DevTokenState = 'available' | 'no-secrets' | 'locked';

/** The token is for the listener and the clipboard writer in main only: never logged, never sent over IPC. */
export type DevTokenResult =
  /**
   * `replaced`: a stored token that no longer decrypted (another Windows user or machine) or was not a token was
   * replaced by this call, so Claude Code's configs carry a dead token: M4-16/19 tell the user to copy them again.
   * False for a first token, the stored one and a user-requested rotation.
   */
  | { readonly ok: true; readonly token: string; readonly replaced: boolean }
  | { readonly ok: false; readonly code: 'no-secrets' | 'locked' | 'write-failed' };

/** `write-failed`: the file could not be moved aside (or the empty set not written); nothing changed. */
export type ResetResult = { readonly ok: true } | { readonly ok: false; readonly code: 'write-failed' };

/**
 * `destination` = `destinationOf(baseUrl)` of the endpoint the key is for. The custom endpoint's slot requires it
 * (compared with `===`); the Anthropic slot ignores it (the SDK's own endpoint).
 */
export interface SecretsStore {
  /**
   * Settles (never rejects) once availability is known and the stored dev token is decrypted; until then `state()` /
   * `devTokenState()` say `no-secrets` and `storedDevToken()` null. The async methods wait for it themselves.
   */
  readonly ready: Promise<void>;
  /** From the availability cache (refreshed by every async call). */
  state(): SecretsState;
  /**
   * A key is saved for the preset's slot (and, for the custom endpoint, for this destination), readable or not. Never
   * the key itself: this is what IPC may show.
   */
  hasKey(preset: PresetId, destination?: string): boolean;
  /** Decrypts the slot's key for one turn; the caller must not keep it. */
  getKey(preset: PresetId, destination?: string): Promise<KeyRead>;
  /**
   * Trims and validates the pasted key, then stores it encrypted, replacing the slot's key. The custom endpoint's key
   * needs an `https:` destination (`invalid-destination` otherwise).
   */
  setKey(preset: PresetId, pasted: string, destination?: string): Promise<SetKeyResult>;
  /** Removes the slot's key (ok when there is none). A disk error is logged. */
  clearKey(preset: PresetId): Promise<ClearKeyResult>;
  /** The file is there but this version cannot use it (`setKey` / `clearKey` refuse): «Reset keys» is the way out. */
  locked(): boolean;
  /**
   * «Reset keys» (M2-23, the user confirmed): a locked file is moved to `SECRETS_BACKUP_FILE` (replacing an older one,
   * which is restored when the move fails)
   * and the store starts empty; a readable file has every API key removed (a readable key is never copied aside) and
   * keeps the dev token.
   */
  reset(): Promise<ResetResult>;
  /** Whether the dev token can be made or read now (the dev servers' enable check, ADR 018 §5). */
  devTokenState(): DevTokenState;
  /** The stored dev token, or a new one saved first (none yet, or the stored one is unreadable). */
  getOrCreateDevToken(): Promise<DevTokenResult>;
  /** «Rotate token»: a new token replaces the stored one (saved before it is returned). */
  rotateDevToken(): Promise<DevTokenResult>;
  /**
   * The stored dev token if it is there and readable, else null; never makes one (M4-18: the clipboard mask). Sync
   * for the prompt mask: the last token decrypted (at `ready`) or saved by this store, whatever a later availability
   * check says (masking needs no encryption).
   */
  storedDevToken(): string | null;
}

export interface SecretsOptions {
  /** Directory of `secrets.json`: `app.getPath('userData')`, a temp dir in tests. */
  readonly dir: string;
  readonly log: (message: string) => void;
  /** Electron's `safeStorage` (usable after `app` ready), a fake in tests. */
  readonly safeStorage: SafeStorageLike;
  /** `fs.renameSync` for every move (saves and `reset`); tests inject a failing one. */
  readonly renameSync?: (from: string, to: string) => void;
}

const blobSchema = z.base64().min(1).max(BLOB_MAX_CHARS);
/** An `https:` origin exactly as `destinationOf` gives it (a key never goes over plain `http:`). */
const keyOriginSchema = z
  .string()
  .refine((value) => value.startsWith('https:') && destinationOf(value) === value, { message: 'not an https origin' });
const customEntrySchema = z.object({ blob: blobSchema, origin: keyOriginSchema }).strict();
const v2KeysSchema = z
  .object({ anthropic: blobSchema.optional(), 'openai-compatible': customEntrySchema.optional() })
  .strict();
const fileSchema = z
  .object({
    version: z.literal(SECRETS_VERSION),
    keys: v2KeysSchema.extend({ devToken: blobSchema.optional() }).strict(),
  })
  .strict();
const fileSchemaV2 = z.object({ version: z.literal(2), keys: v2KeysSchema }).strict();
const fileSchemaV1 = z.object({ version: z.literal(1), keys: z.partialRecord(z.enum(KEY_SLOTS), blobSchema) }).strict();
const versionSchema = z.object({ version: z.int() });

interface Entries {
  readonly anthropic?: string | undefined;
  readonly 'openai-compatible'?: { readonly blob: string; readonly origin: string } | undefined;
  readonly devToken?: string | undefined;
}

/** Where a blob is stored: an API key slot or the dev token. */
type Entry = KeySlot | 'devToken';

type StoredToken =
  { readonly kind: 'token'; readonly token: string } | { readonly kind: 'none' } | { readonly kind: 'unreadable' };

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
  /** The last availability answer; false until `ready` (fail closed). */
  let canEncrypt = false;
  /** The stored dev token as last decrypted or saved here (`storedDevToken`); null when none or unreadable. */
  let cachedToken: string | null = null;

  /** Asks `safeStorage` again and updates the cache; a rejection counts as unavailable. */
  const checkAvailable = async (): Promise<boolean> => {
    try {
      canEncrypt = await safeStorage.isAsyncEncryptionAvailable();
    } catch {
      canEncrypt = false;
    }
    return canEncrypt;
  };

  /** The blob's plain text, or undefined when it does not decrypt (the error may quote input: never logged). */
  const decrypt = async (blob: string): Promise<{ readonly plain: string; readonly stale: boolean } | undefined> => {
    try {
      const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(Buffer.from(blob, 'base64'));
      return { plain: result, stale: shouldReEncrypt };
    } catch {
      return undefined;
    }
  };

  /** The base64 blob of `plain`, or undefined when encryption failed (the error may quote input: never logged). */
  const encrypt = async (plain: string): Promise<string | undefined> => {
    try {
      return (await safeStorage.encryptStringAsync(plain)).toString('base64');
    } catch {
      return undefined;
    }
  };

  /** The blob stored for `entry`, whatever its destination. */
  const storedBlob = (entry: Entry): string | undefined =>
    entry === 'openai-compatible' ? entries['openai-compatible']?.blob : entries[entry];

  /** The slot's blob for this destination (the custom slot only for its own origin). */
  const blobFor = (slot: KeySlot, destination: string | undefined): string | undefined => {
    if (slot === 'anthropic') return entries.anthropic;
    const entry = entries['openai-compatible'];
    return entry !== undefined && destination !== undefined && entry.origin === destination ? entry.blob : undefined;
  };

  /** Writes `next` durably (temp file, fsync, rename); false when it did not reach the disk. Only inside `serial`. */
  const save = (next: Entries): boolean => {
    const tmp = `${path}.tmp`;
    let fd: number | undefined;
    try {
      // A leftover temp file (a crash, or a link planted in its place) is removed, then the name is created afresh
      // (`wx` fails on anything there): a write never follows an existing link to another file. `mode` has no
      // effect on NTFS (see the header); DPAPI is the protection.
      rmSync(tmp, { force: true });
      fd = openSync(tmp, 'wx', 0o600);
      writeSync(fd, JSON.stringify({ version: SECRETS_VERSION, keys: next }));
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      rename(tmp, path);
      entries = next;
      return true;
    } catch (error) {
      report(`not saved (${errorCode(error)})`);
      if (fd !== undefined) closeQuietly(fd);
      removeQuietly(tmp);
      return false;
    }
  };

  /** The stored token, or why there is none to use (`unreadable`: it is there but does not decrypt to a token). */
  const readDevToken = async (): Promise<StoredToken> => {
    const blob = entries.devToken;
    if (blob === undefined) return { kind: 'none' };
    const decrypted = await decrypt(blob);
    if (decrypted === undefined || !DEV_TOKEN_PATTERN.test(decrypted.plain)) return { kind: 'unreadable' };
    if (decrypted.stale) refreshLater('devToken', blob, decrypted.plain);
    return { kind: 'token', token: decrypted.plain };
  };

  /** The write queue's last link (declared before `ready`, which may queue a re-encryption). */
  let tail: Promise<unknown> = Promise.resolve();
  // Availability is learnt even for a locked file: `state()` must say `available` there, and «Reset keys» starts from it.
  const ready: Promise<void> = (async () => {
    const available = await checkAvailable();
    if (locked !== undefined || !available) return;
    const stored = await readDevToken();
    cachedToken = stored.kind === 'token' ? stored.token : null;
  })().catch(() => undefined);
  // Every write waits for `ready` (and for anything queued while it ran).
  tail = Promise.all([tail, ready]);
  /** Runs `run` after every earlier write has settled: one write at a time, in call order. */
  const serial = <T>(run: () => T | Promise<T>): Promise<T> => {
    const next = tail.then(run);
    tail = next.catch(() => undefined);
    return next;
  };

  /**
   * `decryptStringAsync` flagged the blob (old key or security level): it is encrypted again and saved, after the
   * writes already queued and only if `entry` still holds that blob (a newer key or token is never overwritten).
   */
  function refreshLater(entry: Entry, blob: string, plain: string): void {
    void serial(async () => {
      if (locked !== undefined || storedBlob(entry) !== blob) return;
      // Inside the queue: no other write can change the file while this encrypt is awaited.
      const fresh = await encrypt(plain);
      if (fresh === undefined) {
        report(`${entry} not re-encrypted`);
        return;
      }
      const custom = entries['openai-compatible'];
      const next: Entries =
        entry === 'openai-compatible' && custom !== undefined
          ? { ...entries, 'openai-compatible': { ...custom, blob: fresh } }
          : { ...entries, [entry]: fresh };
      if (save(next)) report(`${entry} re-encrypted`);
    }).catch(() => undefined);
  }

  const devTokenState = (): DevTokenState => {
    if (locked !== undefined) return 'locked';
    return canEncrypt ? 'available' : 'no-secrets';
  };

  /** A new token, encrypted and saved before it is returned. Only inside `serial`. */
  const createDevToken = async (why: string, replaced: boolean): Promise<DevTokenResult> => {
    const token = randomBytes(DEV_TOKEN_BYTES).toString('base64url');
    const blob = await encrypt(token);
    if (blob === undefined) {
      report('devToken not encrypted');
      return { ok: false, code: 'write-failed' };
    }
    if (!save({ ...entries, devToken: blob })) return { ok: false, code: 'write-failed' };
    cachedToken = token;
    report(`devToken ${why}`);
    return { ok: true, token, replaced };
  };

  return {
    ready,
    state: () => (canEncrypt ? 'available' : 'no-secrets'),
    devTokenState,
    getOrCreateDevToken: () =>
      serial(async () => {
        await checkAvailable();
        const state = devTokenState();
        if (state !== 'available') return { ok: false, code: state };
        const stored = await readDevToken();
        if (stored.kind === 'none') return createDevToken('created', false);
        if (stored.kind === 'unreadable') {
          return createDevToken('could not be read: replaced (copy the configs again)', true);
        }
        cachedToken = stored.token;
        return { ok: true, token: stored.token, replaced: false };
      }),
    rotateDevToken: () =>
      serial(async () => {
        await checkAvailable();
        const state = devTokenState();
        if (state !== 'available') return { ok: false, code: state };
        return createDevToken('rotated', false);
      }),
    // Masking never needs encryption: a failed availability check must not drop the token out of the prompt mask.
    storedDevToken: () => cachedToken,
    hasKey(preset, destination) {
      const slot = keySlotOf(preset);
      return slot !== null && blobFor(slot, destination) !== undefined;
    },
    async getKey(preset, destination) {
      const slot = keySlotOf(preset);
      const blob = slot === null ? undefined : blobFor(slot, destination);
      if (slot === null || blob === undefined) return { kind: 'none' };
      if (!(await checkAvailable())) return { kind: 'no-secrets' };
      const decrypted = await decrypt(blob);
      // A clear / set / reset landed during the decrypt: the old key is never handed to a turn.
      if (blobFor(slot, destination) !== blob) return { kind: 'none' };
      if (decrypted === undefined) {
        if (!reported.has(slot)) report(`${slot} key cannot be decrypted: treated as no-secrets`);
        reported.add(slot);
        return { kind: 'no-secrets' };
      }
      const key = apiKeySchema.safeParse(decrypted.plain);
      if (!key.success) {
        if (!reported.has(slot)) report(`${slot} key is not a valid key: treated as no-secrets`);
        reported.add(slot);
        return { kind: 'no-secrets' };
      }
      if (decrypted.stale) refreshLater(slot, blob, key.data);
      return { kind: 'key', key: key.data };
    },
    async setKey(preset, pasted, destination) {
      const slot = keySlotOf(preset);
      if (slot === null) return { ok: false, code: 'no-slot' };
      const key = apiKeySchema.safeParse(pasted.trim());
      if (!key.success) return { ok: false, code: 'invalid' };
      const origin = slot === 'openai-compatible' ? keyOriginSchema.safeParse(destination) : undefined;
      if (origin?.success === false) return { ok: false, code: 'invalid-destination' };
      return serial(async (): Promise<SetKeyResult> => {
        if (locked !== undefined) return { ok: false, code: locked };
        if (!(await checkAvailable())) return { ok: false, code: 'no-secrets' };
        const blob = await encrypt(key.data);
        if (blob === undefined) {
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
      });
    },
    clearKey(preset) {
      const slot = keySlotOf(preset);
      if (slot === null) return Promise.resolve({ ok: true });
      return serial((): ClearKeyResult => {
        // A locked file may hold this slot in a shape this version cannot read: never reported as cleared.
        if (locked !== undefined) return { ok: false, code: locked };
        if (entries[slot] === undefined) return { ok: true };
        return save({ ...entries, [slot]: undefined }) ? { ok: true } : { ok: false, code: 'write-failed' };
      });
    },
    locked: () => locked !== undefined,
    // Availability is asked again after a reset (a locked file at open may have met a transient failure): the
    // caller's `changed` then pushes the real state, nothing else re-checks while `no-secrets`.
    reset: () =>
      serial(async () => {
        const result = resetNow();
        await checkAvailable();
        return result;
      }),
  };

  /** «Reset keys», inside `serial`. */
  function resetNow(): ResetResult {
    if (locked === undefined) {
      if (KEY_SLOTS.every((slot) => entries[slot] === undefined)) return { ok: true };
      if (!save({ devToken: entries.devToken })) return { ok: false, code: 'write-failed' };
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
    cachedToken = null;
    reported.clear();
    report(`reset: moved to ${SECRETS_BACKUP_FILE}, starting with no keys`);
    return { ok: true };
  }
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
  const v2 = fileSchemaV2.safeParse(json);
  if (v2.success) return { kind: 'ok', entries: v2.data.keys };
  const v1 = fileSchemaV1.safeParse(json);
  if (!v1.success) return lockedBecause('has an unknown shape');
  const { anthropic, 'openai-compatible': custom } = v1.data.keys;
  if (custom !== undefined) report('openai-compatible key has no saved endpoint (version 1): dropped, set it again');
  return { kind: 'ok', entries: anthropic === undefined ? {} : { anthropic } };
}

/** Removes a leftover temp file; a failure (a directory in its place) is already reported through the write error. */
function removeQuietly(target: string): void {
  try {
    rmSync(target, { force: true });
  } catch {
    // Nothing more to do: the save already failed and was logged.
  }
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
