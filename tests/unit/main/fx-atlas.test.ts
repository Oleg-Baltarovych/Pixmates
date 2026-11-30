// M1-29: main loads the FX marks atlas (resources/fx, M1-16) and validates it like a character pack — contained,
// size-capped manifest, the shared zod schema, the one served file, strips inside the real PNG — before it goes out in
// `stage:characters`; anything wrong → no FX (the stage draws no marks), never a crash.
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadFxAtlas } from '../../../src/main/characters/fx-atlas.ts';
import { FX_ATLAS_URL } from '../../../src/shared/app-scheme.ts';
import { FX_LIMITS } from '../../../src/shared/pack.ts';
import { IPC } from '../../../src/shared/ipc.ts';
import { encodePng } from '../../../tools/lib/png.ts';
import { writeFxPack } from '../../fixtures/builtin-packs.ts';

const png = (width: number, height: number) => encodePng({ width, height, data: new Uint8Array(width * height * 4) });
const MARKS = {
  zzz: { frames: 4, fps: 3, loop: true, origin: { x: 0, y: 0 } },
  heart: { frames: 2, fps: 8, loop: true, origin: { x: 0, y: 16 } },
};
const COVERS = { poof: { frameSize: { w: 20, h: 24 }, frames: 4, fps: 12, loop: false, origin: { x: 0, y: 32 } } };
const manifest = (over: Record<string, unknown> = {}) => ({
  version: '0.1.0',
  frameSize: { w: 16, h: 16 },
  marks: MARKS,
  covers: COVERS,
  files: { 'sprites/fx.png': 'a'.repeat(64) },
  ...over,
});

function fxRoot(m: unknown, atlas: Uint8Array | null = png(80, 56)): string {
  const root = mkdtempSync(join(tmpdir(), 'pixmates-fx-'));
  writeFileSync(join(root, 'manifest.json'), typeof m === 'string' ? m : JSON.stringify(m));
  mkdirSync(join(root, 'sprites'));
  if (atlas) writeFileSync(join(root, 'sprites', 'fx.png'), atlas);
  return root;
}

describe('loadFxAtlas (M1-29)', () => {
  it('a valid FX folder → the stage:characters FX atlas (served URL, frame size, marks; no file hashes)', () => {
    const result = loadFxAtlas(fxRoot(manifest()));
    expect(result).toEqual({
      ok: true,
      atlas: { url: FX_ATLAS_URL, frameSize: { w: 16, h: 16 }, marks: MARKS, covers: COVERS },
    });
    if (!result.ok) return;
    // It passes the contract the controller sends it through.
    const parsed = IPC['stage:characters'].payload.safeParse({ entries: [], fx: result.atlas, animCycle: false });
    expect(parsed.success).toBe(true);
  });

  it('the FX atlas `pnpm sprites` writes to resources/fx loads (built in-test: resources/ is git-ignored)', () => {
    expect(loadFxAtlas(writeFxPack()).ok).toBe(true);
  });

  it.each([
    ['no folder', () => join(tmpdir(), 'pixmates-fx-missing-folder')],
    ['bad JSON', () => fxRoot('{')],
    ['schema: unknown field', () => fxRoot(manifest({ extra: 1 }))],
    ['schema: frame too big', () => fxRoot(manifest({ frameSize: { w: 64, h: 16 } }))],
    ['another file than sprites/fx.png', () => fxRoot(manifest({ files: { 'sprites/other.png': 'a'.repeat(64) } }))],
    ['no atlas file', () => fxRoot(manifest(), null)],
    ['atlas not a PNG', () => fxRoot(manifest(), new Uint8Array(64))],
    ['strip outside the real atlas', () => fxRoot(manifest(), png(48, 56))],
    ['cover strip wider than the real atlas (D-33)', () => fxRoot(manifest(), png(79, 56))],
    ['cover strip below the real atlas (D-33)', () => fxRoot(manifest(), png(80, 55))],
    [
      'schema: cover frame over FX_LIMITS.coverMax (D-33)',
      () => fxRoot(manifest({ covers: { poof: { ...COVERS.poof, frameSize: { w: 49, h: 24 } } } })),
    ],
    ['schema: no covers record', () => fxRoot(manifest({ covers: undefined }))],
    ['manifest over the byte cap', () => fxRoot(JSON.stringify(manifest()) + ' '.repeat(70 * 1024))],
  ])('refuses %s', (_name, make) => {
    const result = loadFxAtlas(make());
    expect(result.ok).toBe(false);
  });

  it('refuses a manifest that is a link out of the folder', () => {
    const outside = fxRoot(manifest());
    const root = mkdtempSync(join(tmpdir(), 'pixmates-fx-link-'));
    mkdirSync(join(root, 'sprites'));
    writeFileSync(join(root, 'sprites', 'fx.png'), png(80, 56));
    try {
      symlinkSync(join(outside, 'manifest.json'), join(root, 'manifest.json'), 'file');
    } catch {
      return; // no symlink privilege on this machine: containment is covered by readContainedSync's own tests
    }
    expect(loadFxAtlas(root).ok).toBe(false);
  });

  it('refuses an atlas whose PNG header is over FX_LIMITS.atlasMax (before any strip check)', () => {
    const result = loadFxAtlas(fxRoot(manifest(), png(FX_LIMITS.atlasMax + 1, 56)));
    expect(result).toEqual({ ok: false, error: 'sprites/fx.png is too large' });
  });
});

/** Junctions need no admin rights on Windows (file symlinks may). */
function tryJunction(target: string, path: string): boolean {
  try {
    symlinkSync(target, path, 'junction');
    return true;
  } catch {
    return false;
  }
}

describe('loadFxAtlas reasons carry no absolute path (M1-29 security review)', () => {
  const noPath = (root: string, error: string): void => {
    expect(error).not.toContain(root);
    expect(error).not.toContain(tmpdir());
    expect(error).not.toMatch(/[A-Za-z]:[\/]/);
  };

  it('a manifest over the byte cap → the file named relative to the root', () => {
    const root = fxRoot(JSON.stringify(manifest()) + ' '.repeat(70 * 1024));
    const result = loadFxAtlas(root);
    if (result.ok) throw new Error('expected a refusal');
    expect(result.error).toBe('manifest.json is too large');
    noPath(root, result.error);
  });

  it('an atlas folder that is a junction out of the root → "resolves outside", relative', () => {
    const outside = fxRoot(manifest());
    const root = mkdtempSync(join(tmpdir(), 'pixmates-fx-junction-'));
    writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest()));
    if (!tryJunction(join(outside, 'sprites'), join(root, 'sprites'))) return;
    const result = loadFxAtlas(root);
    if (result.ok) throw new Error('expected a refusal');
    expect(result.error).toBe('sprites/fx.png resolves outside the pack root');
    noPath(root, result.error);
  });

  it('bad JSON → a fixed reason (never the parser text)', () => {
    expect(loadFxAtlas(fxRoot('{"version": C:\secret'))).toEqual({ ok: false, error: 'invalid JSON' });
  });
});
