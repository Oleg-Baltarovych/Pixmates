// Release notes for the tag-driven release workflow (M-DIST MD-04, ADR 020 §3/§5, plan criterion 5). Two modes:
// `--check-tag` (fail fast, before the build): the tag's format, tag = package.json version, and a CHANGELOG section
// for it; notes (after `pnpm dist` + SHA256SUMS.txt): that CHANGELOG section + a SHA-256 table of the two user
// downloads, written to a file. Exit 0 ok, 1 a release error, 2 a usage error (tools/lib/cli.ts conventions).
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseCli, UsageError, wantsHelp } from './cli.ts';

/** The env var the workflow passes the tag in (`github.ref_name` reaches `run:` only through `env:`, ADR 020 §3). */
export const RELEASE_TAG_ENV = 'TAG';

export const RELEASE_NOTES_USAGE =
  'Usage: node tools/release-notes.ts --check-tag [--tag=<vX.Y.Z[-rc.N]>]\n' +
  '       node tools/release-notes.ts --sums=<SHA256SUMS.txt> --out=<notes.md>\n\n' +
  `  --check-tag   the tag (--tag, else $${RELEASE_TAG_ENV}) is vX.Y.Z or vX.Y.Z-rc.N, X.Y.Z = package.json version,\n` +
  '                and CHANGELOG.md has a "## [X.Y.Z] - YYYY-MM-DD" section\n' +
  '  --sums=<p>    sha256sum-format file with exactly the installer and the zip of the package.json version\n' +
  '  --out=<p>     where the notes go: that CHANGELOG section, then a SHA-256 table (UTF-8, LF)\n' +
  'Exit 0 ok, 1 a release error (tag, version, CHANGELOG, sums), 2 a usage error. Values use the = form only.';

/** A release input is wrong (tag, version, CHANGELOG, sums): exit 1. */
export class ReleaseError extends Error {
  override readonly name = 'ReleaseError';
}

/** Longest piece of an input echoed into an error. */
const ECHO_MAX = 64;
const shown = (value: string): string => JSON.stringify(value.slice(0, ECHO_MAX));

/** Plan § Release workflow: `^v\d+\.\d+\.\d+(-rc\.\d+)?$`. */
const TAG = /^v(\d+\.\d+\.\d+)(-rc\.\d+)?$/;

export interface CheckedTag {
  /** The package.json version the tag releases (an rc tag rehearses the same version). */
  readonly version: string;
  /** `-rc.N` tag → GitHub pre-release. */
  readonly prerelease: boolean;
}

/** The tag's format, and its X.Y.Z = the package.json version (an `-rc.N` suffix lives on the tag only). */
export function checkTag(tag: string, packageVersion: string): CheckedTag {
  const match = TAG.exec(tag);
  const version = match?.[1];
  if (match === null || version === undefined) {
    throw new ReleaseError(`tag ${shown(tag)} has the wrong format: needs vX.Y.Z or vX.Y.Z-rc.N`);
  }
  if (version !== packageVersion) {
    throw new ReleaseError(`tag ${tag} does not match the package.json version ${shown(packageVersion)}`);
  }
  return { version, prerelease: match[2] !== undefined };
}

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The body of `## [<version>] - YYYY-MM-DD` (Keep a Changelog), trimmed: up to the next `## ` heading or the link
 * reference definitions at the end. Missing, undated, duplicated or empty → ReleaseError.
 */
export function changelogSection(changelog: string, version: string): string {
  const lines = changelog.split(/\r?\n/);
  const heading = new RegExp(`^## \\[${escapeRegex(version)}\\] - \\d{4}-\\d{2}-\\d{2}\\s*$`);
  const starts = lines.flatMap((line, index) => (heading.test(line) ? [index] : []));
  const start = starts[0];
  if (start === undefined) {
    throw new ReleaseError(`CHANGELOG.md has no "## [${version}] - YYYY-MM-DD" section`);
  }
  if (starts.length > 1) throw new ReleaseError(`CHANGELOG.md has more than one [${version}] section`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith('## ') || /^\[[^\]]+\]:\s/.test(line));
  const body = (end === -1 ? rest : rest.slice(0, end)).join('\n').trim();
  if (body === '') throw new ReleaseError(`CHANGELOG.md section [${version}] is empty`);
  return body;
}

/**
 * The user downloads of a version, in table order, as electron-builder.yml names them (`nsis.artifactName`,
 * `win.artifactName`; the test checks the two stay in step). The `.blockmap` is not a download (M6 auto-update).
 */
export function artifactNames(version: string): readonly [installer: string, zip: string] {
  return [`Pixmates-Setup-${version}.exe`, `Pixmates-${version}-win-x64.zip`];
}

export interface ArtifactHash {
  readonly name: string;
  readonly sha256: string;
}

/** `sha256sum` output line: lower-case hex, then a space and ` ` (text) or `*` (binary), then the name. */
const SUM_LINE = /^([0-9a-f]{64}) [ *](\S.*)$/;

