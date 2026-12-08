import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AI_WORKER_LIMITS } from '../../../src/shared/limits.ts';
import {
  DEV_TOKEN_BYTES,
  DEV_TOKEN_PATTERN,
  SECRETS_FILE,
  keySlotOf,
  openSecrets,
} from '../../../src/main/storage/secrets.ts';
import type { SafeStorageLike } from '../../../src/main/storage/secrets.ts';

/** A fake key: never a real one (rules: fake keys only). */
const KEY = 'sk-test-FAKE0123456789abcdef';
const OTHER_KEY = 'sk-test-FAKE-other-key-9876';
/** The custom endpoint's destination (`destinationOf` of its base URL). */
const ORIGIN = 'https://llm.example.test';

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
const blobOf = (plain: string): string => safe.encryptString(plain).toString('base64');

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
    expect(again.secrets.getKey('openai-compatible', ORIGIN)).toEqual({ kind: 'none' });
    expect(log).not.toHaveBeenCalled();
    expect(again.log).not.toHaveBeenCalled();
  });

  it('slots are independent; clearKey removes one slot only and persists', () => {
    const { secrets } = open();
    secrets.setKey('haiku', KEY);
    secrets.setKey('openai-compatible', OTHER_KEY, ORIGIN);
    expect(secrets.clearKey('opus')).toEqual({ ok: true });
    expect(secrets.hasKey('haiku')).toBe(false);
    const again = open().secrets;
    expect(again.getKey('haiku')).toEqual({ kind: 'none' });
    expect(again.getKey('openai-compatible', ORIGIN)).toEqual({ kind: 'key', key: OTHER_KEY });
  });

  it('clearKey of an empty slot or a preset without one is ok and writes nothing', () => {
    const { secrets } = open();
    expect(secrets.clearKey('haiku')).toEqual({ ok: true });
    expect(secrets.clearKey('ollama')).toEqual({ ok: true });
    expect(() => readFileSync(file())).toThrow();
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

  it('leaves no temp file behind', () => {
    open().secrets.setKey('haiku', KEY);
    expect(() => readFileSync(`${file()}.tmp`)).toThrow();
  });

  it('a stale temp file is replaced, not written through: a planted link never reaches its target (M4-08 review)', () => {
    // A hard link stands for a planted link (a symlink needs a privilege on Windows): writing through the old name
    // would overwrite the target's bytes.
    const victim = join(dir, 'victim.txt');
    writeFileSync(victim, 'untouched');
    linkSync(victim, `${file()}.tmp`);
    const { secrets, log } = open();
    expect(secrets.setKey('haiku', KEY)).toEqual({ ok: true });
    expect(readFileSync(victim, 'utf8')).toBe('untouched');
    expect(open().secrets.getKey('haiku')).toEqual({ kind: 'key', key: KEY });
    expect(readdirSync(dir).sort()).toEqual([SECRETS_FILE, 'victim.txt']);
    expectClean(log);
  });

  it('a save goes through the injected rename: its failure is write-failed and nothing is stored', () => {
    const log = newLog();
    const secrets = openSecrets({
      dir,
      log,
      safeStorage: safe,
      renameSync: () => {
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      },
    });
    expect(secrets.setKey('haiku', KEY)).toEqual({ ok: false, code: 'write-failed' });
    expect(secrets.hasKey('haiku')).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
    expectClean(log);
  });
});

