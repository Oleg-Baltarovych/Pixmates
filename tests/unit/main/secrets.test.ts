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
import type { DevTokenResult, SafeStorageLike } from '../../../src/main/storage/secrets.ts';

/** A fake key: never a real one (rules: fake keys only). */
const KEY = 'sk-test-FAKE0123456789abcdef';
const OTHER_KEY = 'sk-test-FAKE-other-key-9876';
/** The custom endpoint's destination (`destinationOf` of its base URL). */
const ORIGIN = 'https://llm.example.test';

/** The fake's current marker (`encryptStringAsync`) and the one the old sync `encryptString` era wrote. */
const CURRENT = 'FAKE2';
const LEGACY = 'FAKE1';
/** Reversible fake ciphertext: a marker, then the bytes XORed, so the stored bytes never hold the plain text. */
const fakeCipher = (marker: string, plain: string): Buffer =>
  Buffer.concat([Buffer.from(marker), Buffer.from(Buffer.from(plain, 'utf8').map((b) => b ^ 0x5a))]);

/**
 * A fake of Electron's async `safeStorage` (the only API the store uses). Like Electron 45 (typings:
 * `decryptStringAsync` reads data written by `encryptString`), it decrypts both markers and flags a legacy blob
 * `shouldReEncrypt`. `available` and the failure switches stand for DPAPI states; `hold` parks every encrypt until
 * `release()` (to overlap calls).
 */
interface FakeSafeStorage extends SafeStorageLike {
  available: boolean;
  failEncrypt: boolean;
  failDecrypt: boolean;
  hold: boolean;
  /** Parks every decrypt until `release()` (to overlap a read with a write). */
  holdDecrypt: boolean;
  release(): void;
}

function fakeSafeStorage(): FakeSafeStorage {
  let parked: (() => void)[] = [];
  const fake: FakeSafeStorage = {
    available: true,
    failEncrypt: false,
    failDecrypt: false,
    hold: false,
    holdDecrypt: false,
    release() {
      const run = parked;
      parked = [];
      for (const go of run) go();
    },
    isAsyncEncryptionAvailable: () => Promise.resolve(fake.available),
    async encryptStringAsync(plain: string): Promise<Buffer> {
      if (fake.hold) await new Promise<void>((resolve) => parked.push(resolve));
      if (fake.failEncrypt) throw new Error(`encrypt failed for ${plain}`);
      return fakeCipher(CURRENT, plain);
    },
    async decryptStringAsync(blob: Buffer) {
      if (fake.holdDecrypt) await new Promise<void>((resolve) => parked.push(resolve));
      const marker = blob.subarray(0, 5).toString('latin1');
      if (fake.failDecrypt || (marker !== CURRENT && marker !== LEGACY)) {
        throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptStringAsync.');
      }
      const result = Buffer.from(blob.subarray(5).map((b) => b ^ 0x5a)).toString('utf8');
      return { shouldReEncrypt: marker === LEGACY, result };
    },
  };
  return fake;
}

