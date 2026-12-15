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
        disclosureSet: null,
      },
      dev: { hooks: false, mcp: false, ci: false, notices: false, port: null, repo: null },
      welcomed: false,
      locale: null,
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
    dev: DEFAULT_SETTINGS.dev,
    welcomed: true,
    locale: 'en',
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
    expect(settings.get()).toEqual({
      ...DEFAULT_SETTINGS,
      activeCharacter: good.activeCharacter,
      welcomed: true,
      locale: 'en',
    });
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
    disclosureSet: 'v2-dev',
  } as const;

  it('v1 → v5: the v1 fields are kept, ai and dev get their defaults, welcomed (an existing user), uk; the next write is v5', () => {
    writeRaw(JSON.stringify({ version: 1, activeCharacter: 'pixmates.goth', sizePreset: 'l', layer: 'desktop' }));
    const { settings, log } = open();
    expect(settings.get()).toEqual({
      ...DEFAULT_SETTINGS,
      activeCharacter: 'pixmates.goth',
      sizePreset: 'l',
      layer: 'desktop',
      welcomed: true,
      locale: 'uk',
    });
    expect(settings.get().ai.preset).toBeNull();
    expect(settings.persistence()).toBe('persistent');
    expect(log).not.toHaveBeenCalled();
    settings.set({ layer: 'on-top' });
    expect(readJson()).toEqual({
      ...DEFAULT_SETTINGS,
      version: 5,
      activeCharacter: 'pixmates.goth',
      sizePreset: 'l',
      layer: 'on-top',
      welcomed: true,
      locale: 'uk',
    });
    expect(() => readFileSync(backup())).toThrow();
  });

  it('v1 with an invalid field → that field falls back alone, named once', () => {
    writeRaw(JSON.stringify({ version: 1, sizePreset: 'xl', layer: 'desktop' }));
    const { settings, log } = open();
    expect(settings.get()).toEqual({ ...DEFAULT_SETTINGS, layer: 'desktop', welcomed: true, locale: 'uk' });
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
    ['an ack with a path', { disclosureAck: 'https://llm.example.test/x' }, 'ai.disclosureAck'],
    ['a bare host ack (the v2 draft field shape)', { disclosureAck: 'llm.example.test' }, 'ai.disclosureAck'],
    ['an uppercase ack (not a parsed origin)', { disclosureAck: 'https://LLM.example.test' }, 'ai.disclosureAck'],
    ['a Unicode IDN ack (the origin is punycode)', { disclosureAck: 'https://bücher.example' }, 'ai.disclosureAck'],
    ['an ack with the default port spelled out', { disclosureAck: 'https://llm.example.test:443' }, 'ai.disclosureAck'],
    ['a plain-http remote ack', { disclosureAck: 'http://llm.example.test' }, 'ai.disclosureAck'],
    ['a data set of an older disclosure text', { disclosureSet: 'v1' }, 'ai.disclosureSet'],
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

  it.each([
    ['the M4-15 floor before the prefix re-measure (D-52)', 47_000],
    ['one token', 1],
    ['just below the floor', DAILY_BUDGET_MIN - 1],
  ])('a stored budget below the floor (%s) reads as the floor, never the default (D-52)', (_, stored) => {
    writeRaw(JSON.stringify({ version: SETTINGS_VERSION, ai: { ...ai, dailyTokenBudget: stored } }));
    const { settings, log } = open();
    expect(settings.get().ai).toEqual({ ...ai, dailyTokenBudget: DAILY_BUDGET_MIN });
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]?.[0]).toContain('ai.dailyTokenBudget');
    expect(log.mock.calls[0]?.[0]).not.toContain(String(stored));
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

  it('an API key never reaches settings.json: a key field in the file is dropped, the saved key stays in secrets', async () => {
    const KEY = 'sk-test-FAKE-settings-scan-42';
    writeRaw(JSON.stringify({ version: SETTINGS_VERSION, apiKey: KEY, ai: { ...ai, key: KEY, apiKey: KEY } }));
    const { settings } = open();
    const fake = {
      isAsyncEncryptionAvailable: () => Promise.resolve(true),
      encryptStringAsync: (plain: string) =>
        Promise.resolve(Buffer.from(Buffer.from(plain, 'utf8').map((b) => b ^ 0x5a))),
      decryptStringAsync: (blob: Buffer) =>
        Promise.resolve({ shouldReEncrypt: false, result: Buffer.from(blob.map((b) => b ^ 0x5a)).toString('utf8') }),
    };
    const secrets = openSecrets({ dir, log: newLog(), safeStorage: fake });
    expect(await secrets.setKey('openai-compatible', KEY, 'https://llm.example.test')).toEqual({ ok: true });
    settings.set({ ai: { ...settings.get().ai, preset: 'haiku' } });
    const serialized = readFileSync(file(), 'utf8');
    expect(serialized).not.toContain(KEY);
    expect(JSON.stringify(settings.get())).not.toContain(KEY);
    expect(readFileSync(join(dir, 'secrets.json'), 'utf8')).not.toContain(KEY);
    expect(await secrets.getKey('openai-compatible', 'https://llm.example.test')).toEqual({ kind: 'key', key: KEY });
  });
});

