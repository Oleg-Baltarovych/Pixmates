// Privileged `app://` scheme for the renderer pages (review fix B1, rules/security.md). Pages load from
// `app://renderer/<role>/index.html` instead of `file://`, so the GrantFileProtocolExtraPrivileges fuse is off and
// a page can only ever read files inside out/renderer.
import { lstat, open, realpath } from 'node:fs/promises';
import { extname, isAbsolute, join, normalize, relative } from 'node:path';
import { APP_CSP_HEADER } from '../../shared/csp.ts';
import { PACK_ID } from '../../shared/pack.ts';

export const APP_SCHEME = 'app';
export const APP_HOST = 'renderer';
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;
/** Read-only host for character atlases (plan M-ART MA-10): `app://characters/<id>/sprites/<file>.png`. */
export const CHARACTERS_HOST = 'characters';
/** Read-only host for the FX marks atlas (plan M1-24): exactly `app://fx/sprites/fx.png`, never `app://characters/fx`. */
export const FX_HOST = 'fx';

/** Registered before ready: standard (origin, relative URLs, CSP 'self'), secure context, fetch for module scripts. */
export const APP_SCHEME_PRIVILEGES = {
  scheme: APP_SCHEME,
  // corsEnabled: the stage page (app://renderer, or the dev server) fetches atlases from app://characters, a
  // different origin; responses carry Access-Control-Allow-Origin only for the allowed page origins.
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
} as const;

/** The types the renderer build emits; anything else is not served. */
const MIME: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
};

const SAFE_SEGMENT = /^[A-Za-z0-9_-](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?$/;
const DOS_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

export interface ResolvedFile {
  readonly path: string;
  readonly mime: string;
}

const inside = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
};

/**
 * The decoded path segments of an `app://<host>/...` URL, or undefined: another scheme or host, a query or hash when
 * `bare`, bad percent-encoding, NUL, `\`, a `..` segment (also when encoded) or a DOS device name in any segment.
 */
function pathSegments(rawUrl: string, host: string, bare: boolean): string[] | undefined {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== `${APP_SCHEME}:` || url.host !== host) return undefined;
  if (bare && (url.search !== '' || url.hash !== '')) return undefined;
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return undefined;
  }
  if (pathname.includes('\0') || pathname.includes('\\') || pathname.split('/').includes('..')) return undefined;
  const segments = pathname.split('/').slice(1);
  return segments.some((s) => DOS_DEVICE.test(s)) ? undefined : segments;
}

/** Maps an `app://renderer/...` URL to a file inside `root`, or undefined (wrong origin, traversal, unknown type). */
export function resolveAppFile(rawUrl: string, root: string): ResolvedFile | undefined {
  const segments = pathSegments(rawUrl, APP_HOST, false);
  // Every segment is a plain build-output name: no `:` (NTFS streams), no trailing dot/space.
  if (segments === undefined || segments.some((s) => !SAFE_SEGMENT.test(s))) return undefined;
  const file = normalize(join(root, ...segments));
  if (!inside(root, file)) return undefined;
  const mime = MIME[extname(file).toLowerCase()];
  return mime === undefined ? undefined : { path: file, mime };
}

const CHARACTER_FILE = /^[a-z0-9_-]{1,64}\.(?:png|webp)$/;
const CHARACTER_MIME: Readonly<Record<string, string>> = { '.png': 'image/png', '.webp': 'image/webp' };
/** No built-in atlas comes near this (≤ 2048² PNG); anything larger is not served. */
export const CHARACTER_FILE_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Maps `app://characters/<id>/sprites/<file>.png|webp` to a file inside `root`, or undefined: exactly three
 * segments, a known pack id, a plain image name, no traversal / NTFS streams / DOS devices, containment-checked.
 */
export function resolveCharacterFile(
  rawUrl: string,
  root: string,
  known: (id: string, file: string) => boolean,
): ResolvedFile | undefined {
  const segments = pathSegments(rawUrl, CHARACTERS_HOST, true);
  if (segments === undefined) return undefined;
  const [id, dir, file] = segments;
  if (segments.length !== 3 || id === undefined || dir !== 'sprites' || file === undefined) return undefined;
  if (!PACK_ID.test(id) || !CHARACTER_FILE.test(file) || !known(id, file)) return undefined;
  const path = normalize(join(root, id, dir, file));
  if (!inside(root, path)) return undefined;
  const mime = CHARACTER_MIME[extname(path).toLowerCase()];
  return mime === undefined ? undefined : { path, mime };
}

/** The only file the FX host serves (exact allow-list, path relative to the FX root) and its fixed type. */
const FX_FILES: ReadonlyMap<string, string> = new Map([['sprites/fx.png', 'image/png']]);
/** The built FX atlas is ~1 KB (a strip of small marks); anything larger is not served. */
export const FX_FILE_MAX_BYTES = 1024 * 1024;

