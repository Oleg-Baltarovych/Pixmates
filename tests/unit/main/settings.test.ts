import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// electron-store reads `app` and `ipcMain` from `electron` (inlined for this in `vitest.config.ts`): a real emitter
// shows which channels a store leaves registered.
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  const os = await import('node:os');
  const electron = {
    app: { getPath: () => os.tmpdir(), getVersion: () => '0.0.0' },
    ipcMain: new EventEmitter(),
  };
  return { ...electron, default: electron };
});
const { ipcMain } = await import('electron');
const { DEFAULT_CHARACTER, DEFAULT_LAYER, DEFAULT_SIZE_PRESET } = await import('../../../src/content/stage.ts');
const { DAILY_BUDGET_MIN, DAILY_TOKEN_BUDGET } = await import('../../../src/content/ai.ts');
const { openSecrets } = await import('../../../src/main/storage/secrets.ts');
const { DEFAULT_SETTINGS, SETTINGS_BACKUP_FILE, SETTINGS_FILE, SETTINGS_MAX_BYTES, SETTINGS_VERSION, openSettings } =
  await import('../../../src/main/storage/settings.ts');

let dir: string;
const file = (): string => join(dir, SETTINGS_FILE);
const backup = (): string => join(dir, SETTINGS_BACKUP_FILE);
const writeRaw = (text: string): void => {
  writeFileSync(file(), text);
};
const readJson = (path = file()): unknown => JSON.parse(readFileSync(path, 'utf8'));
const newLog = () => vi.fn<(message: string) => void>();
const open = () => {
  const log = newLog();
  return { settings: openSettings({ dir, log }), log };
};
const SECRET = 'do-not-log-this-text';
const expectClean = (log: ReturnType<typeof newLog>): void => {
  for (const [message] of log.mock.calls) {
    expect(message).toMatch(/^\[settings\] /u);
    expect(message.toLowerCase()).not.toContain(SECRET);
  }
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pixmates-settings-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('settings defaults', () => {
  it('come from the content defaults', () => {
    expect(DEFAULT_SETTINGS).toEqual({
      activeCharacter: DEFAULT_CHARACTER,
      sizePreset: DEFAULT_SIZE_PRESET,
      layer: DEFAULT_LAYER,
      ai: {
        preset: null,
        model: null,
        baseUrl: null,
        dailyTokenBudget: DAILY_TOKEN_BUDGET,
        disclosureAck: null,
      },
    });
  });

  it('pre-select no AI preset (D-36) and hold no key field', () => {
    expect(DEFAULT_SETTINGS.ai.preset).toBeNull();
    expect(JSON.stringify(DEFAULT_SETTINGS).toLowerCase()).not.toMatch(/key"|secret|token"/u);
  });

  it('first run: no file → defaults, no log, persistent, nothing written until a change', () => {
    const { settings, log } = open();
    expect(settings.get()).toEqual(DEFAULT_SETTINGS);
    expect(settings.persistence()).toBe('persistent');
    expect(log).not.toHaveBeenCalled();
    expect(() => readFileSync(file())).toThrow();
  });
});

describe('electron-store IPC', () => {
  it('leaves no electron-store channel on ipcMain (it is outside the zod contracts)', () => {
    open().settings.set({ layer: 'desktop' });
    open();
    expect(ipcMain.listenerCount('electron-store-get-data')).toBe(0);
  });
});

describe('settings round-trip', () => {
  it('a change survives a reopen and is written with the schema version, no backup', () => {
    const first = open().settings;
    first.set({ activeCharacter: 'pixmates.goth', layer: 'desktop' });
    first.set({ sizePreset: 'l' });
    const changed = { ...DEFAULT_SETTINGS, activeCharacter: 'pixmates.goth', sizePreset: 'l', layer: 'desktop' };
    expect(first.get()).toEqual(changed);
    expect(readJson()).toEqual({ version: SETTINGS_VERSION, ...changed });
    const { settings, log } = open();
    expect(settings.get()).toEqual(changed);
    expect(log).not.toHaveBeenCalled();
    settings.set({ layer: 'on-top' });
    expect(() => readFileSync(backup())).toThrow();
  });

  it('reads a valid file saved with a byte order mark (Notepad)', () => {
    writeRaw(`﻿${JSON.stringify({ version: SETTINGS_VERSION, layer: 'desktop', sizePreset: 'l' })}`);
    const { settings, log } = open();
    expect(settings.get()).toEqual({ ...DEFAULT_SETTINGS, layer: 'desktop', sizePreset: 'l' });
    expect(log).not.toHaveBeenCalled();
  });

  it('rejects an invalid change and keeps the stored value', () => {
    const { settings } = open();
    settings.set({ sizePreset: 's' });
    expect(() => {
      // @ts-expect-error -- a value outside the schema, as a bug in a caller would send it
      settings.set({ sizePreset: 'xl' });
    }).toThrow();
    expect(() => {
      settings.set({ activeCharacter: '../evil' });
    }).toThrow();
    expect(settings.get().sizePreset).toBe('s');
    expect(open().settings.get().sizePreset).toBe('s');
  });

  it('rejects an explicit undefined instead of resetting the field to its default', () => {
    const { settings } = open();
    settings.set({ sizePreset: 's' });
    expect(() => {
      // @ts-expect-error -- exactOptionalPropertyTypes: a key that is present holds a value
      settings.set({ sizePreset: undefined });
    }).toThrow();
    expect(settings.get().sizePreset).toBe('s');
    expect(open().settings.get().sizePreset).toBe('s');
  });

  it('a write failure is logged on the way down and on recovery only, never thrown', () => {
    const { settings, log } = open();
    rmSync(dir, { recursive: true, force: true });
    // A file where the directory was: conf cannot recreate the directory, so the write fails.
    writeFileSync(dir, '');
    try {
      expect(() => {
        settings.set({ layer: 'desktop' });
        settings.set({ sizePreset: 'l' });
      }).not.toThrow();
      expect(settings.get()).toEqual({ ...DEFAULT_SETTINGS, layer: 'desktop', sizePreset: 'l' });
      expect(settings.persistence()).toBe('write-failed');
      expect(log).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dir, { force: true });
    }
    settings.set({ sizePreset: 's' });
    expect(settings.persistence()).toBe('persistent');
    expect(log).toHaveBeenCalledTimes(2);
    expectClean(log);
    expect(readJson()).toEqual({ ...DEFAULT_SETTINGS, version: SETTINGS_VERSION, layer: 'desktop', sizePreset: 's' });
  });
});