describe('settings v3: the dev companion section (plan M4-08)', () => {
  const dev = {
    hooks: true,
    mcp: true,
    ci: true,
    notices: true,
    port: 49_731,
    repo: { path: 'C:\\Users\\dev\\src\\pixmates', slug: 'octo-org/pixmates.app' },
  } as const;
  const v2 = {
    version: 2,
    activeCharacter: 'pixmates.goth',
    sizePreset: 'l',
    layer: 'desktop',
    ai: { ...DEFAULT_SETTINGS.ai, preset: 'haiku', disclosureAck: 'https://api.anthropic.com' },
  } as const;

  it('every dev default is off / null', () => {
    expect(DEFAULT_SETTINGS.dev).toEqual({
      hooks: false,
      mcp: false,
      ci: false,
      notices: false,
      port: null,
      repo: null,
    });
  });

  it('v2 → v5: every v2 field is kept, dev gets its defaults, welcomed, uk, no log, no backup; the next write is v5', () => {
    writeRaw(JSON.stringify(v2));
    const { settings, log } = open();
    const { activeCharacter, sizePreset, layer, ai } = v2;
    const fields = { activeCharacter, sizePreset, layer, ai };
    expect(settings.get()).toEqual({ ...fields, dev: DEFAULT_SETTINGS.dev, welcomed: true, locale: 'uk' });
    expect(settings.persistence()).toBe('persistent');
    expect(log).not.toHaveBeenCalled();
    settings.set({ layer: 'on-top' });
    expect(readJson()).toEqual({
      ...fields,
      layer: 'on-top',
      dev: DEFAULT_SETTINGS.dev,
      welcomed: true,
      locale: 'uk',
      version: 5,
    });
    expect(() => readFileSync(backup())).toThrow();
  });

  it('v1 → v5 through the chain: v1 fields kept, ai and dev defaulted, welcomed, uk', () => {
    writeRaw(JSON.stringify({ version: 1, activeCharacter: 'pixmates.witch', sizePreset: 's', layer: 'desktop' }));
    const { settings, log } = open();
    expect(settings.get()).toEqual({
      ...DEFAULT_SETTINGS,
      activeCharacter: 'pixmates.witch',
      sizePreset: 's',
      layer: 'desktop',
      welcomed: true,
      locale: 'uk',
    });
    expect(settings.get().dev).toEqual(DEFAULT_SETTINGS.dev);
    expect(log).not.toHaveBeenCalled();
  });

  it('a dev section in a v2 file is read like a v3 one (a v2 → v3 step adds nothing)', () => {
    writeRaw(JSON.stringify({ ...v2, dev }));
    expect(open().settings.get().dev).toEqual(dev);
  });

  it('round trip of every dev field', () => {
    open().settings.set({ dev });
    expect(open().settings.get().dev).toEqual(dev);
    expect(readJson()).toEqual({ ...DEFAULT_SETTINGS, version: SETTINGS_VERSION, dev });
  });

  it.each([
    ['a string toggle', { hooks: 'yes' }, 'dev.hooks'],
    ['a numeric toggle', { notices: 1 }, 'dev.notices'],
    ['port 0 (never stored: the bound port is)', { port: 0 }, 'dev.port'],
    ['a port above 65535', { port: 65_536 }, 'dev.port'],
    ['a negative port', { port: -1 }, 'dev.port'],
    ['a fractional port', { port: 8080.5 }, 'dev.port'],
    ['a string port', { port: '8080' }, 'dev.port'],
    ['a relative repo path', { repo: { ...dev.repo, path: 'src\\pixmates' } }, 'dev.repo'],
    ['a UNC repo path', { repo: { ...dev.repo, path: '\\\\server\\share\\repo' } }, 'dev.repo'],
    ['a device repo path', { repo: { ...dev.repo, path: '\\\\?\\C:\\repo' } }, 'dev.repo'],
    ['a rooted repo path without a drive', { repo: { ...dev.repo, path: '\\repo' } }, 'dev.repo'],
    ['a repo path with ..', { repo: { ...dev.repo, path: 'C:\\Users\\..\\Windows' } }, 'dev.repo'],
    ['a repo path with forward slashes', { repo: { ...dev.repo, path: 'C:/Users/dev/repo' } }, 'dev.repo'],
    ['a repo path with a trailing separator', { repo: { ...dev.repo, path: 'C:\\Users\\dev\\repo\\' } }, 'dev.repo'],
    ['a repo path with NUL', { repo: { ...dev.repo, path: 'C:\\repo\0x' } }, 'dev.repo'],
    ['an overlong repo path', { repo: { ...dev.repo, path: `C:\\${'a'.repeat(1100)}` } }, 'dev.repo'],
    ['a slug without an owner', { repo: { ...dev.repo, slug: 'pixmates' } }, 'dev.repo'],
    ['a slug with three parts', { repo: { ...dev.repo, slug: 'a/b/c' } }, 'dev.repo'],
    ['a slug with a space', { repo: { ...dev.repo, slug: 'octo org/pixmates' } }, 'dev.repo'],
    ['a slug with an option', { repo: { ...dev.repo, slug: 'octo/x --web' } }, 'dev.repo'],
    ['a slug of dot segments', { repo: { ...dev.repo, slug: '../..' } }, 'dev.repo'],
    ['an overlong slug', { repo: { ...dev.repo, slug: `${'o'.repeat(40)}/${'r'.repeat(101)}` } }, 'dev.repo'],
    // M4-08 security review: GitHub's own name rules, so a slug never reads as an option.
    ['an owner starting with -', { repo: { ...dev.repo, slug: '-octo/pixmates' } }, 'dev.repo'],
    ['an owner that is an option', { repo: { ...dev.repo, slug: '--repo=x/pixmates' } }, 'dev.repo'],
    ['a repo name starting with -', { repo: { ...dev.repo, slug: 'octo/-pixmates' } }, 'dev.repo'],
    ['an owner with _', { repo: { ...dev.repo, slug: 'octo_org/pixmates' } }, 'dev.repo'],
    ['an owner with .', { repo: { ...dev.repo, slug: 'octo.org/pixmates' } }, 'dev.repo'],
    ['an owner of 40 characters', { repo: { ...dev.repo, slug: `${'o'.repeat(40)}/r` } }, 'dev.repo'],
    ['a repo name of 101 characters', { repo: { ...dev.repo, slug: `o/${'r'.repeat(101)}` } }, 'dev.repo'],
    ['a repo name ..', { repo: { ...dev.repo, slug: 'octo/..' } }, 'dev.repo'],
    // M4-08 security review: Win32 path rules after the drive.
    ['a repo path with an alternate data stream', { repo: { ...dev.repo, path: 'C:\\repo:stream' } }, 'dev.repo'],
    ['a repo path with <', { repo: { ...dev.repo, path: 'C:\\re<po' } }, 'dev.repo'],
    ['a repo path with >', { repo: { ...dev.repo, path: 'C:\\re>po' } }, 'dev.repo'],
    ['a repo path with "', { repo: { ...dev.repo, path: 'C:\\re"po' } }, 'dev.repo'],
    ['a repo path with |', { repo: { ...dev.repo, path: 'C:\\re|po' } }, 'dev.repo'],
    ['a repo path with ?', { repo: { ...dev.repo, path: 'C:\\re?po' } }, 'dev.repo'],
    ['a repo path with *', { repo: { ...dev.repo, path: 'C:\\re*po' } }, 'dev.repo'],
    ['a repo path with a control character', { repo: { ...dev.repo, path: 'C:\\re\u0001po' } }, 'dev.repo'],
    ['a repo path with a tab', { repo: { ...dev.repo, path: 'C:\\re\tpo' } }, 'dev.repo'],
    ['a repo path with U+001F', { repo: { ...dev.repo, path: 'C:\\re\u001fpo' } }, 'dev.repo'],
    ['a repo path ending in .', { repo: { ...dev.repo, path: 'C:\\Users\\repo.' } }, 'dev.repo'],
    ['a repo path ending in a space', { repo: { ...dev.repo, path: 'C:\\Users\\repo ' } }, 'dev.repo'],
    ['a repo path with a segment ending in .', { repo: { ...dev.repo, path: 'C:\\Users.\\repo' } }, 'dev.repo'],
    ['a repo path with a segment ending in a space', { repo: { ...dev.repo, path: 'C:\\Users \\repo' } }, 'dev.repo'],
    ['a repo path that is CON', { repo: { ...dev.repo, path: 'C:\\CON' } }, 'dev.repo'],
    ['a repo path with prn', { repo: { ...dev.repo, path: 'C:\\prn\\repo' } }, 'dev.repo'],
    ['a repo path with Aux.txt', { repo: { ...dev.repo, path: 'C:\\src\\Aux.txt' } }, 'dev.repo'],
    ['a repo path with nul.tar.gz', { repo: { ...dev.repo, path: 'C:\\src\\nul.tar.gz' } }, 'dev.repo'],
    ['a repo path with COM1', { repo: { ...dev.repo, path: 'C:\\COM1\\repo' } }, 'dev.repo'],
    ['a repo path with com9.log', { repo: { ...dev.repo, path: 'C:\\src\\com9.log' } }, 'dev.repo'],
    ['a repo path with LPT1', { repo: { ...dev.repo, path: 'C:\\LPT1' } }, 'dev.repo'],
    ['a repo path with lpt9', { repo: { ...dev.repo, path: 'C:\\src\\lpt9' } }, 'dev.repo'],
    ['a repo path with COM0', { repo: { ...dev.repo, path: 'C:\\COM0' } }, 'dev.repo'],
    ['a repo path with COM¹', { repo: { ...dev.repo, path: 'C:\\COM¹' } }, 'dev.repo'],
    ['a repo path with lpt³.txt', { repo: { ...dev.repo, path: 'C:\\src\\lpt³.txt' } }, 'dev.repo'],
    ['a repo path with CON .txt', { repo: { ...dev.repo, path: 'C:\\src\\CON .txt' } }, 'dev.repo'],
    ['a repo with an extra field', { repo: { ...dev.repo, branch: 'main' } }, 'dev.repo'],
    ['a repo that is a string', { repo: 'C:\\repo' }, 'dev.repo'],
  ])('%s → only that dev field falls back, named in the log', (_, bad, name) => {
    writeRaw(JSON.stringify({ version: SETTINGS_VERSION, layer: 'desktop', dev: { ...dev, ...bad } }));
    const { settings, log } = open();
    const field = name.slice('dev.'.length) as keyof typeof dev;
    expect(settings.get()).toEqual({
      ...DEFAULT_SETTINGS,
      layer: 'desktop',
      dev: { ...dev, [field]: DEFAULT_SETTINGS.dev[field] },
    });
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]?.[0]).toContain(`(${name})`);
    expectClean(log);
  });

  it.each([
    ['an owner of 39 characters and a repo name of 100', `${'o'.repeat(39)}/${'r'.repeat(100)}`],
    ['a hyphenated owner and a repo name of every allowed kind', 'octo-org-1/a.b_c-d'],
    ['a repo name starting with . or _', 'octo/.github'],
    ['a one-character owner and repo', 'o/_'],
  ])('a slug with %s is kept', (_, slug) => {
    const repo = { path: 'C:\\src\\repo', slug };
    open().settings.set({ dev: { ...DEFAULT_SETTINGS.dev, repo } });
    expect(open().settings.get().dev.repo).toEqual(repo);
  });

  it.each([
    'C:\\CONSOLE',
    'C:\\src\\com10',
    'C:\\src\\nul-ish',
    'C:\\src\\LPT',
    'C:\\src\\my.CON',
    'C:\\src\\.git-free',
    'C:\\Program Files\\repo',
    'C:\\src\\репо',
  ])('%s is a valid repo path', (path) => {
    const repo = { path, slug: 'octo/root' };
    open().settings.set({ dev: { ...DEFAULT_SETTINGS.dev, repo } });
    expect(open().settings.get().dev.repo).toEqual(repo);
  });

  it('a drive root is a valid repo path', () => {
    const repo = { path: 'D:\\', slug: 'octo/root' };
    open().settings.set({ dev: { ...DEFAULT_SETTINGS.dev, repo } });
    expect(open().settings.get().dev.repo).toEqual(repo);
  });

  it('a dev that is not an object falls back as a whole', () => {
    writeRaw(JSON.stringify({ version: SETTINGS_VERSION, layer: 'desktop', dev: [true] }));
    const { settings, log } = open();
    expect(settings.get()).toEqual({ ...DEFAULT_SETTINGS, layer: 'desktop' });
    expect(log.mock.calls[0]?.[0]).toContain('(dev)');
  });

  it('a bad dev field and a bad ai field fall back alone, each named', () => {
    writeRaw(JSON.stringify({ version: SETTINGS_VERSION, ai: { preset: 'gpt' }, dev: { ...dev, port: 0 } }));
    const { settings, log } = open();
    expect(settings.get()).toEqual({ ...DEFAULT_SETTINGS, dev: { ...dev, port: null } });
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]?.[0]).toContain('ai.preset');
    expect(log.mock.calls[0]?.[0]).toContain('dev.port');
  });

  it('rejects a dev change outside the schema (a caller bug) and keeps the stored value', () => {
    const { settings } = open();
    settings.set({ dev });
    expect(() => {
      settings.set({ dev: { ...dev, port: 0 } });
    }).toThrow();
    expect(() => {
      settings.set({ dev: { ...dev, repo: { path: 'repo', slug: 'a/b' } } });
    }).toThrow();
    expect(settings.get().dev).toEqual(dev);
  });

  it('no token field reaches settings.json: one in the dev section is dropped', () => {
    const TOKEN = 'A'.repeat(43);
    writeRaw(JSON.stringify({ version: SETTINGS_VERSION, dev: { ...dev, token: TOKEN, devToken: TOKEN } }));
    const { settings } = open();
    expect(settings.get().dev).toEqual(dev);
    settings.set({ layer: 'on-top' });
    expect(readFileSync(file(), 'utf8')).not.toContain(TOKEN);
  });
});