/** Maps exactly `app://fx/sprites/fx.png` (no query/hash) to the file inside the FX `root`, or undefined. */
export function resolveFxFile(rawUrl: string, root: string): ResolvedFile | undefined {
  const segments = pathSegments(rawUrl, FX_HOST, true);
  const mime = segments && FX_FILES.get(segments.join('/'));
  if (segments === undefined || mime === undefined) return undefined;
  const path = normalize(join(root, ...segments));
  return inside(root, path) ? { path, mime } : undefined;
}

export interface CharacterHost {
  /** resources/characters (M5 adds userData/characters). */
  readonly root: string;
  /** Only the registered atlas of a pack the registry validated is served (`file` = name inside `sprites/`). */
  readonly known: (id: string, file: string) => boolean;
  /** Page origins that may read the atlases (CORS): app://renderer, plus the dev server when unpackaged. */
  readonly allowedOrigins: readonly string[];
}

export interface FxHost {
  /** process.resourcesPath/fx packaged, resources/fx unpackaged; never userData. */
  readonly root: string;
  /** Page origins that may read the atlas (CORS), as for {@link CharacterHost}. */
  readonly allowedOrigins: readonly string[];
}

/** A read-only image host: GET only, resolved + containment-checked file, CORS echoes an allowed origin (never `*`). */
async function serveImage(
  request: Request,
  host: { readonly root: string; readonly allowedOrigins: readonly string[] },
  resolve: (url: string) => ResolvedFile | undefined,
  maxBytes: number,
): Promise<Response> {
  if (request.method !== 'GET') return new Response(null, { status: 405 });
  const file = resolve(request.url);
  if (!file) return new Response(null, { status: 404 });
  const origin = request.headers.get('origin');
  const headers: Record<string, string> = {
    'content-type': file.mime,
    'x-content-type-options': 'nosniff',
    vary: 'Origin',
  };
  if (origin !== null && host.allowedOrigins.includes(origin)) headers['access-control-allow-origin'] = origin;
  const bytes = await readContainedFile(host.root, file.path, maxBytes);
  return bytes === undefined ? new Response(null, { status: 404 }) : new Response(bytes, { headers });
}

/** Renderer build files are small; anything larger is not served. */
export const RENDERER_FILE_MAX_BYTES = 32 * 1024 * 1024;

/**
 * Reads `path` only if it is a regular file (not a symlink) whose real path (junctions and links on any segment
 * resolved) is still inside the real `root`, and no larger than `maxBytes`. The size is checked on the open handle
 * and the bytes are read from that same handle, so a swap between the check and the read cannot change the file.
 */
export async function readContainedFile(
  root: string,
  path: string,
  maxBytes: number,
): Promise<Buffer<ArrayBuffer> | undefined> {
  try {
    if ((await lstat(path)).isSymbolicLink()) return undefined;
    const [realRoot, real] = await Promise.all([realpath(root), realpath(path)]);
    if (!inside(realRoot, real)) return undefined;
    const handle = await open(real, 'r');
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > maxBytes) return undefined;
      const bytes = Buffer.alloc(info.size);
      const { bytesRead } = await handle.read(bytes, 0, info.size, 0);
      return bytesRead === info.size ? bytes : undefined;
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

/** Structural slice of `Protocol`. */
export interface ProtocolLike {
  handle(scheme: string, handler: (request: Request) => Promise<Response>): void;
}

export interface AppHosts {
  readonly characters?: CharacterHost;
  readonly fx?: FxHost;
}

/** Responses that are documents (script, policy) also carry the CSP as a header (M0 security review L2). */
const POLICY_EXTENSIONS: ReadonlySet<string> = new Set(['.html', '.svg']);

/** `root` = out/renderer (`app://renderer`); each image host answers only when given. */
export function handleAppProtocol(protocol: ProtocolLike, root: string, hosts: AppHosts = {}): void {
  const { characters, fx } = hosts;
  protocol.handle(APP_SCHEME, async (request) => {
    const { url } = request;
    if (characters && url.startsWith(`${APP_SCHEME}://${CHARACTERS_HOST}/`)) {
      const resolve = (u: string) => resolveCharacterFile(u, characters.root, characters.known);
      return serveImage(request, characters, resolve, CHARACTER_FILE_MAX_BYTES);
    }
    if (fx && url.startsWith(`${APP_SCHEME}://${FX_HOST}/`)) {
      return serveImage(request, fx, (u) => resolveFxFile(u, fx.root), FX_FILE_MAX_BYTES);
    }
    const file = resolveAppFile(url, root);
    if (!file) return new Response(null, { status: 404 });
    const bytes = await readContainedFile(root, file.path, RENDERER_FILE_MAX_BYTES);
    if (bytes === undefined) return new Response(null, { status: 404 });
    const headers: Record<string, string> = { 'content-type': file.mime, 'x-content-type-options': 'nosniff' };
    if (POLICY_EXTENSIONS.has(extname(file.path).toLowerCase())) headers['content-security-policy'] = APP_CSP_HEADER;
    return new Response(bytes, { headers });
  });
}