/** Lets queued writes (a background re-encryption) run. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

let dir: string;
let safe: FakeSafeStorage;
const file = (): string => join(dir, SECRETS_FILE);
const newLog = () => vi.fn<(message: string) => void>();
/** A store over `dir` once its availability is known (`ready`). */
const open = async () => {
  const log = newLog();
  const secrets = openSecrets({ dir, log, safeStorage: safe });
  await secrets.ready;
  return { secrets, log };
};
/** Every log line is tagged and holds no key (any of the fakes, in any case). */
const expectClean = (log: ReturnType<typeof newLog>): void => {
  for (const [message] of log.mock.calls) {
    expect(message).toMatch(/^\[secrets\] /u);
    for (const key of [KEY, OTHER_KEY]) expect(message.toLowerCase()).not.toContain(key.toLowerCase());
  }
};
const fileText = (): string => readFileSync(file(), 'utf8');
const blobOf = (plain: string): string => fakeCipher(CURRENT, plain).toString('base64');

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
  it('a pasted key is trimmed, stored encrypted and read back after a reopen', async () => {
    const { secrets, log } = await open();
    expect(secrets.state()).toBe('available');
    expect(secrets.hasKey('haiku')).toBe(false);
    expect(await secrets.getKey('haiku')).toEqual({ kind: 'none' });
    expect(await secrets.setKey('haiku', `  ${KEY}\r\n`)).toEqual({ ok: true });
    expect(secrets.hasKey('haiku')).toBe(true);
    expect(secrets.hasKey('opus')).toBe(true);
    expect(fileText()).not.toContain(KEY);
    const again = await open();
    expect(await again.secrets.getKey('opus')).toEqual({ kind: 'key', key: KEY });
    expect(await again.secrets.getKey('openai-compatible', ORIGIN)).toEqual({ kind: 'none' });
    expect(log).not.toHaveBeenCalled();
    expect(again.log).not.toHaveBeenCalled();
  });

  it('slots are independent; clearKey removes one slot only and persists', async () => {
    const { secrets } = await open();
    await secrets.setKey('haiku', KEY);
    await secrets.setKey('openai-compatible', OTHER_KEY, ORIGIN);
    expect(await secrets.clearKey('opus')).toEqual({ ok: true });
    expect(secrets.hasKey('haiku')).toBe(false);
    const again = (await open()).secrets;
    expect(await again.getKey('haiku')).toEqual({ kind: 'none' });
    expect(await again.getKey('openai-compatible', ORIGIN)).toEqual({ kind: 'key', key: OTHER_KEY });
  });

  it('clearKey of an empty slot or a preset without one is ok and writes nothing', async () => {
    const { secrets } = await open();
    expect(await secrets.clearKey('haiku')).toEqual({ ok: true });
    expect(await secrets.clearKey('ollama')).toEqual({ ok: true });
    expect(() => readFileSync(file())).toThrow();
  });

  it('a second setKey replaces the stored key', async () => {
    const { secrets } = await open();
    await secrets.setKey('haiku', KEY);
    await secrets.setKey('haiku', OTHER_KEY);
    expect(await (await open()).secrets.getKey('haiku')).toEqual({ kind: 'key', key: OTHER_KEY });
    expect(fileText()).not.toContain(KEY);
  });

  it('Ollama has no key slot: setKey is refused, getKey is none', async () => {
    const { secrets } = await open();
    expect(await secrets.setKey('ollama', KEY)).toEqual({ ok: false, code: 'no-slot' });
    expect(await secrets.getKey('ollama')).toEqual({ kind: 'none' });
    expect(() => readFileSync(file())).toThrow();
  });

  it('leaves no temp file behind', async () => {
    await (await open()).secrets.setKey('haiku', KEY);
    expect(() => readFileSync(`${file()}.tmp`)).toThrow();
  });

  it('a stale temp file is replaced, not written through: a planted link never reaches its target (M4-08 review)', async () => {
    // A hard link stands for a planted link (a symlink needs a privilege on Windows): writing through the old name
    // would overwrite the target's bytes.
    const victim = join(dir, 'victim.txt');
    writeFileSync(victim, 'untouched');
    linkSync(victim, `${file()}.tmp`);
    const { secrets, log } = await open();
    expect(await secrets.setKey('haiku', KEY)).toEqual({ ok: true });
    expect(readFileSync(victim, 'utf8')).toBe('untouched');
    expect(await (await open()).secrets.getKey('haiku')).toEqual({ kind: 'key', key: KEY });
    expect(readdirSync(dir).sort()).toEqual([SECRETS_FILE, 'victim.txt']);
    expectClean(log);
  });

  it('a save goes through the injected rename: its failure is write-failed and nothing is stored', async () => {
    const log = newLog();
    const secrets = openSecrets({
      dir,
      log,
      safeStorage: safe,
      renameSync: () => {
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      },
    });
    expect(await secrets.setKey('haiku', KEY)).toEqual({ ok: false, code: 'write-failed' });
    expect(secrets.hasKey('haiku')).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
    expectClean(log);
  });
});

