import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'electron-vite';
import { cspPlugin, inlineAsset } from './tools/lib/csp.ts';

const root = import.meta.dirname;
const WINDOWS = ['stage', 'chat', 'settings', 'menu'] as const;

export default defineConfig({
  // Main: ESM (package.json `type: module`), runtime dependencies externalized and shipped in app.asar.
  // Two entries (ADR 017): `index` (main) and `ai-worker` (the AI utility process main forks; the only file allowed to
  // import the AI SDK, tools/check-build.ts). Code both entries share goes into named chunks only (ADR 017 §3: the
  // build check lists each file); a new shared module makes an unnamed chunk, which fails check-build until listed.
  main: {
    build: {
      rolldownOptions: {
        input: {
          index: resolve(root, 'src/main/index.ts'),
          'ai-worker': resolve(root, 'src/main/ai/entry.ts'),
        },
        output: {
          chunkFileNames: 'chunks/[name].js',
          codeSplitting: {
            // The port contract, plus the core turn rules both sides apply (`toolsAfter` / `taintAfterStep`: the
            // worker's per-step tools, main's tool host snapshot; M2-16) and the usage mapping / cost (`shared/cost.ts`:
            // the worker's `fromSdkUsage`, main's usage meter from M2-18). Whatever these import comes along.
            groups: [
              {
                name: 'ai-contract',
                test: /[\\/]src[\\/](?:shared[\\/](?:ai-worker|cost)|core[\\/]ai[\\/]turn)\.ts$/,
              },
            ],
          },
        },
      },
    },
  },
  // Preloads run sandboxed (`sandbox: true`): no `require` of node_modules and no ESM. Each preload is one
  // self-contained CommonJS file (electron-vite docs: isolated build + externalizeDeps off; with `type: module`
  // electron-vite would default to ESM `.mjs`, which a sandboxed preload cannot load).
  preload: {
    build: {
      externalizeDeps: false,
      isolatedEntries: true,
      rolldownOptions: {
        input: Object.fromEntries(WINDOWS.map((name) => [name, resolve(root, `src/preload/${name}.ts`)])),
        output: { format: 'cjs', entryFileNames: '[name].cjs' },
      },
    },
  },
  renderer: {
    root: resolve(root, 'src/renderer'),
    plugins: [react(), cspPlugin()],
    // Pre-bundled up front: a first-run dependency discovery would full-reload the dev windows.
    optimizeDeps: { include: ['pixi.js', 'pixi.js/unsafe-eval', 'react', 'react-dom/client'] },
    build: {
      // Fonts stay files: CSP `font-src 'self'` has no `data:` (D-26, plan M1-24).
      assetsInlineLimit: inlineAsset,
      rolldownOptions: {
        input: Object.fromEntries(WINDOWS.map((name) => [name, resolve(root, `src/renderer/${name}/index.html`)])),
      },
    },
  },
});
