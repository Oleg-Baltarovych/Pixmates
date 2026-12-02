import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AI_WORKER_LIMITS } from '../../../src/shared/limits.ts';
import { SECRETS_FILE, keySlotOf, openSecrets } from '../../../src/main/storage/secrets.ts';
import type { SafeStorageLike } from '../../../src/main/storage/secrets.ts';

/** A fake key: never a real one (rules: fake keys only). */
const KEY = 'sk-test-FAKE0123456789abcdef';
const OTHER_KEY = 'sk-test-FAKE-other-key-9876';

/**
 * A reversible fake of Electron `safeStorage`: XOR with a byte and a marker prefix, so the stored bytes never hold
 * the plain text. `available` and the failure switches stand for DPAPI states.
 */
interface FakeSafeStorage extends SafeStorageLike {
  available: boolean;
  failEncrypt: boolean;
  failDecrypt: boolean;
}

function fakeSafeStorage(): FakeSafeStorage {
  const fake: FakeSafeStorage = {
    available: true,
    failEncrypt: false,
    failDecrypt: false,
    isEncryptionAvailable: () => fake.available,
    encryptString(plain: string): Buffer {
      if (fake.failEncrypt) throw new Error(`encrypt failed for ${plain}`);
      return Buffer.concat([Buffer.from('FAKE1'), Buffer.from(Buffer.from(plain, 'utf8').map((b) => b ^ 0x5a))]);
    },
    decryptString(blob: Buffer): string {
      if (fake.failDecrypt || !blob.subarray(0, 5).equals(Buffer.from('FAKE1'))) {
        throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.');
      }
      return Buffer.from(blob.subarray(5).map((b) => b ^ 0x5a)).toString('utf8');
    },
  };
  return fake;
}

let dir: string;
let safe: FakeSafeStorage;
const file = (): string => join(dir, SECRETS_FILE);
const newLog = () => vi.fn<(message: string) => void>();
const open = () => {
  const log = newLog();
  return { secrets: openSecrets({ dir, log, safeStorage: safe }), log };
};
/** Every log line is tagged and holds no key (any of the fakes, in any case). */
const expectClean = (log: ReturnType<typeof newLog>): void => {
  for (const [message] of log.mock.calls) {
    expect(message).toMatch(/^\[secrets\] /u);
    for (const key of [KEY, OTHER_KEY]) expect(message.toLowerCase()).not.toContain(key.toLowerCase());
  }
};
const fileText = (): string => readFileSync(file(), 'utf8');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pixmates-secrets-'));
  safe = fakeSafeStorage();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('key slots', () => {
  it('Haiku and Opus share the Anthropic key; the custom endpoint has its own; Ollama needs none', () => {
    expect(keySlotOf('haiku')).toBe('anthropic');
    expect(keySlotOf('opus')).toBe('anthropic');
    expect(keySlotOf('openai-compatible')).toBe('openai-compatible');
    expect(keySlotOf('ollama')).toBeNull();
  });
});

describe('round trip', () => {
  it('a pasted key is trimmed, stored encrypted and read back after a reopen', () => {
    const { secrets, log } = open();
    expect(secrets.state()).toBe('available');
    expect(secrets.hasKey('haiku')).toBe(false);
    expect(secrets.getKey('haiku')).toEqual({ kind: 'none' });
    expect(secrets.setKey('haiku', `  ${KEY}\r\n`)).toEqual({ ok: true });
    expect(secrets.hasKey('haiku')).toBe(true);
    expect(secrets.hasKey('opus')).toBe(true);
    expect(fileText()).not.toContain(KEY);
    const again = open();
    expect(again.secrets.getKey('opus')).toEqual({ kind: 'key', key: KEY });
    expect(again.secrets.getKey('openai-compatible')).toEqual({ kind: 'none' });
    expect(log).not.toHaveBeenCalled();
    expect(again.log).not.toHaveBeenCalled();
  });

  it('slots are independent; clearKey removes one slot only and persists', () => {
    const { secrets } = open();
    secrets.setKey('haiku', KEY);
    secrets.setKey('openai-compatible', OTHER_KEY);
    secrets.clearKey('opus');
    expect(secrets.hasKey('haiku')).toBe(false);
    const again = open().secrets;
    expect(again.getKey('haiku')).toEqual({ kind: 'none' });
    expect(again.getKey('openai-compatible')).toEqual({ kind: 'key', key: OTHER_KEY });
  });

  it('a second setKey replaces the stored key', () => {
    const { secrets } = open();
    secrets.setKey('haiku', KEY);
    secrets.setKey('haiku', OTHER_KEY);
    expect(open().secrets.getKey('haiku')).toEqual({ kind: 'key', key: OTHER_KEY });
    expect(fileText()).not.toContain(KEY);
  });

  it('Ollama has no key slot: setKey is refused, getKey is none', () => {
    const { secrets } = open();
    expect(secrets.setKey('ollama', KEY)).toEqual({ ok: false, code: 'no-slot' });
    expect(secrets.getKey('ollama')).toEqual({ kind: 'none' });
    expect(() => readFileSync(file())).toThrow();
  });
});

