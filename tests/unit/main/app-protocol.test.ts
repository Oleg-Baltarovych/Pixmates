import { mkdirSync, mkdtempSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { describe, expect, it, type TestContext } from 'vitest';
import {
  FX_FILE_MAX_BYTES,
  handleAppProtocol,
  resolveAppFile,
  resolveFxFile,
} from '../../../src/main/windows/app-protocol.ts';
import { FONT_MIME, FX_ATLAS_URL, FX_HOST } from '../../../src/shared/app-scheme.ts';
import { APP_CSP_HEADER, PROD_CSP } from '../../../src/shared/csp.ts';
import { RESERVED_PACK_IDS } from '../../../src/shared/pack.ts';

const root = join('C:', 'app', 'out', 'renderer');

describe('resolveAppFile', () => {
  it.each([
    'app://renderer/stage/index.html:x.js',
    'app://renderer/assets/CON.js',
    'app://renderer/assets/nul.html',
    'app://renderer/assets/com1.js',
    'app://renderer/assets/a.js.',
    'app://renderer/assets%20/a.js',
    'app://renderer/assets/a%20.js',
    'app://renderer/assets//a.js',
    'app://renderer/.hidden/a.js',
  ])('rejects Windows-special or malformed segment %s', (url) => {
    expect(resolveAppFile(url, root)).toBeUndefined();
  });

  it('still serves real Vite asset names', () => {
    expect(resolveAppFile('app://renderer/assets/RenderTargetSystem-Cs9I6YND.js', root)?.mime).toBe(
      'text/javascript; charset=utf-8',
    );
    expect(resolveAppFile('app://renderer/assets/getTexelRangeRects-unDlTdp4.js', root)).toBeDefined();
  });
  it('serves files inside the renderer root with their MIME type', () => {
    expect(resolveAppFile('app://renderer/stage/index.html', root)).toEqual({
      path: join(root, 'stage', 'index.html'),
      mime: 'text/html; charset=utf-8',
    });
    expect(resolveAppFile('app://renderer/assets/main-abc.js?v=1#x', root)?.mime).toBe(
      'text/javascript; charset=utf-8',
    );
    expect(resolveAppFile('app://renderer/assets/a.css', root)?.path).toBe(join(root, 'assets', 'a.css'));
  });

  it.each([
    'app://renderer/../main/index.js',
    'app://renderer/%2e%2e/main/index.js',
    'app://renderer/stage/%2E%2E/%2E%2E/main/index.js',
  ])('dot segments in %s never escape the renderer root', (url) => {
    const file = resolveAppFile(url, root);
    // The URL parser folds dot segments at the root, so these land inside out/renderer (a 404), never in out/main.
    expect(file === undefined || file.path.startsWith(root + sep)).toBe(true);
    expect(file?.path).not.toBe(join(root, '..', 'main', 'index.js'));
  });

  it.each([
    'app://renderer/stage/..%2F..%2Fmain%2Findex.js',
    'app://renderer/..%5C..%5Cmain%5Cindex.js',
    'app://renderer/stage%5Cindex.html',
    'app://renderer/a%00.html',
    'app://renderer/%E0%A4%A',
    'app://renderer/',
    'app://renderer/stage/',
    'app://other/stage/index.html',
    'file:///C:/app/out/renderer/stage/index.html',
    'app://renderer/stage/secret.exe',
    'app://renderer/stage/noext',
    'not a url',
  ])('rejects %s', (url) => {
    expect(resolveAppFile(url, root)).toBeUndefined();
  });
});
it('serves exactly the shared font list with its MIME types (M1-24, D-26)', () => {
  expect(FONT_MIME).toEqual({ '.woff2': 'font/woff2', '.ttf': 'font/ttf' });
  for (const [ext, mime] of Object.entries(FONT_MIME)) {
    expect(resolveAppFile(`app://renderer/assets/rubik-abc${ext}`, root)?.mime, ext).toBe(mime);
  }
  expect(resolveAppFile('app://renderer/assets/rubik-abc.woff', root)).toBeUndefined();
  expect(resolveAppFile('app://renderer/assets/rubik-abc.otf', root)).toBeUndefined();
});

/**
 * A directory junction (no admin rights needed on Windows). Failing to make one on Windows fails the test; elsewhere
 * (no junctions) the test is skipped, so a containment test never passes without having run.
 */
function link(ctx: TestContext, target: string, path: string): void {
  try {
    symlinkSync(target, path, 'junction');
  } catch (error) {
    if (process.platform === 'win32') throw error;
    ctx.skip();
  }
}

type Handler = (r: Request) => Promise<Response>;

/** A temp layout: renderer/, characters/, fx/ (the real atlas name) and outside/ (what nothing may serve). */
function layout() {
  const base = mkdtempSync(join(tmpdir(), 'pixmates-protocol-'));
  const dirs = {
    renderer: join(base, 'renderer'),
    characters: join(base, 'characters'),
    fx: join(base, 'fx'),
    outside: join(base, 'outside'),
  };
  for (const dir of [join(dirs.renderer, 'stage'), join(dirs.fx, 'sprites'), join(dirs.outside, 'sprites')]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(dirs.renderer, 'stage', 'index.html'), '<!doctype html>');
  writeFileSync(join(dirs.renderer, 'stage', 'icon.svg'), '<svg/>');
  writeFileSync(join(dirs.renderer, 'stage', 'main.js'), 'export {};');
  writeFileSync(join(dirs.fx, 'sprites', 'fx.png'), 'FX-ROOT');
  writeFileSync(join(dirs.fx, 'sprites', 'other.png'), 'OTHER');
  writeFileSync(join(dirs.fx, 'manifest.json'), '{}');
  writeFileSync(join(dirs.outside, 'sprites', 'fx.png'), 'OUTSIDE');
  writeFileSync(join(dirs.outside, 'index.html'), 'OUTSIDE');
  // A pack-shaped fx folder inside the characters root: app://characters/fx/... must not serve it either.
  mkdirSync(join(dirs.characters, 'fx', 'sprites'), { recursive: true });
  writeFileSync(join(dirs.characters, 'fx', 'sprites', 'fx.png'), 'CHARACTERS-FX');
  let handler: Handler | undefined;
  handleAppProtocol({ handle: (_s, h) => (handler = h) }, dirs.renderer, {
    // The registry "knows" everything here, so only the host's own rules can refuse.
    characters: {
      root: dirs.characters,
      known: () => true,
      allowedOrigins: ['app://renderer'],
    },
    fx: {
      root: dirs.fx,
      allowedOrigins: ['app://renderer', 'http://localhost:5173'],
    },
  });
  const request = (url: string, init: RequestInit = {}) => {
    if (!handler) throw new Error('handler not registered');
    return handler(new Request(url, init));
  };
  return { dirs, request };
}

describe('resolveFxFile (M1-24 security)', () => {
  const fxRoot = join('C:', 'app', 'resources', 'fx');
  it('maps exactly app://fx/sprites/fx.png to the FX root', () => {
    expect(RESERVED_PACK_IDS).toContain(FX_HOST);
    expect(resolveFxFile(FX_ATLAS_URL, fxRoot)).toEqual({
      path: join(fxRoot, 'sprites', 'fx.png'),
      mime: 'image/png',
    });
  });
  it.each([
    'app://fx/sprites/other.png',
    'app://fx/manifest.json',
    'app://fx/sprites/fx.webp',
    'app://fx/sprites/FX.png',
    'app://fx/sprites/fx.png.',
    'app://fx/sprites/fx.png:x',
    'app://fx/sprites//fx.png',
    'app://fx/sprites/fx.png/',
    'app://fx//sprites/fx.png',
    'app://fx/fx.png',
    'app://fx/',
    'app://fx/sprites/fx.png?v=1',
    'app://fx/sprites/fx.png#x',
    'app://fx/sprites/..%2Fsprites%2Ffx.png',
    'app://fx/x/..%2F..%2Fsprites/fx.png',
    'app://fx/sprites%5Cfx.png',
    'app://fx/sprites/fx%00.png',
    'app://fx/sprites/%E0%A4%A',
    'app://fx/con/fx.png',
    'app://fx/sprites/nul.png',
    'app://characters/fx/sprites/fx.png',
    'app://renderer/sprites/fx.png',
    'app://fx.evil/sprites/fx.png',
    'https://fx/sprites/fx.png',
    'not a url',
  ])('rejects %s', (url) => {
    expect(resolveFxFile(url, fxRoot)).toBeUndefined();
  });
});

describe('app:// handler (M1-24)', () => {
  it('serves the FX atlas as image/png from the FX root, CORS only for allowed origins, never *', async () => {
    const { request } = layout();
    const ok = await request(FX_ATLAS_URL, {
      headers: { origin: 'app://renderer' },
    });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe('FX-ROOT');
    expect(ok.headers.get('content-type')).toBe('image/png');
    expect(ok.headers.get('x-content-type-options')).toBe('nosniff');
    expect(ok.headers.get('access-control-allow-origin')).toBe('app://renderer');
    const dev = await request(FX_ATLAS_URL, {
      headers: { origin: 'http://localhost:5173' },
    });
    expect(dev.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    for (const origin of ['https://evil.example', 'null', '*']) {
      const res = await request(FX_ATLAS_URL, { headers: { origin } });
      expect(res.headers.get('access-control-allow-origin'), origin).toBeNull();
    }
    expect((await request(FX_ATLAS_URL)).headers.get('access-control-allow-origin')).toBeNull();
  });
  it('answers GET only and 404s other files, queries and traversal on the FX host', async () => {
    const { request } = layout();
    for (const method of ['POST', 'PUT', 'DELETE']) {
      expect((await request(FX_ATLAS_URL, { method })).status, method).toBe(405);
    }
    for (const url of [
      'app://fx/sprites/other.png',
      'app://fx/manifest.json',
      `${FX_ATLAS_URL}?v=1`,
      'app://fx/sprites/..%2F..%2Foutside%2Fsprites%2Ffx.png',
      'app://fx/..%5Coutside%5Csprites%5Cfx.png',
    ]) {
      expect((await request(url)).status, url).toBe(404);
    }
  });
  it('never serves app://characters/fx/... from the FX root or from a pack-shaped fx folder', async () => {
    const { request } = layout();
    const res = await request('app://characters/fx/sprites/fx.png', {
      headers: { origin: 'app://renderer' },
    });
    expect(res.status).toBe(404);
    expect(await res.text()).toBe('');
  });
  it('does not read the FX atlas through a junction out of the FX root', async (ctx) => {
    const { dirs, request } = layout();
    const sprites = join(dirs.fx, 'sprites');
    // The junction is made first, beside the real folder, so a failed link leaves the layout whole.
    link(ctx, join(dirs.outside, 'sprites'), join(dirs.fx, 'sprites-link'));
    renameSync(sprites, join(dirs.fx, 'sprites-real'));
    renameSync(join(dirs.fx, 'sprites-link'), sprites);
    expect((await request(FX_ATLAS_URL)).status).toBe(404);
  });
  it('caps the FX atlas size', async () => {
    const { dirs, request } = layout();
    const atlas = join(dirs.fx, 'sprites', 'fx.png');
    writeFileSync(atlas, Buffer.alloc(FX_FILE_MAX_BYTES));
    expect((await request(FX_ATLAS_URL)).status).toBe(200);
    writeFileSync(atlas, Buffer.alloc(FX_FILE_MAX_BYTES + 1));
    expect((await request(FX_ATLAS_URL)).status).toBe(404);
  });
  it('sends the CSP as a response header on every app://renderer response (security review L2)', async () => {
    const { request } = layout();
    expect(APP_CSP_HEADER.startsWith(PROD_CSP)).toBe(true);
    expect(APP_CSP_HEADER).toContain("frame-ancestors 'none'");
    const html = await request('app://renderer/stage/index.html');
    expect(html.status).toBe(200);
    expect(html.headers.get('content-security-policy')).toBe(APP_CSP_HEADER);
    const svg = await request('app://renderer/stage/icon.svg');
    expect(svg.headers.get('content-type')).toBe('image/svg+xml');
    expect(svg.headers.get('content-security-policy')).toBe(APP_CSP_HEADER);
    // Dedicated workers take their CSP from the script response, so scripts carry it too.
    const js = await request('app://renderer/stage/main.js');
    expect(js.status).toBe(200);
    expect(js.headers.get('content-security-policy')).toBe(APP_CSP_HEADER);
  });
  it('answers GET only on app://renderer', async () => {
    const { request } = layout();
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await request('app://renderer/stage/index.html', { method });
      expect(res.status, method).toBe(405);
      expect(await res.text(), method).toBe('');
    }
  });
  it('does not read app://renderer through a junction out of the renderer root (security review L3)', async (ctx) => {
    const { dirs, request } = layout();
    link(ctx, dirs.outside, join(dirs.renderer, 'linked'));
    expect((await request('app://renderer/linked/index.html')).status).toBe(404);
    expect((await request('app://renderer/stage/index.html')).status).toBe(200);
  });
});