describe('settings that cannot be opened', () => {
  it('a file in place of the directory → defaults in memory, one log line, never a throw', () => {
    const blocked = join(dir, 'blocked');
    writeFileSync(blocked, 'not a directory');
    const log = newLog();
    const settings = openSettings({ dir: blocked, log });
    expect(settings.get()).toEqual(DEFAULT_SETTINGS);
    expect(settings.persistence()).toBe('unavailable');
    settings.set({ layer: 'desktop' });
    expect(settings.get().layer).toBe('desktop');
    expect(settings.persistence()).toBe('unavailable');
    expect(() => {
      // @ts-expect-error -- a value outside the schema, as a bug in a caller would send it
      settings.set({ sizePreset: 'xl' });
    }).toThrow();
    expect(log).toHaveBeenCalledTimes(1);
    expect(readFileSync(blocked, 'utf8')).toBe('not a directory');
    // Retried once only: a directory that becomes usable later is not written this session.
    rmSync(blocked);
    settings.set({ sizePreset: 'l' });
    expect(settings.persistence()).toBe('unavailable');
    expect(() => readFileSync(join(blocked, SETTINGS_FILE))).toThrow();
  });

  it('retries the open on the next change and keeps the file fields under the change', () => {
    const later = join(dir, 'later');
    writeFileSync(later, 'not a directory yet');
    const log = newLog();
    const settings = openSettings({ dir: later, log });
    expect(settings.persistence()).toBe('unavailable');
    // The directory becomes usable and holds a valid file before the first change.
    rmSync(later);
    mkdirSync(later);
    writeFileSync(join(later, SETTINGS_FILE), JSON.stringify({ version: SETTINGS_VERSION, sizePreset: 'l' }));
    settings.set({ layer: 'desktop' });
    expect(settings.persistence()).toBe('persistent');
    expect(settings.get()).toEqual({ ...DEFAULT_SETTINGS, sizePreset: 'l', layer: 'desktop' });
    expect(readJson(join(later, SETTINGS_FILE))).toEqual({
      ...DEFAULT_SETTINGS,
      version: SETTINGS_VERSION,
      sizePreset: 'l',
      layer: 'desktop',
    });
    expect(log).toHaveBeenCalledTimes(1);
  });
});

