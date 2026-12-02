// API keys (plan M2-11, SPEC §10, rules/security.md): only through Electron `safeStorage` (DPAPI on Windows), in
// `userData/secrets.json` as base64 blobs, never in `settings.json`, logs, errors or IPC responses. `safeStorage` is
// injected so tests use a fake. A key is decrypted per turn (`getKey`) and goes to the worker only inside that turn's
// message (ADR 017). Slots: Haiku and Opus share the Anthropic key, the OpenAI-compatible endpoint has its own, Ollama
// has none. A key is trimmed, then validated with `apiKeySchema` (the port's own key schema) before it is stored, and
// again after it is decrypted. `no-secrets` (the plan's `planTurn` provider state): encryption is unavailable, or a
// stored blob does not decrypt (another Windows user or machine) or decrypts to something that is not a key. Logs name
// the slot and a code, never a key, a blob or an error message (it may quote input).
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { PresetId } from '../../content/providers.ts';
import { apiKeySchema } from '../../shared/ai-worker.ts';

export const SECRETS_FILE = 'secrets.json';
const SECRETS_VERSION = 1;
/** A few base64 blobs; anything larger is not this file and is not read. */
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
  /** No key saved for that slot (or the preset takes none). */
  | { readonly kind: 'none' }
  /** A key is saved but cannot be read now. */
  | { readonly kind: 'no-secrets' };

export type SetKeyResult =
  { readonly ok: true } | { readonly ok: false; readonly code: 'invalid' | 'no-slot' | 'no-secrets' | 'write-failed' };

export interface SecretsStore {
  state(): SecretsState;
  /** A key is saved for the preset's slot (readable or not). Never the key itself: this is what IPC may show. */
  hasKey(preset: PresetId): boolean;
  /** Decrypts the slot's key for one turn; the caller must not keep it. */
  getKey(preset: PresetId): KeyRead;
  /** Trims and validates the pasted key, then stores it encrypted, replacing the slot's key. */
  setKey(preset: PresetId, pasted: string): SetKeyResult;
  /** Removes the slot's key (a no-op when none). A disk error is logged. */
  clearKey(preset: PresetId): void;
}

export interface SecretsOptions {
  /** Directory of `secrets.json`: `app.getPath('userData')`, a temp dir in tests. */
  readonly dir: string;
  readonly log: (message: string) => void;
  /** Electron's `safeStorage` (usable after `app` ready), a fake in tests. */
  readonly safeStorage: SafeStorageLike;
}

const blobSchema = z.base64().min(1).max(BLOB_MAX_CHARS);
const fileSchema = z
  .object({
    version: z.literal(SECRETS_VERSION),
    keys: z.partialRecord(z.enum(KEY_SLOTS), blobSchema),
  })
  .strict();

type Blobs = Partial<Record<KeySlot, string>>;

export function openSecrets({ dir, log, safeStorage }: SecretsOptions): SecretsStore {
  const path = join(dir, SECRETS_FILE);
  const report = (why: string): void => {
    log(`[secrets] ${SECRETS_FILE} ${why}`);
  };
  let blobs: Blobs = read(path, report);
  /** Slots whose blob did not decrypt, reported once each per session. */
  const reported = new Set<KeySlot>();

  const available = (): boolean => {
    try {
      return safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  };

  /** Writes `next` (tmp file + rename); false when it did not reach the disk. */
  const save = (next: Blobs): boolean => {
    const tmp = `${path}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify({ version: SECRETS_VERSION, keys: next }), { mode: 0o600 });
      renameSync(tmp, path);
      blobs = next;
      return true;
    } catch (error) {
      report(`not saved (${errorCode(error)})`);
      rmSync(tmp, { force: true });
      return false;
    }
  };

  return {
    state: () => (available() ? 'available' : 'no-secrets'),
    hasKey(preset) {
      const slot = keySlotOf(preset);
      return slot !== null && blobs[slot] !== undefined;
    },
    getKey(preset) {
      const slot = keySlotOf(preset);
      const blob = slot === null ? undefined : blobs[slot];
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
    setKey(preset, pasted) {
      const slot = keySlotOf(preset);
      if (slot === null) return { ok: false, code: 'no-slot' };
      const key = apiKeySchema.min(1).safeParse(pasted.trim());
      if (!key.success) return { ok: false, code: 'invalid' };
      if (!available()) return { ok: false, code: 'no-secrets' };
      let blob: string;
      try {
        blob = safeStorage.encryptString(key.data).toString('base64');
      } catch {
        // The error text may quote the input: only the fact is logged.
        report(`${slot} key not encrypted`);
        return { ok: false, code: 'write-failed' };
      }
      if (!save({ ...blobs, [slot]: blob })) return { ok: false, code: 'write-failed' };
      reported.delete(slot);
      return { ok: true };
    },
    clearKey(preset) {
      const slot = keySlotOf(preset);
      if (slot === null || blobs[slot] === undefined) return;
      save(Object.fromEntries(Object.entries(blobs).filter(([name]) => name !== slot)));
    },
  };
}

/** The stored blobs; empty (logged) when the file is missing, unreadable or not of this shape. */
function read(path: string, report: (why: string) => void): Blobs {
  let text: string;
  try {
    if (statSync(path).size > SECRETS_MAX_BYTES) {
      report(`is larger than ${String(SECRETS_MAX_BYTES)} bytes: no keys`);
      return {};
    }
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') report(`unreadable (${errorCode(error)}): no keys`);
    return {};
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // The parse error quotes the file: only the fact is kept.
    report('is not valid JSON: no keys');
    return {};
  }
  const parsed = fileSchema.safeParse(json);
  if (!parsed.success) {
    report('has an unknown shape: no keys');
    return {};
  }
  return parsed.data.keys;
}

function errorCode(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  const code = 'code' in error ? error.code : undefined;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/u.test(code) ? code : error.name;
}