describe('the custom endpoint key is bound to its origin (M2-10/11 review)', () => {
  it('another origin (host, port, scheme or trailing dot) never gets the key, nor sees it as saved', () => {
    const { secrets } = open();
    expect(secrets.setKey('openai-compatible', KEY, ORIGIN)).toEqual({ ok: true });
    expect(secrets.hasKey('openai-compatible', ORIGIN)).toBe(true);
    const again = open().secrets;
    for (const other of [
      'https://evil.example',
      'https://llm.example.test:8443',
      'https://llm.example.test.',
      'http://127.0.0.1:1234',
    ]) {
      expect(again.getKey('openai-compatible', other)).toEqual({ kind: 'none' });
      expect(again.hasKey('openai-compatible', other)).toBe(false);
    }
    expect(again.getKey('openai-compatible')).toEqual({ kind: 'none' });
    expect(again.getKey('openai-compatible', ORIGIN)).toEqual({ kind: 'key', key: KEY });
  });

  it('the Anthropic slot ignores a destination (the SDK has its own endpoint)', () => {
    const { secrets } = open();
    secrets.setKey('haiku', KEY, 'https://evil.example');
    expect(secrets.getKey('opus', 'https://other.example')).toEqual({ kind: 'key', key: KEY });
  });

  it.each([
    ['no destination', undefined],
    ['a plain http destination (a loopback server needs no key)', 'http://127.0.0.1:1234'],
    ['plain http to localhost', 'http://localhost:8080'],
    ['a URL with a path, not an origin', 'https://llm.example.test/v1'],
    ['an uppercase host, not a parsed origin', 'https://LLM.example.test'],
    ['not a URL', 'llm.example.test'],
  ])('setKey with %s → invalid-destination, nothing stored', (_name, destination) => {
    const { secrets } = open();
    expect(secrets.setKey('openai-compatible', KEY, destination)).toEqual({
      ok: false,
      code: 'invalid-destination',
    });
    expect(() => readFileSync(file())).toThrow();
  });

  it('a v1 file: the Anthropic key is kept, a custom key without its origin is dropped (fail closed, logged)', () => {
    writeFileSync(
      file(),
      JSON.stringify({ version: 1, keys: { anthropic: blobOf(KEY), 'openai-compatible': blobOf(OTHER_KEY) } }),
    );
    const { secrets, log } = open();
    expect(secrets.getKey('haiku')).toEqual({ kind: 'key', key: KEY });
    expect(secrets.hasKey('openai-compatible', ORIGIN)).toBe(false);
    expect(secrets.getKey('openai-compatible', ORIGIN)).toEqual({ kind: 'none' });
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]?.[0]).toContain('openai-compatible');
    expectClean(log);
    // Writable: the next save rewrites it in the current shape, the Anthropic key kept.
    expect(secrets.setKey('openai-compatible', OTHER_KEY, ORIGIN)).toEqual({ ok: true });
    const again = open();
    expect(again.secrets.getKey('haiku')).toEqual({ kind: 'key', key: KEY });
    expect(again.secrets.getKey('openai-compatible', ORIGIN)).toEqual({ kind: 'key', key: OTHER_KEY });
    expect(again.log).not.toHaveBeenCalled();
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
    stored.keys['anthropic'] = blobOf('not a key\n');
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

describe('a secrets file this version cannot read is never overwritten (M2-10/11 review)', () => {
  it.each([
    ['not JSON', `{"keys": "${KEY}`],
    ['a wrong shape', JSON.stringify({ version: 2, keys: { anthropic: 42 } })],
    [
      'an old-shape custom entry in the current version',
      JSON.stringify({ version: 2, keys: { 'openai-compatible': 'AAAA' } }),
    ],
    ['an unknown slot', JSON.stringify({ version: 2, keys: { other: 'AAAA' } })],
    ['oversized', JSON.stringify({ version: 2, keys: {}, pad: 'x'.repeat(70_000) })],
  ])('%s → no keys, one clean log line, read-only: setKey and clearKey fail, the file is kept', (_, text) => {
    writeFileSync(file(), text);
    const { secrets, log } = open();
    expect(secrets.hasKey('haiku')).toBe(false);
    expect(secrets.getKey('haiku')).toEqual({ kind: 'none' });
    expect(log).toHaveBeenCalledOnce();
    expectClean(log);
    expect(secrets.setKey('haiku', OTHER_KEY)).toEqual({ ok: false, code: 'write-failed' });
    expect(secrets.clearKey('haiku')).toEqual({ ok: false, code: 'write-failed' });
    expect(fileText()).toBe(text);
  });

  it('a newer version → newer-file; its other slot is preserved byte for byte', () => {
    const text = JSON.stringify({ version: 99, keys: { anthropic: blobOf(KEY), future: { any: 'shape' } } });
    writeFileSync(file(), text);
    const { secrets, log } = open();
    expect(secrets.setKey('openai-compatible', OTHER_KEY, ORIGIN)).toEqual({ ok: false, code: 'newer-file' });
    expect(secrets.clearKey('haiku')).toEqual({ ok: false, code: 'newer-file' });
    expect(fileText()).toBe(text);
    expect(log).toHaveBeenCalledOnce();
    expectClean(log);
  });

  it('a directory in place of the file → no keys, read-only, never a throw', () => {
    mkdirSync(file());
    const { secrets, log } = open();
    expect(secrets.getKey('haiku')).toEqual({ kind: 'none' });
    expect(secrets.setKey('haiku', KEY)).toEqual({ ok: false, code: 'write-failed' });
    expect(secrets.clearKey('haiku')).toEqual({ ok: false, code: 'write-failed' });
    expectClean(log);
  });
});

describe('reset (M2-23: the «Reset keys» recovery for a locked file)', () => {
  const backupFile = (): string => `${file()}.bak`;

  it.each([
    ['not JSON', `{"keys": "${KEY}`],
    ['a newer version', JSON.stringify({ version: 99, keys: { anthropic: 'RkFLRTE=' } })],
  ])('%s: locked until reset; reset moves it to .bak byte for byte, then keys save again', (_, text) => {
    writeFileSync(file(), text);
    const { secrets, log } = open();
    expect(secrets.locked()).toBe(true);
    expect(secrets.reset()).toEqual({ ok: true });
    expect(secrets.locked()).toBe(false);
    expect(readFileSync(backupFile(), 'utf8')).toBe(text);
    expect(secrets.hasKey('haiku')).toBe(false);
    expect(secrets.setKey('haiku', OTHER_KEY)).toEqual({ ok: true });
    expect(open().secrets.getKey('haiku')).toEqual({ kind: 'key', key: OTHER_KEY });
    expectClean(log);
  });

  it('an older .bak is replaced by the newly locked file', () => {
    writeFileSync(backupFile(), 'old backup');
    writeFileSync(file(), 'not json');
    const { secrets } = open();
    expect(secrets.reset()).toEqual({ ok: true });
    expect(readFileSync(backupFile(), 'utf8')).toBe('not json');
  });

  it('a readable file: reset removes every key (no backup of readable keys) and persists', () => {
    const { secrets } = open();
    expect(secrets.locked()).toBe(false);
    secrets.setKey('haiku', KEY);
    secrets.setKey('openai-compatible', OTHER_KEY, ORIGIN);
    expect(secrets.reset()).toEqual({ ok: true });
    expect(secrets.hasKey('haiku')).toBe(false);
    expect(secrets.hasKey('openai-compatible', ORIGIN)).toBe(false);
    const again = open().secrets;
    expect(again.hasKey('haiku')).toBe(false);
    expect(fileText()).not.toContain(blobOf(KEY));
  });

  it('the main move fails: the older .bak is restored, the locked file stays, still locked; a later reset works', () => {
    writeFileSync(backupFile(), 'old backup');
    writeFileSync(file(), 'not json');
    const log = newLog();
    let failMain = true;
    const moves: [string, string][] = [];
    const secrets = openSecrets({
      dir,
      log,
      safeStorage: safe,
      renameSync: (from, to) => {
        moves.push([from, to]);
        if (failMain && from === file()) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        renameSync(from, to);
      },
    });
    expect(secrets.reset()).toEqual({ ok: false, code: 'write-failed' });
    expect(secrets.locked()).toBe(true);
    expect(readFileSync(backupFile(), 'utf8')).toBe('old backup');
    expect(fileText()).toBe('not json');
    // The old backup was moved aside first, never deleted before the main move.
    expect(moves[0]?.[0]).toBe(backupFile());
    expect(readdirSync(dir).sort()).toEqual([SECRETS_FILE, `${SECRETS_FILE}.bak`]);
    expect(secrets.setKey('haiku', KEY).ok).toBe(false);
    failMain = false;
    expect(secrets.reset()).toEqual({ ok: true });
    expect(secrets.locked()).toBe(false);
    expect(readFileSync(backupFile(), 'utf8')).toBe('not json');
    expect(readdirSync(dir)).toEqual([`${SECRETS_FILE}.bak`]);
    expect(secrets.setKey('haiku', KEY)).toEqual({ ok: true });
    expectClean(log);
  });

  it('no older .bak: the locked file moves; nothing else is left behind', () => {
    writeFileSync(file(), 'not json');
    const { secrets } = open();
    expect(secrets.reset()).toEqual({ ok: true });
    expect(readdirSync(dir)).toEqual([`${SECRETS_FILE}.bak`]);
  });

  it('a file that cannot be moved (a directory in its place, a directory as .bak) → write-failed, still locked', () => {
    mkdirSync(file());
    mkdirSync(join(backupFile(), 'inner'), { recursive: true });
    const { secrets, log } = open();
    expect(secrets.reset()).toEqual({ ok: false, code: 'write-failed' });
    expect(secrets.locked()).toBe(true);
    expectClean(log);
  });
});

describe('the dev token (plan M4-08, ADR 018 §5)', () => {
  /** The token a result carries; fails the test when there is none. */
  const tokenOf = (result: ReturnType<ReturnType<typeof openSecrets>['getOrCreateDevToken']>): string => {
    if (!result.ok) throw new Error(`no token: ${result.code}`);
    return result.token;
  };
  /** Every log line is tagged and holds none of the tokens (in any case). */
  const expectNoToken = (log: ReturnType<typeof newLog>, tokens: readonly string[]): void => {
    for (const [message] of log.mock.calls) {
      expect(message).toMatch(/^\[secrets\] /u);
      for (const token of tokens) expect(message.toLowerCase()).not.toContain(token.toLowerCase());
    }
  };

  it('is created on first use: 32 random bytes as base64url, stored encrypted, the same after a reopen', () => {
    const { secrets, log } = open();
    expect(secrets.devTokenState()).toBe('available');
    const token = tokenOf(secrets.getOrCreateDevToken());
    expect(token).toMatch(DEV_TOKEN_PATTERN);
    expect(Buffer.from(token, 'base64url')).toHaveLength(DEV_TOKEN_BYTES);
    expect(Buffer.from(token, 'base64url').toString('base64url')).toBe(token);
    expect(fileText()).not.toContain(token);
    expect(JSON.parse(fileText())).toMatchObject({ version: 3, keys: { devToken: blobOf(token) } });
    expect(secrets.getOrCreateDevToken()).toEqual({ ok: true, token, replaced: false });
    const again = open();
    expect(again.secrets.getOrCreateDevToken()).toEqual({ ok: true, token, replaced: false });
    expect(log).toHaveBeenCalledOnce();
    expect(again.log).not.toHaveBeenCalled();
    expectNoToken(log, [token]);
  });

  it('storedDevToken reads the token without making one (M4-18 clipboard mask), null when none or unusable', () => {
    const { secrets, log } = open();
    expect(secrets.storedDevToken()).toBeNull();
    expect(() => readFileSync(file())).toThrow();
    const token = tokenOf(secrets.getOrCreateDevToken());
    expect(secrets.storedDevToken()).toBe(token);
    expect(open().secrets.storedDevToken()).toBe(token);
    safe.available = false;
    expect(open().secrets.storedDevToken()).toBeNull();
    expectNoToken(log, [token]);
  });

  it('two installs get different tokens', () => {
    const first = tokenOf(open().secrets.getOrCreateDevToken());
    rmSync(file());
    expect(tokenOf(open().secrets.getOrCreateDevToken())).not.toBe(first);
  });

  it('rotate replaces the token, persists the new one and keeps the API keys', () => {
    const { secrets, log } = open();
    secrets.setKey('haiku', KEY);
    const old = tokenOf(secrets.getOrCreateDevToken());
    const rotation = secrets.rotateDevToken();
    const rotated = tokenOf(rotation);
    // The user asked for it: the settings page already says to copy the configs again.
    expect(rotation).toEqual({ ok: true, token: rotated, replaced: false });
    expect(rotated).toMatch(DEV_TOKEN_PATTERN);
    expect(rotated).not.toBe(old);
    expect(tokenOf(secrets.getOrCreateDevToken())).toBe(rotated);
    const again = open().secrets;
    expect(tokenOf(again.getOrCreateDevToken())).toBe(rotated);
    expect(again.getKey('haiku')).toEqual({ kind: 'key', key: KEY });
    expect(fileText()).not.toContain(old);
    expect(fileText()).not.toContain(rotated);
    expectNoToken(log, [old, rotated]);
  });

  it('rotate before any token exists creates one', () => {
    const { secrets } = open();
    const token = tokenOf(secrets.rotateDevToken());
    expect(tokenOf(open().secrets.getOrCreateDevToken())).toBe(token);
  });

  it('without safeStorage: unavailable (no-secrets), nothing written; a stored token is not read either', () => {
    safe.available = false;
    const { secrets, log } = open();
    expect(secrets.devTokenState()).toBe('no-secrets');
    expect(secrets.getOrCreateDevToken()).toEqual({ ok: false, code: 'no-secrets' });
    expect(secrets.rotateDevToken()).toEqual({ ok: false, code: 'no-secrets' });
    expect(() => readFileSync(file())).toThrow();
    expect(log).not.toHaveBeenCalled();
    safe.available = true;
    const token = tokenOf(secrets.getOrCreateDevToken());
    safe.available = false;
    expect(open().secrets.getOrCreateDevToken()).toEqual({ ok: false, code: 'no-secrets' });
    safe.available = true;
    expect(tokenOf(open().secrets.getOrCreateDevToken())).toBe(token);
  });

  it('an isEncryptionAvailable that throws counts as no safeStorage', () => {
    safe.isEncryptionAvailable = () => {
      throw new Error('not ready');
    };
    expect(open().secrets.devTokenState()).toBe('no-secrets');
  });

  it('a token that no longer decrypts (another user or machine) is replaced and logged without either token', () => {
    const old = tokenOf(open().secrets.getOrCreateDevToken());
    safe.failDecrypt = true;
    const { secrets, log } = open();
    const result = secrets.getOrCreateDevToken();
    const fresh = tokenOf(result);
    // `replaced`: the configs Claude Code holds carry the old token; M4-16/19 say «copy the configs again».
    expect(result).toEqual({ ok: true, token: fresh, replaced: true });
    expect(fresh).not.toBe(old);
    safe.failDecrypt = false;
    expect(secrets.getOrCreateDevToken()).toEqual({ ok: true, token: fresh, replaced: false });
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]?.[0]).toContain('replaced');
    expectNoToken(log, [old, fresh]);
  });

  it('a stored blob that decrypts to something that is not a token is replaced', () => {
    writeFileSync(file(), JSON.stringify({ version: 3, keys: { devToken: blobOf('short') } }));
    const result = open().secrets.getOrCreateDevToken();
    const token = tokenOf(result);
    expect(result).toEqual({ ok: true, token, replaced: true });
    expect(token).toMatch(DEV_TOKEN_PATTERN);
    expect(open().secrets.getOrCreateDevToken()).toEqual({ ok: true, token, replaced: false });
  });

  it('an encrypt failure: write-failed, nothing written, the error text (which quotes the token) not logged', () => {
    safe.failEncrypt = true;
    const { secrets, log } = open();
    expect(secrets.getOrCreateDevToken()).toEqual({ ok: false, code: 'write-failed' });
    expect(() => readFileSync(file())).toThrow();
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]?.[0]).not.toMatch(/encrypt failed for/u);
    expectClean(log);
  });

  it('a disk failure: write-failed (never a throw), the token is not handed out unsaved', () => {
    mkdirSync(`${file()}.tmp`);
    const { secrets, log } = open();
    expect(secrets.getOrCreateDevToken()).toEqual({ ok: false, code: 'write-failed' });
    expect(secrets.rotateDevToken()).toEqual({ ok: false, code: 'write-failed' });
    expect(() => readFileSync(file())).toThrow();
    expectClean(log);
  });

  it('a locked file: locked, never overwritten; after «Reset keys» a token is created', () => {
    const text = JSON.stringify({ version: 99, keys: { devToken: 'RkFLRTE=' } });
    writeFileSync(file(), text);
    const { secrets } = open();
    expect(secrets.devTokenState()).toBe('locked');
    expect(secrets.getOrCreateDevToken()).toEqual({ ok: false, code: 'locked' });
    expect(secrets.rotateDevToken()).toEqual({ ok: false, code: 'locked' });
    expect(fileText()).toBe(text);
    expect(secrets.reset()).toEqual({ ok: true });
    expect(tokenOf(secrets.getOrCreateDevToken())).toMatch(DEV_TOKEN_PATTERN);
  });

  it('«Reset keys» of a readable file removes the API keys and keeps the token', () => {
    const { secrets } = open();
    secrets.setKey('haiku', KEY);
    const token = tokenOf(secrets.getOrCreateDevToken());
    expect(secrets.reset()).toEqual({ ok: true });
    const again = open().secrets;
    expect(again.hasKey('haiku')).toBe(false);
    expect(tokenOf(again.getOrCreateDevToken())).toBe(token);
  });

  it('clearKey leaves the token alone', () => {
    const { secrets } = open();
    secrets.setKey('haiku', KEY);
    const token = tokenOf(secrets.getOrCreateDevToken());
    expect(secrets.clearKey('haiku')).toEqual({ ok: true });
    expect(tokenOf(open().secrets.getOrCreateDevToken())).toBe(token);
  });

  it('a v2 file is read (keys kept, no token) and the first save writes v3', () => {
    writeFileSync(
      file(),
      JSON.stringify({
        version: 2,
        keys: { anthropic: blobOf(KEY), 'openai-compatible': { blob: blobOf(OTHER_KEY), origin: ORIGIN } },
      }),
    );
    const { secrets, log } = open();
    expect(secrets.locked()).toBe(false);
    expect(secrets.getKey('haiku')).toEqual({ kind: 'key', key: KEY });
    const token = tokenOf(secrets.getOrCreateDevToken());
    expect(JSON.parse(fileText())).toMatchObject({ version: 3, keys: { devToken: blobOf(token) } });
    const again = open().secrets;
    expect(again.getKey('openai-compatible', ORIGIN)).toEqual({ kind: 'key', key: OTHER_KEY });
    expectNoToken(log, [token]);
  });

  it('a v2 file holding a devToken is not a v2 file: locked', () => {
    writeFileSync(file(), JSON.stringify({ version: 2, keys: { devToken: blobOf('A'.repeat(43)) } }));
    expect(open().secrets.devTokenState()).toBe('locked');
  });
});