describe('key validation (apiKeySchema after trim)', () => {
  it.each([
    ['empty', ''],
    ['only spaces', '   '],
    ['a space inside', 'sk-test FAKE'],
    ['a non-ASCII character', 'sk-test-FAKÉ'],
    ['a control character', 'sk-test-\u0000FAKE'],
    ['too long', 'k'.repeat(AI_WORKER_LIMITS.keyMax + 1)],
  ])('%s → invalid, nothing stored', (_, key) => {
    const { secrets, log } = open();
    expect(secrets.setKey('haiku', key)).toEqual({ ok: false, code: 'invalid' });
    expect(secrets.hasKey('haiku')).toBe(false);
    expect(() => readFileSync(file())).toThrow();
    expect(log).not.toHaveBeenCalled();
  });

  it('accepts a key of exactly the maximum length', () => {
    const { secrets } = open();
    const long = 'k'.repeat(AI_WORKER_LIMITS.keyMax);
    expect(secrets.setKey('haiku', long)).toEqual({ ok: true });
    expect(secrets.getKey('haiku')).toEqual({ kind: 'key', key: long });
  });
});

describe('no-secrets', () => {
  it('encryption unavailable → state no-secrets, setKey refused, a saved key reads as no-secrets', () => {
    open().secrets.setKey('haiku', KEY);
    safe.available = false;
    const { secrets, log } = open();
    expect(secrets.state()).toBe('no-secrets');
    expect(secrets.hasKey('haiku')).toBe(true);
    expect(secrets.getKey('haiku')).toEqual({ kind: 'no-secrets' });
    expect(secrets.setKey('haiku', OTHER_KEY)).toEqual({ ok: false, code: 'no-secrets' });
    expect(open().secrets.hasKey('haiku')).toBe(true);
    safe.available = true;
    expect(open().secrets.getKey('haiku')).toEqual({ kind: 'key', key: KEY });
    expectClean(log);
  });

  it('an undecryptable blob (another user or machine) → no-secrets, logged once without the blob', () => {
    open().secrets.setKey('haiku', KEY);
    safe.failDecrypt = true;
    const { secrets, log } = open();
    expect(secrets.state()).toBe('available');
    expect(secrets.getKey('haiku')).toEqual({ kind: 'no-secrets' });
    expect(secrets.getKey('opus')).toEqual({ kind: 'no-secrets' });
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]?.[0]).not.toContain('ciphertext');
    expectClean(log);
    // A new key replaces the unreadable one.
    safe.failDecrypt = false;
    expect(secrets.setKey('haiku', OTHER_KEY)).toEqual({ ok: true });
    expect(secrets.getKey('haiku')).toEqual({ kind: 'key', key: OTHER_KEY });
  });

  it('a blob that decrypts to something apiKeySchema refuses → no-secrets', () => {
    const { secrets, log } = open();
    secrets.setKey('haiku', KEY);
    const stored = JSON.parse(fileText()) as { keys: Record<string, string> };
    stored.keys['anthropic'] = safe.encryptString('not a key\n').toString('base64');
    writeFileSync(file(), JSON.stringify(stored));
    expect(open().secrets.getKey('haiku')).toEqual({ kind: 'no-secrets' });
    expectClean(log);
  });

  it('an encryption failure on save → write-failed, nothing stored, the error text never logged', () => {
    safe.failEncrypt = true;
    const { secrets, log } = open();
    expect(secrets.setKey('haiku', KEY)).toEqual({ ok: false, code: 'write-failed' });
    expect(secrets.hasKey('haiku')).toBe(false);
    expect(log).toHaveBeenCalledOnce();
    expectClean(log);
  });
});

describe('an unusable secrets file', () => {
  it.each([
    ['not JSON', `{"keys": "${KEY}`],
    ['a wrong shape', JSON.stringify({ version: 1, keys: { anthropic: 42 } })],
    ['an unknown version', JSON.stringify({ version: 99, keys: {} })],
    ['an unknown slot', JSON.stringify({ version: 1, keys: { other: 'AAAA' } })],
    ['oversized', JSON.stringify({ version: 1, keys: {}, pad: 'x'.repeat(70_000) })],
  ])('%s → no keys, one clean log line; a new key rewrites it', (_, text) => {
    writeFileSync(file(), text);
    const { secrets, log } = open();
    expect(secrets.hasKey('haiku')).toBe(false);
    expect(secrets.getKey('haiku')).toEqual({ kind: 'none' });
    expect(log).toHaveBeenCalledOnce();
    expectClean(log);
    expect(secrets.setKey('haiku', OTHER_KEY)).toEqual({ ok: true });
    expect(open().secrets.getKey('haiku')).toEqual({ kind: 'key', key: OTHER_KEY });
  });

  it('a directory in place of the file → no keys, a save fails as write-failed, never a throw', () => {
    mkdirSync(file());
    const { secrets, log } = open();
    expect(secrets.getKey('haiku')).toEqual({ kind: 'none' });
    expect(secrets.setKey('haiku', KEY)).toEqual({ ok: false, code: 'write-failed' });
    expectClean(log);
  });
});
