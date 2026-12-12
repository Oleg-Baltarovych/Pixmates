// M-DIST MD-04 (plan criterion 5): `tools/release-notes.ts` — the tag check (format + = package.json version), the
// CHANGELOG section, the hash table from SHA256SUMS.txt, deterministic notes, and the CLI's exit codes (0 / 1 / 2).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import {
  artifactNames,
  changelogSection,
  checkTag,
  parseSums,
  ReleaseError,
  renderNotes,
  runReleaseNotes,
} from '../../../tools/lib/release-notes.ts';

const HEX_A = 'a'.repeat(64);
const HEX_B = '0123456789abcdef'.repeat(4);

const CHANGELOG = [
  '# Changelog',
  '',
  'All notable changes to this project are documented in this file.',
  '',
  '## [Unreleased]',
  '',
  '### Added',
  '',
  '- Something not released yet.',
  '',
  '## [0.2.0] - 2027-01-15',
  '',
  '### Fixed',
  '',
  '- The second release.',
  '',
  '## [0.1.0] - 2026-12-20',
  '',
  'First public release.',
  '',
  '### Added',
  '',
  '- A desktop companion.',
  '',
  '[Unreleased]: https://example.invalid/compare/v0.2.0...HEAD',
  '[0.2.0]: https://example.invalid/compare/v0.1.0...v0.2.0',
  '[0.1.0]: https://example.invalid/releases/tag/v0.1.0',
  '',
].join('\n');

describe('checkTag', () => {
  it('accepts vX.Y.Z equal to the package.json version', () => {
    expect(checkTag('v0.1.0', '0.1.0')).toEqual({ version: '0.1.0', prerelease: false });
    expect(checkTag('v12.30.4', '12.30.4')).toEqual({ version: '12.30.4', prerelease: false });
  });

  it('takes vX.Y.Z-rc.N as a pre-release of the X.Y.Z package version', () => {
    expect(checkTag('v0.1.0-rc.1', '0.1.0')).toEqual({ version: '0.1.0', prerelease: true });
    expect(checkTag('v0.1.0-rc.12', '0.1.0')).toEqual({ version: '0.1.0', prerelease: true });
  });

  it.each([
    '0.1.0',
    'v0.1',
    'v0.1.0.0',
    'v0.1.0-beta.1',
    'v0.1.0-rc',
    'v0.1.0-rc.1a',
    'V0.1.0',
    'v0.1.0 ',
    ' v0.1.0',
    'v0.1.0\n',
    'refs/tags/v0.1.0',
    '',
  ])('rejects the tag %j by its format', (tag) => {
    expect(() => checkTag(tag, '0.1.0')).toThrow(ReleaseError);
    expect(() => checkTag(tag, '0.1.0')).toThrow(/format/);
  });

  it('rejects a tag that differs from the package.json version, naming both', () => {
    expect(() => checkTag('v0.2.0', '0.1.0')).toThrow(ReleaseError);
    expect(() => checkTag('v0.2.0', '0.1.0')).toThrow(/v0\.2\.0.*0\.1\.0/);
    expect(() => checkTag('v0.1.0-rc.1', '0.1.1')).toThrow(ReleaseError);
    // The package version itself is never a pre-release: the rc suffix lives on the tag only.
    expect(() => checkTag('v0.1.0-rc.1', '0.1.0-rc.1')).toThrow(ReleaseError);
  });
});

describe('changelogSection', () => {
  it('returns the body of the version section, without its heading, the next section or the link references', () => {
    expect(changelogSection(CHANGELOG, '0.1.0')).toBe('First public release.\n\n### Added\n\n- A desktop companion.');
    expect(changelogSection(CHANGELOG, '0.2.0')).toBe('### Fixed\n\n- The second release.');
  });

  it('reads a CRLF file the same way', () => {
    expect(changelogSection(CHANGELOG.replace(/\n/g, '\r\n'), '0.1.0')).toBe(changelogSection(CHANGELOG, '0.1.0'));
  });

  it('fails when the version has no section, naming the version', () => {
    expect(() => changelogSection(CHANGELOG, '0.3.0')).toThrow(ReleaseError);
    expect(() => changelogSection(CHANGELOG, '0.3.0')).toThrow(/\[0\.3\.0\]/);
    // [Unreleased] is not a release section, and a version is matched literally (no regex dots, no prefixes).
    expect(() => changelogSection('## [Unreleased]\n\n- x\n', '0.1.0')).toThrow(ReleaseError);
    expect(() => changelogSection('## [0x1y0] - 2026-12-20\n\n- x\n', '0.1.0')).toThrow(ReleaseError);
    expect(() => changelogSection('## [0.1.0-rc.1] - 2026-12-20\n\n- x\n', '0.1.0')).toThrow(ReleaseError);
    expect(() => changelogSection('## [10.1.0] - 2026-12-20\n\n- x\n', '0.1.0')).toThrow(ReleaseError);
  });

  it('fails on a section without a date or with an empty body', () => {
    expect(() => changelogSection('## [0.1.0]\n\n- x\n', '0.1.0')).toThrow(ReleaseError);
    expect(() => changelogSection('## [0.1.0] - 2026-12-20\n\n## [0.0.9] - 2026-12-01\n\n- x\n', '0.1.0')).toThrow(
      /empty/,
    );
  });

  it('fails when the version has two sections', () => {
    const twice = '## [0.1.0] - 2026-12-20\n\n- a\n\n## [0.1.0] - 2026-12-21\n\n- b\n';
    expect(() => changelogSection(twice, '0.1.0')).toThrow(ReleaseError);
  });
});