describe('the custom endpoint key is bound to its origin (M2-10/11 review)', () => {
  it('another origin (host, port, scheme or trailing dot) never gets the key, nor sees it as saved', async () => {
    const { secrets } = await open();
    expect(await secrets.setKey('openai-compatible', KEY, ORIGIN)).toEqual({ ok: true });
    expect(secrets.hasKey('openai-compatible', ORIGIN)).toBe(true);
    const again = (await open()).secrets;
    for (const other of [
      'https://evil.example',
      'https://llm.example.test:8443',
      'https://llm.example.test.',
      'http://127.0.0.1:1234',
    ]) {
      expect(await again.getKey('openai-compatible', other)).toEqual({ kind: 'none' });
      expect(again.hasKey('openai-compatible', other)).toBe(false);
    }
    expect(await again.getKey('openai-compatible')).toEqual({ kind: 'none' });
    expect(await again.getKey('openai-compatible', ORIGIN)).toEqual({ kind: 'key', key: KEY });
  });

  it('the Anthropic slot ignores a destination (the SDK has its own endpoint)', async () => {
    const { secrets } = await open();
    await secrets.setKey('haiku', KEY, 'https://evil.example');
    expect(await secrets.getKey('opus', 'https://other.example')).toEqual({ kind: 'key', key: KEY });
  });

  it.each([
    ['no destination', undefined],
    ['a plain http destination (a loopback server needs no key)', 'http://127.0.0.1:1234'],
    ['plain http to localhost', 'http://localhost:8080'],
    ['a URL with a path, not an origin', 'https://llm.example.test/v1'],
    ['an uppercase host, not a parsed origin', 'https://LLM.example.test'],
    ['not a URL', 'llm.example.test'],
  ])('setKey with %s → invalid-destination, nothing stored', async (_name, destination) => {
    const { secrets } = await open();
    expect(await secrets.setKey('openai-compatible', KEY, destination)).toEqual({
      ok: false,
      code: 'invalid-destination',
    });
    expect(() => readFileSync(file())).toThrow();
  });

  it('a v1 file: the Anthropic key is kept, a custom key without its origin is dropped (fail closed, logged)', async () => {
    writeFileSync(
      file(),
      JSON.stringify({ version: 1, keys: { anthropic: blobOf(KEY), 'openai-compatible': blobOf(OTHER_KEY) } }),
    );
    const { secrets, log } = await open();
    expect(await secrets.getKey('haiku')).toEqual({ kind: 'key', key: KEY });
    expect(secrets.hasKey('openai-compatible', ORIGIN)).toBe(false);
    expect(await secrets.getKey('openai-compatible', ORIGIN)).toEqual({ kind: 'none' });
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]?.[0]).toContain('openai-compatible');
    expectClean(log);
    // Writable: the next save rewrites it in the current shape, the Anthropic key kept.
    expect(await secrets.setKey('openai-compatible', OTHER_KEY, ORIGIN)).toEqual({ ok: true });
    const again = await open();
    expect(await again.secrets.getKey('haiku')).toEqual({ kind: 'key', key: KEY });
    expect(await again.secrets.getKey('openai-compatible', ORIGIN)).toEqual({ kind: 'key', key: OTHER_KEY });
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
  ])('%s → invalid, nothing stored', async (_, key) => {
    const { secrets, log } = await open();
    expect(await secrets.setKey('haiku', key)).toEqual({ ok: false, code: 'invalid' });
    expect(secrets.hasKey('haiku')).toBe(false);
    expect(() => readFileSync(file())).toThrow();
    expect(log).not.toHaveBeenCalled();
  });

  it('accepts a key of exactly the maximum length', async () => {
    const { secrets } = await open();
    const long = 'k'.repeat(AI_WORKER_LIMITS.keyMax);
    expect(await secrets.setKey('haiku', long)).toEqual({ ok: true });
    expect(await secrets.getKey('haiku')).toEqual({ kind: 'key', key: long });
  });
});

