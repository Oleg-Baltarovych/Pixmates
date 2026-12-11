// `nodeRepoFs.list` (M4-24): a listed entry that is neither a file nor a folder (libuv reports a OneDrive placeholder,
// any reparse point or an unknown type that way) is classified by its own `lstat` (`entry`), not refused on sight. The
// listing is faked (no placeholder can be made in a test); `lstat` is Node's, on a temp folder.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/** Names `opendir` lists as neither file nor folder (an unknown dirent type). */
const unknownNames = new Set<string>();

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    opendir: async (path: string) => {
      const dir = await real.opendir(path);
      return (async function* () {
        for await (const dirent of dir) {
          if (!unknownNames.has(dirent.name)) {
            yield dirent;
            continue;
          }
          yield { name: dirent.name, isDirectory: () => false, isFile: () => false };
        }
      })();
    },
  };
});

const { nodeRepoFs } = await import('../../../src/main/companion/repo-guard.ts');

describe('nodeRepoFs.list: an entry of unknown type is classified by its own lstat', () => {
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'pixmates-guard-list-'));
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // Windows-only: placeholders and junctions are NTFS reparse-point concepts (on Linux the placeholders list as 'other').
  it.skipIf(process.platform !== 'win32')('a placeholder folder / file → dir / file; a junction → other', async () => {
    mkdirSync(join(root, 'placeholder-dir'));
    writeFileSync(join(root, 'placeholder-file'), 'x');
    mkdirSync(join(root, 'target'));
    // A junction needs no Developer Mode; its target is a local temp folder.
    symlinkSync(join(root, 'target'), join(root, 'jn'), 'junction');
    for (const name of ['placeholder-dir', 'placeholder-file', 'jn']) unknownNames.add(name);
    const listed = await nodeRepoFs.list(root, 10);
    expect(listed.kind === 'ok' ? [...listed.entries].sort((a, b) => a.name.localeCompare(b.name)) : listed).toEqual([
      { name: 'jn', kind: 'other' },
      { name: 'placeholder-dir', kind: 'dir' },
      { name: 'placeholder-file', kind: 'file' },
      { name: 'target', kind: 'dir' },
    ]);
  });
});