describe('settings v4: the first-run welcome flag (plan M-DIST MD-07)', () => {
  const fields = {
    activeCharacter: 'pixmates.ronin',
    sizePreset: 'l',
    layer: 'desktop',
    ai: DEFAULT_SETTINGS.ai,
    dev: { ...DEFAULT_SETTINGS.dev, notices: true },
  } as const;
  const v3 = { version: 3, ...fields } as const;

  it('a new profile is not welcomed yet', () => {
    expect(DEFAULT_SETTINGS.welcomed).toBe(false);
    expect(open().settings.get().welcomed).toBe(false);
  });

  it('an empty file is a first run: not welcomed', () => {
    writeRaw('{}');
    expect(open().settings.get().welcomed).toBe(false);
  });

  it('v3 → v5: every v3 field is kept, the existing user counts as welcomed (and uk); no log; the next write is v5', () => {
    writeRaw(JSON.stringify(v3));
    const { settings, log } = open();
    expect(settings.get()).toEqual({ ...fields, welcomed: true, locale: 'uk' });
    expect(log).not.toHaveBeenCalled();
    settings.set({ layer: 'on-top' });
    expect(readJson()).toEqual({ ...fields, layer: 'on-top', welcomed: true, locale: 'uk', version: 5 });
    expect(() => readFileSync(backup())).toThrow();
  });

  it.each([1, 2])('a v%d file migrates through the chain to welcomed', (version) => {
    writeRaw(JSON.stringify({ version, layer: 'desktop' }));
    expect(open().settings.get()).toEqual({ ...DEFAULT_SETTINGS, layer: 'desktop', welcomed: true, locale: 'uk' });
  });

  it('round trip: welcomed is written once and read back', () => {
    open().settings.set({ welcomed: true });
    expect(open().settings.get().welcomed).toBe(true);
    expect(readJson()).toEqual({ ...DEFAULT_SETTINGS, version: SETTINGS_VERSION, welcomed: true });
  });

  it('a non-boolean welcomed in a v4 file falls back alone to false, named once', () => {
    writeRaw(JSON.stringify({ version: 4, layer: 'desktop', welcomed: 'yes' }));
    const { settings, log } = open();
    expect(settings.get()).toEqual({ ...DEFAULT_SETTINGS, layer: 'desktop', locale: 'uk' });
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]?.[0]).toContain('(welcomed)');
  });
});