describe('settings fallback on an unusable file', () => {
  it.each([
    ['unparseable JSON', `{"activeCharacter": "${SECRET}`],
    ['a JSON array', `["${SECRET}"]`],
    ['a JSON string', `"${SECRET}"`],
    ['no version', JSON.stringify({ activeCharacter: 'pixmates.goth', note: SECRET })],
    ['a non-integer version', JSON.stringify({ version: '1', activeCharacter: SECRET })],
    ['an older version with no migration', JSON.stringify({ version: 0, layer: 'desktop', note: SECRET })],
    [
      'an oversized file',
      JSON.stringify({ version: SETTINGS_VERSION, layer: 'desktop', note: 'x'.repeat(SETTINGS_MAX_BYTES) }),
    ],
  ])('%s → defaults, one clean log line, the original bytes kept in the backup slot', (_, text) => {
    writeRaw(text);
    const { settings, log } = open();
    expect(settings.get()).toEqual(DEFAULT_SETTINGS);
    expect(settings.persistence()).toBe('persistent');
    expect(log).toHaveBeenCalledTimes(1);
    expectClean(log);
    expect(() => readFileSync(backup())).toThrow();
    settings.set({ layer: 'desktop' });
    expect(readFileSync(backup(), 'utf8')).toBe(text);
    expect(readJson()).toEqual({ ...DEFAULT_SETTINGS, version: SETTINGS_VERSION, layer: 'desktop' });
    // One slot, copied before the first overwrite only.
    settings.set({ sizePreset: 'l' });
    expect(readFileSync(backup(), 'utf8')).toBe(text);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('the backup slot is overwritten by the next unusable file', () => {
    writeFileSync(backup(), 'an older backup');
    writeRaw('{ not json');
    open().settings.set({ layer: 'desktop' });
    expect(readFileSync(backup(), 'utf8')).toBe('{ not json');
    const { settings, log } = open();
    expect(settings.get().layer).toBe('desktop');
    expect(log).not.toHaveBeenCalled();
  });
});

describe('settings with invalid fields', () => {
  const good = {
    activeCharacter: 'pixmates.goth',
    sizePreset: 'l',
    layer: 'desktop',
    ai: DEFAULT_SETTINGS.ai,
  } as const;

  it.each([
    ['an invalid pack id', { activeCharacter: SECRET.toUpperCase() }, { activeCharacter: DEFAULT_CHARACTER }],
    ['an out-of-range preset', { sizePreset: SECRET }, { sizePreset: DEFAULT_SIZE_PRESET }],
    ['a wrong type', { layer: 7 }, { layer: DEFAULT_LAYER }],
  ])('%s → only that field falls back, the rest survive, no backup', (_, bad, fallback) => {
    writeRaw(JSON.stringify({ version: SETTINGS_VERSION, ...good, ...bad }));
    const { settings, log } = open();
    expect(settings.get()).toEqual({ ...good, ...fallback });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).toContain(`(${Object.keys(bad).join(', ')})`);
    expectClean(log);
    settings.set({ sizePreset: 's' });
    expect(readJson()).toEqual({ ...good, ...fallback, version: SETTINGS_VERSION, sizePreset: 's' });
    expect(() => readFileSync(backup())).toThrow();
  });

  it('names every field that fell back, once', () => {
    writeRaw(JSON.stringify({ version: SETTINGS_VERSION, ...good, sizePreset: 'xl', layer: 'x' }));
    const { settings, log } = open();
    expect(settings.get()).toEqual({ ...DEFAULT_SETTINGS, activeCharacter: good.activeCharacter });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).toContain('(sizePreset, layer)');
  });

  it('a partial current-version file fills the missing fields from the defaults', () => {
    writeRaw(JSON.stringify({ version: SETTINGS_VERSION, sizePreset: 'l' }));
    const { settings, log } = open();
    expect(settings.get()).toEqual({ ...DEFAULT_SETTINGS, sizePreset: 'l' });
    expect(log).not.toHaveBeenCalled();
  });

  it('drops unknown keys on load and on the next write', () => {
    writeRaw(JSON.stringify({ version: SETTINGS_VERSION, layer: 'desktop', apiKey: 'sk-test' }));
    const { settings, log } = open();
    expect(settings.get()).toEqual({ ...DEFAULT_SETTINGS, layer: 'desktop' });
    expect(log).not.toHaveBeenCalled();
    settings.set({ sizePreset: 's' });
    expect(readJson()).toEqual({ ...DEFAULT_SETTINGS, version: SETTINGS_VERSION, layer: 'desktop', sizePreset: 's' });
  });
});

