import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CHARACTER, DEFAULT_LAYER, DEFAULT_SIZE_PRESET } from '../../../src/content/stage.ts';
import { DEFAULT_SETTINGS, openSettings, SETTINGS_FILE, SETTINGS_VERSION } from '../../../src/main/storage/settings.ts';

let dir: string;
const file = (): string => join(dir, SETTINGS_FILE);
const writeRaw = (text: string): void => {
  writeFileSync(file(), text);
};
const readJson = (): unknown => JSON.parse(readFileSync(file(), 'utf8'));
const open = () => {
  const log = vi.fn<(message: string) => void>();
  return { settings: openSettings({ dir, log }), log };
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
    });
  });

  it('first run: no file → defaults, no log, nothing written until a change', () => {
    const { settings, log } = open();
    expect(settings.get()).toEqual(DEFAULT_SETTINGS);
    expect(log).not.toHaveBeenCalled();
    expect(() => readFileSync(file())).toThrow();
  });
});

describe('settings round-trip', () => {
  it('a change survives a reopen and is written with the schema version', () => {
    const first = open().settings;
    first.set({ activeCharacter: 'pixmates.goth', layer: 'desktop' });
    first.set({ sizePreset: 'l' });
    expect(first.get()).toEqual({ activeCharacter: 'pixmates.goth', sizePreset: 'l', layer: 'desktop' });
    expect(readJson()).toEqual({
      version: SETTINGS_VERSION,
      activeCharacter: 'pixmates.goth',
      sizePreset: 'l',
      layer: 'desktop',
    });
    const { settings, log } = open();
    expect(settings.get()).toEqual({ activeCharacter: 'pixmates.goth', sizePreset: 'l', layer: 'desktop' });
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

  it('a write failure is logged, not thrown, and the in-memory value still changes', () => {
    const { settings, log } = open();
    rmSync(dir, { recursive: true, force: true });
    // A file where the directory was: conf cannot recreate the directory, so the write fails.
    writeFileSync(dir, '');
    try {
      expect(() => {
        settings.set({ layer: 'desktop' });
      }).not.toThrow();
      expect(settings.get().layer).toBe('desktop');
      expect(log).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dir, { force: true });
    }
  });
});

describe('settings that cannot be opened', () => {
  it('a file in place of the directory → defaults in memory, one log line, never a throw', () => {
    const blocked = join(dir, 'blocked');
    writeFileSync(blocked, 'not a directory');
    const log = vi.fn<(message: string) => void>();
    const settings = openSettings({ dir: blocked, log });
    expect(settings.get()).toEqual(DEFAULT_SETTINGS);
    settings.set({ layer: 'desktop' });
    expect(settings.get().layer).toBe('desktop');
    expect(() => {
      // @ts-expect-error -- a value outside the schema, as a bug in a caller would send it
      settings.set({ sizePreset: 'xl' });
    }).toThrow();
    expect(log).toHaveBeenCalledTimes(1);
    expect(readFileSync(blocked, 'utf8')).toBe('not a directory');
  });
});

describe('settings fallback on a bad file', () => {
  const SECRET = 'do-not-log-this-text';

  it.each([
    ['unparseable JSON', `{"activeCharacter": "${SECRET}`],
    ['a JSON array', `["${SECRET}"]`],
    ['a JSON string', `"${SECRET}"`],
    ['no version', JSON.stringify({ activeCharacter: 'pixmates.goth', note: SECRET })],
    ['a non-integer version', JSON.stringify({ version: '1', activeCharacter: SECRET })],
    ['an invalid field', JSON.stringify({ version: SETTINGS_VERSION, activeCharacter: SECRET.toUpperCase() })],
    ['an out-of-range enum', JSON.stringify({ version: SETTINGS_VERSION, sizePreset: SECRET })],
    ['an older version with no migration', JSON.stringify({ version: 0, layer: 'desktop', note: SECRET })],
  ])('%s → defaults and one log line without the file contents', (_, text) => {
    writeRaw(text);
    const { settings, log } = open();
    expect(settings.get()).toEqual(DEFAULT_SETTINGS);
    expect(log).toHaveBeenCalledTimes(1);
    const [message] = log.mock.calls[0] ?? [];
    expect(message).toMatch(/^\[settings\] /u);
    expect(message?.toLowerCase()).not.toContain(SECRET);
    settings.get();
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('the next change replaces a corrupt file with a valid one', () => {
    writeRaw('{ not json');
    open().settings.set({ layer: 'desktop' });
    expect(readJson()).toEqual({ ...DEFAULT_SETTINGS, version: SETTINGS_VERSION, layer: 'desktop' });
    const { settings, log } = open();
    expect(settings.get().layer).toBe('desktop');
    expect(log).not.toHaveBeenCalled();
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

  it('reads the known fields, logs once and never overwrites the newer file', () => {
    writeRaw(JSON.stringify(newer));
    const { settings, log } = open();
    expect(settings.get()).toEqual({ ...DEFAULT_SETTINGS, layer: 'desktop', sizePreset: 'l' });
    expect(log).toHaveBeenCalledTimes(1);
    settings.set({ layer: 'on-top' });
    expect(settings.get().layer).toBe('on-top');
    expect(readJson()).toEqual(newer);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('known fields it cannot read → defaults for the session, file kept', () => {
    const odd = { ...newer, sizePreset: 'xxl' };
    writeRaw(JSON.stringify(odd));
    const { settings, log } = open();
    expect(settings.get()).toEqual(DEFAULT_SETTINGS);
    expect(log).toHaveBeenCalledTimes(1);
    settings.set({ sizePreset: 's' });
    expect(readJson()).toEqual(odd);
  });
});