describe('settings v5: the interface language (plan language switch LS-02, D-61)', () => {
  // A whole v4 file as M-DIST wrote it: its user saw `uk`, so the language must not jump to the Windows one.
  const fields = {
    activeCharacter: 'pixmates.kitsune',
    sizePreset: 's',
    layer: 'desktop',
    ai: { ...DEFAULT_SETTINGS.ai, preset: 'haiku', disclosureAck: 'https://api.anthropic.com' },
    dev: { ...DEFAULT_SETTINGS.dev, hooks: true, port: 49_321 },
    welcomed: true,
  } as const;
  const v4 = { version: 4, ...fields } as const;

  it('the version is 5 and a new profile has no language yet (follow Windows)', () => {
    expect(SETTINGS_VERSION).toBe(5);
    expect(DEFAULT_SETTINGS.locale).toBeNull();
    expect(open().settings.get().locale).toBeNull();
  });

  it('v4 → v5: every v4 field is kept and the language is uk; no log, no backup; the next write is v5', () => {
    writeRaw(JSON.stringify(v4));
    const { settings, log } = open();
    expect(settings.get()).toEqual({ ...fields, locale: 'uk' });
    expect(log).not.toHaveBeenCalled();
    settings.set({ layer: 'on-top' });
    expect(readJson()).toEqual({ ...fields, layer: 'on-top', locale: 'uk', version: 5 });
    expect(() => readFileSync(backup())).toThrow();
  });

  it.each([1, 2, 3])('a v%d file migrates through the chain to uk', (version) => {
    writeRaw(JSON.stringify({ version, layer: 'desktop' }));
    expect(open().settings.get()).toEqual({ ...DEFAULT_SETTINGS, layer: 'desktop', welcomed: true, locale: 'uk' });
  });

  it('a v5 file without a language follows Windows (null)', () => {
    writeRaw(JSON.stringify({ version: 5, layer: 'desktop' }));
    expect(open().settings.get().locale).toBeNull();
  });

  it.each(['de', 'EN', 'uk-UA', 7, ''])('a v5 language %j falls back alone to null, named once', (locale) => {
    writeRaw(JSON.stringify({ version: 5, layer: 'desktop', welcomed: true, locale }));
    const { settings, log } = open();
    expect(settings.get()).toEqual({ ...DEFAULT_SETTINGS, layer: 'desktop', welcomed: true });
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]?.[0]).toContain('(locale)');
  });

  it.each(['uk', 'en'] as const)('round trip: %s is written and read back', (locale) => {
    open().settings.set({ locale });
    expect(open().settings.get().locale).toBe(locale);
    expect(readJson()).toEqual({ ...DEFAULT_SETTINGS, version: SETTINGS_VERSION, locale });
  });

  it('a newer file keeps its language and is never overwritten', () => {
    const newer = { version: SETTINGS_VERSION + 1, locale: 'en', futureKey: true };
    writeRaw(JSON.stringify(newer));
    const { settings } = open();
    expect(settings.get().locale).toBe('en');
    settings.set({ locale: 'uk' });
    expect(readJson()).toEqual(newer);
  });
});