describe('artifactNames', () => {
  it('names the installer and the zip exactly as electron-builder.yml does', () => {
    const config = parse(readFileSync(join(import.meta.dirname, '../../../electron-builder.yml'), 'utf8')) as {
      productName: string;
      win: { artifactName: string };
      nsis: { artifactName: string };
    };
    const expand = (template: string, ext: string): string =>
      template
        .replace('${productName}', config.productName)
        .replace('${version}', '0.1.0')
        .replace('${arch}', 'x64')
        .replace('${ext}', ext);
    expect(artifactNames('0.1.0')).toEqual([
      expand(config.nsis.artifactName, 'exe'),
      expand(config.win.artifactName, 'zip'),
    ]);
    expect(artifactNames('0.1.0')).toEqual(['Pixmates-Setup-0.1.0.exe', 'Pixmates-0.1.0-win-x64.zip']);
  });
});

describe('parseSums', () => {
  const names = artifactNames('0.1.0');
  const sums = `${HEX_B}  Pixmates-0.1.0-win-x64.zip\n${HEX_A}  Pixmates-Setup-0.1.0.exe\n`;

  it('returns one hash per artifact, in the artifact order whatever the file order', () => {
    expect(parseSums(sums, names)).toEqual([
      { name: 'Pixmates-Setup-0.1.0.exe', sha256: HEX_A },
      { name: 'Pixmates-0.1.0-win-x64.zip', sha256: HEX_B },
    ]);
  });

  it('accepts CRLF, no final newline and the sha256sum binary marker', () => {
    const crlf = `${HEX_A} *Pixmates-Setup-0.1.0.exe\r\n${HEX_B}  Pixmates-0.1.0-win-x64.zip`;
    expect(parseSums(crlf, names)).toEqual(parseSums(sums, names));
  });

  it.each([
    ['a missing artifact', `${HEX_A}  Pixmates-Setup-0.1.0.exe\n`, /Pixmates-0\.1\.0-win-x64\.zip/],
    [
      'an extra file (the blockmap is not a download)',
      `${sums}${HEX_A}  Pixmates-Setup-0.1.0.exe.blockmap\n`,
      /blockmap/,
    ],
    ['a duplicate', `${sums}${HEX_A}  Pixmates-Setup-0.1.0.exe\n`, /twice/],
    ['upper-case hex', sums.replace(HEX_A, HEX_A.toUpperCase()), /line 2/],
    ['a short hash', sums.replace(HEX_A, HEX_A.slice(1)), /line 2/],
    ['one space only', sums.replace(`${HEX_A}  `, `${HEX_A} `), /line 2/],
    ['an empty file', '', /Pixmates-Setup/],
  ])('fails on %s', (_label, text, message) => {
    expect(() => parseSums(text, names)).toThrow(ReleaseError);
    expect(() => parseSums(text, names)).toThrow(message);
  });
});

describe('renderNotes', () => {
  const hashes = [
    { name: 'Pixmates-Setup-0.1.0.exe', sha256: HEX_A },
    { name: 'Pixmates-0.1.0-win-x64.zip', sha256: HEX_B },
  ] as const;

  it('is the CHANGELOG section, then the SHA-256 table, LF only with one final newline', () => {
    expect(renderNotes('First public release.\n\n- A desktop companion.', hashes)).toBe(
      [
        'First public release.',
        '',
        '- A desktop companion.',
        '',
        '## SHA-256',
        '',
        '| File | SHA-256 |',
        '| --- | --- |',
        `| \`Pixmates-Setup-0.1.0.exe\` | \`${HEX_A}\` |`,
        `| \`Pixmates-0.1.0-win-x64.zip\` | \`${HEX_B}\` |`,
        '',
      ].join('\n'),
    );
  });

  it('is deterministic: the same inputs give the same bytes', () => {
    const section = changelogSection(CHANGELOG, '0.1.0');
    expect(renderNotes(section, hashes)).toBe(renderNotes(section, [...hashes]));
  });
});