describe('no-secrets', () => {
  it('encryption unavailable → state no-secrets, setKey refused, a saved key reads as no-secrets', async () => {
    await (await open()).secrets.setKey('haiku', KEY);
    safe.available = false;
    const { secrets, log } = await open();
    expect(secrets.state()).toBe('no-secrets');
    expect(secrets.hasKey('haiku')).toBe(true);
    expect(await secrets.getKey('haiku')).toEqual({ kind: 'no-secrets' });
    expect(await secrets.setKey('haiku', OTHER_KEY)).toEqual({ ok: false, code: 'no-secrets' });
    expect((await open()).secrets.hasKey('haiku')).toBe(true);
    safe.available = true;
    expect(await (await open()).secrets.getKey('haiku')).toEqual({ kind: 'key', key: KEY });
    expectClean(log);
  });

  it('an undecryptable blob (another user or machine) → no-secrets, logged once without the blob', async () => {
    await (await open()).secrets.setKey('haiku', KEY);
    safe.failDecrypt = true;
    const { secrets, log } = await open();
    expect(secrets.state()).toBe('available');
    expect(await secrets.getKey('haiku')).toEqual({ kind: 'no-secrets' });
    expect(await secrets.getKey('opus')).toEqual({ kind: 'no-secrets' });
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]?.[0]).not.toContain('ciphertext');
    expectClean(log);
    // A new key replaces the unreadable one.
    safe.failDecrypt = false;
    expect(await secrets.setKey('haiku', OTHER_KEY)).toEqual({ ok: true });
    expect(await secrets.getKey('haiku')).toEqual({ kind: 'key', key: OTHER_KEY });
  });

  it('a blob that decrypts to something apiKeySchema refuses → no-secrets', async () => {
    const { secrets, log } = await open();
    await secrets.setKey('haiku', KEY);
    const stored = JSON.parse(fileText()) as { keys: Record<string, string> };
    stored.keys['anthropic'] = blobOf('not a key\n');
    writeFileSync(file(), JSON.stringify(stored));
    expect(await (await open()).secrets.getKey('haiku')).toEqual({ kind: 'no-secrets' });
    expectClean(log);
  });

  it('an encryption failure on save → write-failed, nothing stored, the error text never logged', async () => {
    safe.failEncrypt = true;
    const { secrets, log } = await open();
    expect(await secrets.setKey('haiku', KEY)).toEqual({ ok: false, code: 'write-failed' });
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
  ])('%s → no keys, one clean log line, read-only: setKey and clearKey fail, the file is kept', async (_, text) => {
    writeFileSync(file(), text);
    const { secrets, log } = await open();
    expect(secrets.hasKey('haiku')).toBe(false);
    expect(await secrets.getKey('haiku')).toEqual({ kind: 'none' });
    expect(log).toHaveBeenCalledOnce();
    expectClean(log);
    expect(await secrets.setKey('haiku', OTHER_KEY)).toEqual({ ok: false, code: 'write-failed' });
    expect(await secrets.clearKey('haiku')).toEqual({ ok: false, code: 'write-failed' });
    expect(fileText()).toBe(text);
  });

  it('a newer version → newer-file; its other slot is preserved byte for byte', async () => {
    const text = JSON.stringify({ version: 99, keys: { anthropic: blobOf(KEY), future: { any: 'shape' } } });
    writeFileSync(file(), text);
    const { secrets, log } = await open();
    expect(await secrets.setKey('openai-compatible', OTHER_KEY, ORIGIN)).toEqual({ ok: false, code: 'newer-file' });
    expect(await secrets.clearKey('haiku')).toEqual({ ok: false, code: 'newer-file' });
    expect(fileText()).toBe(text);
    expect(log).toHaveBeenCalledOnce();
    expectClean(log);
  });

  it('a directory in place of the file → no keys, read-only, never a throw', async () => {
    mkdirSync(file());
    const { secrets, log } = await open();
    expect(await secrets.getKey('haiku')).toEqual({ kind: 'none' });
    expect(await secrets.setKey('haiku', KEY)).toEqual({ ok: false, code: 'write-failed' });
    expect(await secrets.clearKey('haiku')).toEqual({ ok: false, code: 'write-failed' });
    expectClean(log);
  });
});

describe('reset (M2-23: the «Reset keys» recovery for a locked file)', () => {
  const backupFile = (): string => `${file()}.bak`;

  it.each([
    ['not JSON', `{"keys": "${KEY}`],
    ['a newer version', JSON.stringify({ version: 99, keys: { anthropic: 'RkFLRTE=' } })],
  ])('%s: locked until reset; reset moves it to .bak byte for byte, then keys save again', async (_, text) => {
    writeFileSync(file(), text);
    const { secrets, log } = await open();
    expect(secrets.locked()).toBe(true);
    expect(await secrets.reset()).toEqual({ ok: true });
    expect(secrets.locked()).toBe(false);
    expect(readFileSync(backupFile(), 'utf8')).toBe(text);
    expect(secrets.hasKey('haiku')).toBe(false);
    expect(await secrets.setKey('haiku', OTHER_KEY)).toEqual({ ok: true });
    expect(await (await open()).secrets.getKey('haiku')).toEqual({ kind: 'key', key: OTHER_KEY });
    expectClean(log);
  });

  it('an older .bak is replaced by the newly locked file', async () => {
    writeFileSync(backupFile(), 'old backup');
    writeFileSync(file(), 'not json');
    const { secrets } = await open();
    expect(await secrets.reset()).toEqual({ ok: true });
    expect(readFileSync(backupFile(), 'utf8')).toBe('not json');
  });

  it('a readable file: reset removes every key (no backup of readable keys) and persists', async () => {
    const { secrets } = await open();
    expect(secrets.locked()).toBe(false);
    await secrets.setKey('haiku', KEY);
    await secrets.setKey('openai-compatible', OTHER_KEY, ORIGIN);
    expect(await secrets.reset()).toEqual({ ok: true });
    expect(secrets.hasKey('haiku')).toBe(false);
    expect(secrets.hasKey('openai-compatible', ORIGIN)).toBe(false);
    const again = (await open()).secrets;
    expect(again.hasKey('haiku')).toBe(false);
    expect(fileText()).not.toContain(blobOf(KEY));
  });

  it('the main move fails: the older .bak is restored, the locked file stays, still locked; a later reset works', async () => {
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
    expect(await secrets.reset()).toEqual({ ok: false, code: 'write-failed' });
    expect(secrets.locked()).toBe(true);
    expect(readFileSync(backupFile(), 'utf8')).toBe('old backup');
    expect(fileText()).toBe('not json');
    // The old backup was moved aside first, never deleted before the main move.
    expect(moves[0]?.[0]).toBe(backupFile());
    expect(readdirSync(dir).sort()).toEqual([SECRETS_FILE, `${SECRETS_FILE}.bak`]);
    expect((await secrets.setKey('haiku', KEY)).ok).toBe(false);
    failMain = false;
    expect(await secrets.reset()).toEqual({ ok: true });
    expect(secrets.locked()).toBe(false);
    expect(readFileSync(backupFile(), 'utf8')).toBe('not json');
    expect(readdirSync(dir)).toEqual([`${SECRETS_FILE}.bak`]);
    expect(await secrets.setKey('haiku', KEY)).toEqual({ ok: true });
    expectClean(log);
  });

  it('no older .bak: the locked file moves; nothing else is left behind', async () => {
    writeFileSync(file(), 'not json');
    const { secrets } = await open();
    expect(await secrets.reset()).toEqual({ ok: true });
    expect(readdirSync(dir)).toEqual([`${SECRETS_FILE}.bak`]);
  });

  it('a file that cannot be moved (a directory in its place, a directory as .bak) → write-failed, still locked', async () => {
    mkdirSync(file());
    mkdirSync(join(backupFile(), 'inner'), { recursive: true });
    const { secrets, log } = await open();
    expect(await secrets.reset()).toEqual({ ok: false, code: 'write-failed' });
    expect(secrets.locked()).toBe(true);
    expectClean(log);
  });
});