/** SHA256SUMS.txt → one hash per named artifact, in `names` order; any other, missing or repeated file → ReleaseError. */
export function parseSums(text: string, names: readonly string[]): readonly ArtifactHash[] {
  const found = new Map<string, string>();
  text.split(/\r?\n/).forEach((line, index) => {
    if (line === '') return;
    const match = SUM_LINE.exec(line);
    const [, sha256, name] = match ?? [];
    if (sha256 === undefined || name === undefined) {
      throw new ReleaseError(`SHA256SUMS line ${String(index + 1)} is not "<64 lower-case hex>  <file>"`);
    }
    if (!names.includes(name))
      throw new ReleaseError(`SHA256SUMS lists ${shown(name)}, which is not a release download`);
    if (found.has(name)) throw new ReleaseError(`SHA256SUMS lists ${name} twice`);
    found.set(name, sha256);
  });
  return names.map((name) => {
    const sha256 = found.get(name);
    if (sha256 === undefined) throw new ReleaseError(`SHA256SUMS has no line for ${name}`);
    return { name, sha256 };
  });
}

/** The release notes: the CHANGELOG section, then the SHA-256 table (ADR 020 §5). LF, one final newline. */
export function renderNotes(section: string, hashes: readonly ArtifactHash[]): string {
  return [
    section,
    '',
    '## SHA-256',
    '',
    '| File | SHA-256 |',
    '| --- | --- |',
    ...hashes.map(({ name, sha256 }) => `| \`${name}\` | \`${sha256}\` |`),
    '',
  ].join('\n');
}

export interface ReleaseIo {
  readonly log: (line: string) => void;
  readonly error: (line: string) => void;
}

const OPTIONS = {
  'check-tag': { type: 'boolean' },
  tag: { type: 'string' },
  sums: { type: 'string' },
  out: { type: 'string' },
} as const;

type Mode =
  | { readonly kind: 'help' }
  | { readonly kind: 'check-tag'; readonly tag: string }
  | { readonly kind: 'notes'; readonly sums: string; readonly out: string };

function parseMode(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): Mode {
  const parsed = parseCli({ usage: RELEASE_NOTES_USAGE, options: OPTIONS }, argv);
  if (wantsHelp(parsed)) return { kind: 'help' };
  const { tag, sums, out } = parsed.values;
  if (parsed.values['check-tag'] === true) {
    if (sums !== undefined || out !== undefined) throw new UsageError('--check-tag takes no --sums / --out');
    const value = tag ?? env[RELEASE_TAG_ENV];
    if (value === undefined || value === '')
      throw new UsageError(`--check-tag needs --tag=<tag> or $${RELEASE_TAG_ENV}`);
    return { kind: 'check-tag', tag: value };
  }
  if (tag !== undefined) throw new UsageError('--tag goes with --check-tag only');
  if (sums === undefined || out === undefined) throw new UsageError('needs --check-tag, or both --sums and --out');
  return { kind: 'notes', sums, out };
}

function readText(path: string, label: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    throw new ReleaseError(`cannot read ${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function packageVersion(root: string): string {
  const pkg: unknown = JSON.parse(readText(resolve(root, 'package.json'), 'package.json'));
  const version = typeof pkg === 'object' && pkg !== null && 'version' in pkg ? pkg.version : undefined;
  if (typeof version !== 'string') throw new ReleaseError('package.json has no version');
  return version;
}

/**
 * The whole tool: package.json + CHANGELOG.md from `root`, relative `--sums` / `--out` against `cwd`; returns the exit
 * code, prints through `io`. Notes are written only when every input checks out.
 */
export function runReleaseNotes(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  { root, cwd }: { readonly root: string; readonly cwd: string },
  io: ReleaseIo,
): number {
  try {
    const mode = parseMode(argv, env);
    if (mode.kind === 'help') {
      io.log(RELEASE_NOTES_USAGE);
      return 0;
    }
    const version = packageVersion(root);
    const changelog = readText(resolve(root, 'CHANGELOG.md'), 'CHANGELOG.md');
    if (mode.kind === 'check-tag') {
      const checked = checkTag(mode.tag, version);
      changelogSection(changelog, checked.version);
      io.log(
        `release-notes: ${mode.tag} = package.json ${version}${checked.prerelease ? ' (pre-release)' : ''}, CHANGELOG section found`,
      );
      return 0;
    }
    const section = changelogSection(changelog, version);
    const hashes = parseSums(readText(resolve(cwd, mode.sums), mode.sums), artifactNames(version));
    writeFileSync(resolve(cwd, mode.out), renderNotes(section, hashes), 'utf8');
    io.log(`release-notes: wrote ${mode.out} for ${version} (${String(hashes.length)} files)`);
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      io.error(`error: ${error.message}\n\n${RELEASE_NOTES_USAGE}`);
      return 2;
    }
    if (error instanceof ReleaseError || error instanceof SyntaxError) {
      io.error(`release-notes: ${error.message}`);
      return 1;
    }
    throw error;
  }
}