describe('runReleaseNotes (CLI)', () => {
  let root: string;
  let out: string[];
  let err: string[];
  const io = {
    log: (line: string) => out.push(line),
    error: (line: string) => err.push(line),
  };
  const write = (name: string, text: string): void => {
    writeFileSync(join(root, name), text);
  };
  const run = (argv: readonly string[], env: Record<string, string> = {}): number =>
    runReleaseNotes(argv, env, { root, cwd: root }, io);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pixmates-release-notes-'));
    out = [];
    err = [];
    write('package.json', JSON.stringify({ name: 'pixmates', version: '0.1.0' }));
    write('CHANGELOG.md', CHANGELOG);
    write('SHA256SUMS.txt', `${HEX_A}  Pixmates-Setup-0.1.0.exe\n${HEX_B}  Pixmates-0.1.0-win-x64.zip\n`);
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('--check-tag: 0 for a matching tag from $TAG or --tag, with a CHANGELOG section', () => {
    expect(run(['--check-tag'], { TAG: 'v0.1.0' })).toBe(0);
    expect(run(['--check-tag', '--tag=v0.1.0-rc.1'])).toBe(0);
    expect(out.join('\n')).toMatch(/pre-release/);
    expect(err).toEqual([]);
  });

  it('--check-tag: 1 for a version mismatch or a bad tag', () => {
    expect(run(['--check-tag'], { TAG: 'v0.2.0' })).toBe(1);
    expect(run(['--check-tag'], { TAG: 'v0.1.0-beta.1' })).toBe(1);
    expect(err.join('\n')).toMatch(/v0\.2\.0/);
  });

  it('--check-tag: 1 when CHANGELOG.md has no section for the version (or no file)', () => {
    write('package.json', JSON.stringify({ version: '0.3.0' }));
    expect(run(['--check-tag'], { TAG: 'v0.3.0' })).toBe(1);
    expect(err.join('\n')).toMatch(/\[0\.3\.0\]/);
    rmSync(join(root, 'CHANGELOG.md'));
    write('package.json', JSON.stringify({ version: '0.1.0' }));
    expect(run(['--check-tag'], { TAG: 'v0.1.0' })).toBe(1);
  });

  it('notes: writes the CHANGELOG section + hash table to --out, 0', () => {
    expect(run(['--sums=SHA256SUMS.txt', '--out=notes.md'])).toBe(0);
    const notes = readFileSync(join(root, 'notes.md'), 'utf8');
    expect(notes).toBe(
      renderNotes(changelogSection(CHANGELOG, '0.1.0'), [
        { name: 'Pixmates-Setup-0.1.0.exe', sha256: HEX_A },
        { name: 'Pixmates-0.1.0-win-x64.zip', sha256: HEX_B },
      ]),
    );
    // Deterministic: a second run writes the same bytes.
    expect(run(['--sums=SHA256SUMS.txt', '--out=notes.md'])).toBe(0);
    expect(readFileSync(join(root, 'notes.md'), 'utf8')).toBe(notes);
  });

  it('notes: 1 on a bad SHA256SUMS.txt or a missing section, and writes nothing', () => {
    write('SHA256SUMS.txt', `${HEX_A}  Pixmates-Setup-0.1.0.exe\n`);
    expect(run(['--sums=SHA256SUMS.txt', '--out=notes.md'])).toBe(1);
    write('SHA256SUMS.txt', `${HEX_A}  Pixmates-Setup-0.3.0.exe\n${HEX_B}  Pixmates-0.3.0-win-x64.zip\n`);
    write('package.json', JSON.stringify({ version: '0.3.0' }));
    expect(run(['--sums=SHA256SUMS.txt', '--out=notes.md'])).toBe(1);
    expect(() => readFileSync(join(root, 'notes.md'))).toThrow();
  });

  it.each([
    ['no mode', []],
    ['--check-tag without a tag', ['--check-tag']],
    ['an unknown flag', ['--check-tag', '--tga=v0.1.0']],
    ['a stray argument', ['--check-tag', 'v0.1.0']],
    ['notes without --out', ['--sums=SHA256SUMS.txt']],
    ['notes without --sums', ['--out=notes.md']],
    ['--check-tag with notes flags', ['--check-tag', '--tag=v0.1.0', '--sums=SHA256SUMS.txt', '--out=notes.md']],
    ['--tag without --check-tag', ['--tag=v0.1.0', '--sums=SHA256SUMS.txt', '--out=notes.md']],
  ])('2 on a usage error: %s', (_label, argv) => {
    expect(run(argv)).toBe(2);
    expect(err.join('\n')).toMatch(/Usage: node tools\/release-notes\.ts/);
  });

  it('--help prints the usage, 0', () => {
    expect(run(['--help'])).toBe(0);
    expect(out.join('\n')).toMatch(/Usage: node tools\/release-notes\.ts/);
  });
});

describe('CHANGELOG.md', () => {
  const text = readFileSync(join(import.meta.dirname, '../../../CHANGELOG.md'), 'utf8');

  it('follows Keep a Changelog: an [Unreleased] section and dated SemVer release headings only', () => {
    const headings = text.split(/\r?\n/).filter((line) => line.startsWith('## '));
    expect(headings[0]).toBe('## [Unreleased]');
    for (const heading of headings.slice(1)) expect(heading).toMatch(/^## \[\d+\.\d+\.\d+\] - \d{4}-\d{2}-\d{2}$/);
  });
});