describe('the dev token (plan M4-08, ADR 018 §5)', () => {
  /** The token a result carries; fails the test when there is none. */
  const tokenOf = (result: DevTokenResult): string => {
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

  it('is created on first use: 32 random bytes as base64url, stored encrypted, the same after a reopen', async () => {
    const { secrets, log } = await open();
    expect(secrets.devTokenState()).toBe('available');
    const token = tokenOf(await secrets.getOrCreateDevToken());
    expect(token).toMatch(DEV_TOKEN_PATTERN);
    expect(Buffer.from(token, 'base64url')).toHaveLength(DEV_TOKEN_BYTES);
    expect(Buffer.from(token, 'base64url').toString('base64url')).toBe(token);
    expect(fileText()).not.toContain(token);
    expect(JSON.parse(fileText())).toMatchObject({ version: 3, keys: { devToken: blobOf(token) } });
    expect(await secrets.getOrCreateDevToken()).toEqual({ ok: true, token, replaced: false });
    const again = await open();
    expect(await again.secrets.getOrCreateDevToken()).toEqual({ ok: true, token, replaced: false });
    expect(log).toHaveBeenCalledOnce();
    expect(again.log).not.toHaveBeenCalled();
    expectNoToken(log, [token]);
  });

  it('storedDevToken reads the token without making one (M4-18 clipboard mask), null when none or unusable', async () => {
    const { secrets, log } = await open();
    expect(secrets.storedDevToken()).toBeNull();
    expect(() => readFileSync(file())).toThrow();
    const token = tokenOf(await secrets.getOrCreateDevToken());
    expect(secrets.storedDevToken()).toBe(token);
    expect((await open()).secrets.storedDevToken()).toBe(token);
    safe.available = false;
    expect((await open()).secrets.storedDevToken()).toBeNull();
    expectNoToken(log, [token]);
  });

  it('two installs get different tokens', async () => {
    const first = tokenOf(await (await open()).secrets.getOrCreateDevToken());
    rmSync(file());
    expect(tokenOf(await (await open()).secrets.getOrCreateDevToken())).not.toBe(first);
  });

  it('rotate replaces the token, persists the new one and keeps the API keys', async () => {
    const { secrets, log } = await open();
    await secrets.setKey('haiku', KEY);
    const old = tokenOf(await secrets.getOrCreateDevToken());
    const rotation = await secrets.rotateDevToken();
    const rotated = tokenOf(rotation);
    // The user asked for it: the settings page already says to copy the configs again.
    expect(rotation).toEqual({ ok: true, token: rotated, replaced: false });
    expect(rotated).toMatch(DEV_TOKEN_PATTERN);
    expect(rotated).not.toBe(old);
    expect(tokenOf(await secrets.getOrCreateDevToken())).toBe(rotated);
    const again = (await open()).secrets;
    expect(tokenOf(await again.getOrCreateDevToken())).toBe(rotated);
    expect(await again.getKey('haiku')).toEqual({ kind: 'key', key: KEY });
    expect(fileText()).not.toContain(old);
    expect(fileText()).not.toContain(rotated);
    expectNoToken(log, [old, rotated]);
  });

  it('rotate before any token exists creates one', async () => {
    const { secrets } = await open();
    const token = tokenOf(await secrets.rotateDevToken());
    expect(tokenOf(await (await open()).secrets.getOrCreateDevToken())).toBe(token);
  });

  it('without safeStorage: unavailable (no-secrets), nothing written; a stored token is not read either', async () => {
    safe.available = false;
    const { secrets, log } = await open();
    expect(secrets.devTokenState()).toBe('no-secrets');
    expect(await secrets.getOrCreateDevToken()).toEqual({ ok: false, code: 'no-secrets' });
    expect(await secrets.rotateDevToken()).toEqual({ ok: false, code: 'no-secrets' });
    expect(() => readFileSync(file())).toThrow();
    expect(log).not.toHaveBeenCalled();
    safe.available = true;
    const token = tokenOf(await secrets.getOrCreateDevToken());
    safe.available = false;
    expect(await (await open()).secrets.getOrCreateDevToken()).toEqual({ ok: false, code: 'no-secrets' });
    safe.available = true;
    expect(tokenOf(await (await open()).secrets.getOrCreateDevToken())).toBe(token);
  });

  it('an isAsyncEncryptionAvailable that rejects counts as no safeStorage', async () => {
    safe.isAsyncEncryptionAvailable = () => Promise.reject(new Error('not ready'));
    const { secrets } = await open();
    expect(secrets.devTokenState()).toBe('no-secrets');
    expect(secrets.state()).toBe('no-secrets');
    expect(await secrets.getOrCreateDevToken()).toEqual({ ok: false, code: 'no-secrets' });
  });

  it('a token that no longer decrypts (another user or machine) is replaced and logged without either token', async () => {
    const old = tokenOf(await (await open()).secrets.getOrCreateDevToken());
    safe.failDecrypt = true;
    const { secrets, log } = await open();
    const result = await secrets.getOrCreateDevToken();
    const fresh = tokenOf(result);
    // `replaced`: the configs Claude Code holds carry the old token; M4-16/19 say «copy the configs again».
    expect(result).toEqual({ ok: true, token: fresh, replaced: true });
    expect(fresh).not.toBe(old);
    safe.failDecrypt = false;
    expect(await secrets.getOrCreateDevToken()).toEqual({ ok: true, token: fresh, replaced: false });
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]?.[0]).toContain('replaced');
    expectNoToken(log, [old, fresh]);
  });

  it('a stored blob that decrypts to something that is not a token is replaced', async () => {
    writeFileSync(file(), JSON.stringify({ version: 3, keys: { devToken: blobOf('short') } }));
    const result = await (await open()).secrets.getOrCreateDevToken();
    const token = tokenOf(result);
    expect(result).toEqual({ ok: true, token, replaced: true });
    expect(token).toMatch(DEV_TOKEN_PATTERN);
    expect(await (await open()).secrets.getOrCreateDevToken()).toEqual({ ok: true, token, replaced: false });
  });

  it('an encrypt failure: write-failed, nothing written, the error text (which quotes the token) not logged', async () => {
    safe.failEncrypt = true;
    const { secrets, log } = await open();
    expect(await secrets.getOrCreateDevToken()).toEqual({ ok: false, code: 'write-failed' });
    expect(() => readFileSync(file())).toThrow();
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]?.[0]).not.toMatch(/encrypt failed for/u);
    expectClean(log);
  });

  it('a disk failure: write-failed (never a throw), the token is not handed out unsaved', async () => {
    mkdirSync(`${file()}.tmp`);
    const { secrets, log } = await open();
    expect(await secrets.getOrCreateDevToken()).toEqual({ ok: false, code: 'write-failed' });
    expect(await secrets.rotateDevToken()).toEqual({ ok: false, code: 'write-failed' });
    expect(() => readFileSync(file())).toThrow();
    expectClean(log);
  });

  it('a locked file: locked, never overwritten; after «Reset keys» a token is created', async () => {
    const text = JSON.stringify({ version: 99, keys: { devToken: 'RkFLRTE=' } });
    writeFileSync(file(), text);
    const { secrets } = await open();
    expect(secrets.devTokenState()).toBe('locked');
    expect(await secrets.getOrCreateDevToken()).toEqual({ ok: false, code: 'locked' });
    expect(await secrets.rotateDevToken()).toEqual({ ok: false, code: 'locked' });
    expect(fileText()).toBe(text);
    expect(await secrets.reset()).toEqual({ ok: true });
    expect(tokenOf(await secrets.getOrCreateDevToken())).toMatch(DEV_TOKEN_PATTERN);
  });

  it('«Reset keys» of a readable file removes the API keys and keeps the token', async () => {
    const { secrets } = await open();
    await secrets.setKey('haiku', KEY);
    const token = tokenOf(await secrets.getOrCreateDevToken());
    expect(await secrets.reset()).toEqual({ ok: true });
    const again = (await open()).secrets;
    expect(again.hasKey('haiku')).toBe(false);
    expect(tokenOf(await again.getOrCreateDevToken())).toBe(token);
  });

  it('clearKey leaves the token alone', async () => {
    const { secrets } = await open();
    await secrets.setKey('haiku', KEY);
    const token = tokenOf(await secrets.getOrCreateDevToken());
    expect(await secrets.clearKey('haiku')).toEqual({ ok: true });
    expect(tokenOf(await (await open()).secrets.getOrCreateDevToken())).toBe(token);
  });

  it('a v2 file is read (keys kept, no token) and the first save writes v3', async () => {
    writeFileSync(
      file(),
      JSON.stringify({
        version: 2,
        keys: { anthropic: blobOf(KEY), 'openai-compatible': { blob: blobOf(OTHER_KEY), origin: ORIGIN } },
      }),
    );
    const { secrets, log } = await open();
    expect(secrets.locked()).toBe(false);
    expect(await secrets.getKey('haiku')).toEqual({ kind: 'key', key: KEY });
    const token = tokenOf(await secrets.getOrCreateDevToken());
    expect(JSON.parse(fileText())).toMatchObject({ version: 3, keys: { devToken: blobOf(token) } });
    const again = (await open()).secrets;
    expect(await again.getKey('openai-compatible', ORIGIN)).toEqual({ kind: 'key', key: OTHER_KEY });
    expectNoToken(log, [token]);
  });

  it('a v2 file holding a devToken is not a v2 file: locked', async () => {
    writeFileSync(file(), JSON.stringify({ version: 2, keys: { devToken: blobOf('A'.repeat(43)) } }));
    expect((await open()).secrets.devTokenState()).toBe('locked');
  });
});

