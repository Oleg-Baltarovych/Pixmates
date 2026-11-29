// The privileged `app://` scheme's names (plan M1-24 review): one source for main's routing
// (`windows/app-protocol.ts`), the renderer CSP (`shared/csp.ts`) and the IPC atlas URLs (`shared/ipc.ts`).
// Zod-free and Node-free: the build tooling and every project may import it. A new host joins `RESERVED_PACK_IDS`
// (`shared/pack.ts`) first.

export const APP_SCHEME = 'app';
/** Renderer pages and their build assets: `app://renderer/<role>/index.html`. */
export const APP_HOST = 'renderer';
/** Character atlases (plan M-ART MA-10): `app://characters/<id>/sprites/<file>.png`. */
export const CHARACTERS_HOST = 'characters';
/** The FX marks atlas (plan M1-24): exactly `app://fx/sprites/fx.png`, never `app://characters/fx`. */
export const FX_HOST = 'fx';

export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}` as const;
/** The one file the FX host serves, relative to the FX root. */
export const FX_PATH = 'sprites/fx.png';
export const FX_ATLAS_URL = `${APP_SCHEME}://${FX_HOST}/${FX_PATH}` as const;
/** Hosts the stage reads atlases from (Pixi fetches the bytes, then decodes them as an image). */
export const ATLAS_ORIGINS = [CHARACTERS_HOST, FX_HOST].map((host) => `${APP_SCHEME}://${host}`);

/**
 * The bundled font formats (D-26) and the MIME types `app://renderer` serves them with; the build never inlines
 * these (`tools/lib/csp.ts`, `font-src 'self'` has no `data:`).
 */
export const FONT_MIME: Readonly<Record<string, string>> = {
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};