describe('settings from a newer app version', () => {
  const newer = { version: SETTINGS_VERSION + 1, layer: 'desktop', sizePreset: 'l', futureKey: { a: 1 } };

  it('reads the known fields, logs once, reports read-only and never overwrites the newer file', () => {
    writeRaw(JSON.stringify(newer));
    const { settings, log } = open();
    expect(settings.get()).toEqual({ ...DEFAULT_SETTINGS, layer: 'desktop', sizePreset: 'l' });
    expect(settings.persistence()).toBe('read-only');
    expect(log).toHaveBeenCalledTimes(1);
    settings.set({ layer: 'on-top' });
    expect(settings.get().layer).toBe('on-top');
    expect(readJson()).toEqual(newer);
    expect(() => readFileSync(backup())).toThrow();
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('a known field it cannot read falls back alone, the file is kept', () => {
    const odd = { ...newer, sizePreset: 'xxl' };
    writeRaw(JSON.stringify(odd));
    const { settings, log } = open();
    expect(settings.get()).toEqual({ ...DEFAULT_SETTINGS, layer: 'desktop' });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).toContain('(sizePreset)');
    settings.set({ sizePreset: 's' });
    expect(readJson()).toEqual(odd);
  });
});

describe('settings v2: the AI section (plan M2-11)', () => {
  const ai = {
    preset: 'openai-compatible',
    model: 'local-model-7b',
    baseUrl: 'https://llm.example.test/v1',
    dailyTokenBudget: 250_000,
    disclosureAck: 'https://llm.example.test',
  } as const;

  it('v1 → v2: the v1 fields are kept, ai gets its defaults, no log, no backup; the next write is v2', () => {
    writeRaw(JSON.stringify({ version: 1, activeCharacter: 'pixmates.goth', sizePreset: 'l', layer: 'desktop' }));
    const { settings, log } = open();
    expect(settings.get()).toEqual({
      ...DEFAULT_SETTINGS,
      activeCharacter: 'pixmates.goth',
      sizePreset: 'l',
      layer: 'desktop',
    });
    expect(settings.get().ai.preset).toBeNull();
    expect(settings.persistence()).toBe('persistent');
    expect(log).not.toHaveBeenCalled();
    settings.set({ layer: 'on-top' });
    expect(readJson()).toEqual({
      ...DEFAULT_SETTINGS,
      version: 2,
      activeCharacter: 'pixmates.goth',
      sizePreset: 'l',
      layer: 'on-top',
    });
    expect(() => readFileSync(backup())).toThrow();
  });

  it('v1 with an invalid field → that field falls back alone, named once', () => {
    writeRaw(JSON.stringify({ version: 1, sizePreset: 'xl', layer: 'desktop' }));
    const { settings, log } = open();
    expect(settings.get()).toEqual({ ...DEFAULT_SETTINGS, layer: 'desktop' });
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]?.[0]).toContain('(sizePreset)');
  });

  it('round trip of every ai field', () => {
    open().settings.set({ ai });
    expect(open().settings.get().ai).toEqual(ai);
    expect(readJson()).toEqual({ ...DEFAULT_SETTINGS, version: SETTINGS_VERSION, ai });
  });

  it.each([
    ['an unknown preset', { preset: 'gpt' }, 'ai.preset'],
    ['a plain-http remote endpoint', { baseUrl: 'http://llm.example.test/v1' }, 'ai.baseUrl'],
    ['credentials in the endpoint', { baseUrl: 'https://user:pass@llm.example.test' }, 'ai.baseUrl'],
    ['a negative budget', { dailyTokenBudget: -1 }, 'ai.dailyTokenBudget'],
    ['a fractional budget', { dailyTokenBudget: 1.5 }, 'ai.dailyTokenBudget'],
    ['an empty model', { model: '' }, 'ai.model'],
    ['a zero budget (there is no "off")', { dailyTokenBudget: 0 }, 'ai.dailyTokenBudget'],
    ['a budget just below one worst-case turn', { dailyTokenBudget: DAILY_BUDGET_MIN - 1 }, 'ai.dailyTokenBudget'],
    ['an ack with a path', { disclosureAck: 'https://llm.example.test/x' }, 'ai.disclosureAck'],
    ['a bare host ack (the v2 draft field shape)', { disclosureAck: 'llm.example.test' }, 'ai.disclosureAck'],
    ['an uppercase ack (not a parsed origin)', { disclosureAck: 'https://LLM.example.test' }, 'ai.disclosureAck'],
    ['a Unicode IDN ack (the origin is punycode)', { disclosureAck: 'https://bücher.example' }, 'ai.disclosureAck'],
    ['an ack with the default port spelled out', { disclosureAck: 'https://llm.example.test:443' }, 'ai.disclosureAck'],
    ['a plain-http remote ack', { disclosureAck: 'http://llm.example.test' }, 'ai.disclosureAck'],
  ])('%s → only that ai field falls back, named in the log', (_, bad, name) => {
    writeRaw(JSON.stringify({ version: SETTINGS_VERSION, layer: 'desktop', ai: { ...ai, ...bad } }));
    const { settings, log } = open();
    const field = name.slice('ai.'.length) as keyof typeof ai;
    expect(settings.get()).toEqual({
      ...DEFAULT_SETTINGS,
      layer: 'desktop',
      ai: { ...ai, [field]: DEFAULT_SETTINGS.ai[field] },
    });
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]?.[0]).toContain(`(${name})`);
    expectClean(log);
  });

  it('the budget floor itself is accepted', () => {
    open().settings.set({ ai: { ...ai, dailyTokenBudget: DAILY_BUDGET_MIN } });
    expect(open().settings.get().ai.dailyTokenBudget).toBe(DAILY_BUDGET_MIN);
  });

  it('a budget below the floor is a caller bug on set (ai:set enforces the floor too)', () => {
    const { settings } = open();
    expect(() => {
      settings.set({ ai: { ...ai, dailyTokenBudget: 0 } });
    }).toThrow();
  });

  it.each([
    ['a trailing-dot host', 'https://llm.example.test.'],
    ['an underscore host', 'https://my_llm.lan'],
    ['a non-default port', 'https://llm.example.test:8443'],
    ['a punycode IDN host', 'https://xn--bcher-kva.example'],
    ['an IPv6 literal', 'https://[2001:db8::1]'],
  ])('the disclosure ack stores %s exactly as destinationOf gives it', (_, origin) => {
    open().settings.set({ ai: { ...ai, disclosureAck: origin } });
    expect(open().settings.get().ai.disclosureAck).toBe(origin);
  });

  it('an ai that is not an object falls back as a whole', () => {
    writeRaw(JSON.stringify({ version: SETTINGS_VERSION, layer: 'desktop', ai: 'haiku' }));
    const { settings, log } = open();
    expect(settings.get()).toEqual({ ...DEFAULT_SETTINGS, layer: 'desktop' });
    expect(log.mock.calls[0]?.[0]).toContain('(ai)');
  });

  it('loopback http endpoints are accepted (Ollama, a local server)', () => {
    for (const baseUrl of ['http://127.0.0.1:11434', 'http://localhost:8080/v1', 'http://[::1]:11434']) {
      const { settings } = open();
      settings.set({ ai: { ...ai, preset: 'ollama', baseUrl } });
      expect(open().settings.get().ai.baseUrl).toBe(baseUrl);
    }
  });

  it('rejects an ai change outside the schema (a caller bug) and keeps the stored value', () => {
    const { settings } = open();
    settings.set({ ai });
    expect(() => {
      settings.set({ ai: { ...ai, baseUrl: 'ftp://llm.example.test' } });
    }).toThrow();
    expect(settings.get().ai).toEqual(ai);
  });

  it('an API key never reaches settings.json: a key field in the file is dropped, the saved key stays in secrets', () => {
    const KEY = 'sk-test-FAKE-settings-scan-42';
    writeRaw(JSON.stringify({ version: SETTINGS_VERSION, apiKey: KEY, ai: { ...ai, key: KEY, apiKey: KEY } }));
    const { settings } = open();
    const fake = {
      isEncryptionAvailable: () => true,
      encryptString: (plain: string) => Buffer.from(Buffer.from(plain, 'utf8').map((b) => b ^ 0x5a)),
      decryptString: (blob: Buffer) => Buffer.from(blob.map((b) => b ^ 0x5a)).toString('utf8'),
    };
    const secrets = openSecrets({ dir, log: newLog(), safeStorage: fake });
    expect(secrets.setKey('openai-compatible', KEY, 'https://llm.example.test')).toEqual({ ok: true });
    settings.set({ ai: { ...settings.get().ai, preset: 'haiku' } });
    const serialized = readFileSync(file(), 'utf8');
    expect(serialized).not.toContain(KEY);
    expect(JSON.stringify(settings.get())).not.toContain(KEY);
    expect(readFileSync(join(dir, 'secrets.json'), 'utf8')).not.toContain(KEY);
    expect(secrets.getKey('openai-compatible', 'https://llm.example.test')).toEqual({ kind: 'key', key: KEY });
  });
});