describe('the async safeStorage API (M4-25 finding 4)', () => {
  const legacyBlobOf = (plain: string): string => fakeCipher(LEGACY, plain).toString('base64');
  const TOKEN = 'T'.repeat(43);

  it('fails closed until ready: no-secrets and no stored token, then the real state', async () => {
    writeFileSync(file(), JSON.stringify({ version: 3, keys: { devToken: blobOf(TOKEN) } }));
    const secrets = openSecrets({ dir, log: newLog(), safeStorage: safe });
    expect(secrets.state()).toBe('no-secrets');
    expect(secrets.storedDevToken()).toBeNull();
    await secrets.ready;
    expect(secrets.state()).toBe('available');
    expect(secrets.storedDevToken()).toBe(TOKEN);
  });

  it('a file written by the sync encryptString still reads; each blob is re-encrypted in place, logged without it', async () => {
    const text = JSON.stringify({
      version: 3,
      keys: {
        anthropic: legacyBlobOf(KEY),
        'openai-compatible': { blob: legacyBlobOf(OTHER_KEY), origin: ORIGIN },
        devToken: legacyBlobOf(TOKEN),
      },
    });
    writeFileSync(file(), text);
    const { secrets, log } = await open();
    expect(secrets.storedDevToken()).toBe(TOKEN);
    expect(await secrets.getKey('haiku')).toEqual({ kind: 'key', key: KEY });
    expect(await secrets.getKey('openai-compatible', ORIGIN)).toEqual({ kind: 'key', key: OTHER_KEY });
    await settle();
    const stored = JSON.parse(fileText()) as {
      keys: { anthropic: string; 'openai-compatible': { blob: string; origin: string }; devToken: string };
    };
    expect(stored.keys).toEqual({
      anthropic: blobOf(KEY),
      'openai-compatible': { blob: blobOf(OTHER_KEY), origin: ORIGIN },
      devToken: blobOf(TOKEN),
    });
    expect(log.mock.calls.map(([line]) => line).sort()).toEqual(
      [
        '[secrets] secrets.json anthropic re-encrypted',
        '[secrets] secrets.json devToken re-encrypted',
        '[secrets] secrets.json openai-compatible re-encrypted',
      ].sort(),
    );
    expectClean(log);
    const again = await open();
    expect(await again.secrets.getKey('opus')).toEqual({ kind: 'key', key: KEY });
    expect(await again.secrets.getOrCreateDevToken()).toEqual({ ok: true, token: TOKEN, replaced: false });
    await settle();
    expect(again.log).not.toHaveBeenCalled();
  });

  it('a re-encryption never overwrites a key saved meanwhile', async () => {
    writeFileSync(file(), JSON.stringify({ version: 3, keys: { anthropic: legacyBlobOf(KEY) } }));
    const { secrets } = await open();
    safe.hold = true;
    const saving = secrets.setKey('haiku', OTHER_KEY);
    // Read before the new key lands (its encrypt is parked): the legacy blob is flagged, its refresh queued after.
    expect(await secrets.getKey('haiku')).toEqual({ kind: 'key', key: KEY });
    safe.hold = false;
    safe.release();
    expect(await saving).toEqual({ ok: true });
    await settle();
    expect(await (await open()).secrets.getKey('haiku')).toEqual({ kind: 'key', key: OTHER_KEY });
  });

  it('writes are serialised: a clear issued while a save awaits its encrypt is applied after it, never lost', async () => {
    const { secrets } = await open();
    safe.hold = true;
    const saving = secrets.setKey('haiku', KEY);
    const clearing = secrets.clearKey('haiku');
    safe.hold = false;
    safe.release();
    expect(await saving).toEqual({ ok: true });
    expect(await clearing).toEqual({ ok: true });
    expect(secrets.hasKey('haiku')).toBe(false);
    expect(await (await open()).secrets.getKey('haiku')).toEqual({ kind: 'none' });
  });

  it('two overlapping first uses of the dev token make one token, not two', async () => {
    const { secrets } = await open();
    safe.hold = true;
    const first = secrets.getOrCreateDevToken();
    const second = secrets.getOrCreateDevToken();
    safe.hold = false;
    safe.release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.ok && b.ok && a.token === b.token).toBe(true);
    expect((await open()).secrets.storedDevToken()).toBe(a.ok ? a.token : 'none');
  });

  it('rotate updates the sync storedDevToken mask at once', async () => {
    const { secrets } = await open();
    const old = await secrets.getOrCreateDevToken();
    const rotated = await secrets.rotateDevToken();
    expect(rotated.ok && old.ok && rotated.token !== old.token).toBe(true);
    expect(secrets.storedDevToken()).toBe(rotated.ok ? rotated.token : 'none');
  });
  it('a locked file still learns availability at ready (state available, not no-secrets)', async () => {
    writeFileSync(file(), 'not json');
    const { secrets } = await open();
    expect(secrets.locked()).toBe(true);
    expect(secrets.state()).toBe('available');
  });

  it('«Reset keys» of a locked file checks availability again: a transient failure at open does not stick', async () => {
    writeFileSync(file(), 'not json');
    safe.available = false;
    const { secrets } = await open();
    expect(secrets.state()).toBe('no-secrets');
    safe.available = true;
    expect(await secrets.reset()).toEqual({ ok: true });
    expect(secrets.state()).toBe('available');
    expect(secrets.devTokenState()).toBe('available');
    expect(await secrets.setKey('haiku', KEY)).toEqual({ ok: true });
  });

  it.each([
    ['clearKey', (s: Awaited<ReturnType<typeof open>>['secrets']) => s.clearKey('haiku')],
    ['setKey', (s: Awaited<ReturnType<typeof open>>['secrets']) => s.setKey('haiku', OTHER_KEY)],
    ['reset', (s: Awaited<ReturnType<typeof open>>['secrets']) => s.reset()],
  ])('a %s during a getKey decrypt: the turn never gets the old key', async (_, write) => {
    const { secrets } = await open();
    expect(await secrets.setKey('haiku', KEY)).toEqual({ ok: true });
    safe.holdDecrypt = true;
    const reading = secrets.getKey('haiku');
    expect((await write(secrets)).ok).toBe(true);
    safe.holdDecrypt = false;
    safe.release();
    expect(await reading).not.toEqual({ kind: 'key', key: KEY });
  });

  it('a background re-encryption whose log throws is never an unhandled rejection', async () => {
    writeFileSync(file(), JSON.stringify({ version: 3, keys: { anthropic: legacyBlobOf(KEY) } }));
    const log = vi.fn<(message: string) => void>((line) => {
      if (line.includes('re-encrypted')) throw new Error('log sink down');
    });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const secrets = openSecrets({ dir, log, safeStorage: safe });
      await secrets.ready;
      expect(await secrets.getKey('haiku')).toEqual({ kind: 'key', key: KEY });
      await settle();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(log).toHaveBeenCalledWith('[secrets] secrets.json anthropic re-encrypted');
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('storedDevToken keeps masking the token when an availability check fails later', async () => {
    writeFileSync(file(), JSON.stringify({ version: 3, keys: { anthropic: blobOf(KEY), devToken: blobOf(TOKEN) } }));
    const { secrets } = await open();
    expect(secrets.storedDevToken()).toBe(TOKEN);
    safe.available = false;
    expect(await secrets.getKey('haiku')).toEqual({ kind: 'no-secrets' });
    expect(secrets.state()).toBe('no-secrets');
    expect(secrets.storedDevToken()).toBe(TOKEN);
  });
});
