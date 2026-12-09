import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEV_MARKERS, findDevLeaks } from '../../../tools/lib/dev-leak.ts';

const root = join(import.meta.dirname, '..', '..', '..');
let dir: string | undefined;

function outDir(files: Record<string, string>): string {
  dir = mkdtempSync(join(tmpdir(), 'pixmates-dev-leak-'));
  for (const [name, text] of Object.entries(files)) {
    const path = join(dir, name);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
  }
  return dir;
}

afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('findDevLeaks', () => {
  it('passes a bundle without dev code', () => {
    expect(findDevLeaks(outDir({ 'index.js': '// src/main/index.ts\nmain();\n' }))).toEqual([]);
  });

  it('names a dev chunk and a dev switch left in the entry', () => {
    const leaks = findDevLeaks(
      outDir({
        'index.js': 'const dir = argValue("capture-stage");\n',
        'chunks/capture-abc.js': '// src/main/dev/capture.ts\n',
      }),
    );
    expect(leaks).toEqual(
      expect.arrayContaining([
        'index.js: capture-stage',
        'chunks/capture-abc.js: not in the main bundle',
        'chunks/capture-abc.js: // src/main/dev/',
      ]),
    );
  });

  it('names the dev scenario code left in the entry (M4-22)', () => {
    const leaks = findDevLeaks(
      outDir({ 'index.js': 'run({ chat: w, closeNotice: () => c.close() }, DEV_SCENARIO_REACTIONS);\n' }),
    );
    expect(leaks).toEqual(['index.js: DEV_SCENARIO_REACTIONS', 'index.js: closeNotice']);
  });

  // A minifier may strip comments and rename the chunk; the extra file alone must still fail the check.
  it('fails any file outside the main bundle allowlist, even without markers', () => {
    const bundle = outDir({ 'index.js': 'main();\n', 'chunks/a1b2.js': 'export{a as b};\n' });
    expect(findDevLeaks(bundle)).toEqual(['chunks/a1b2.js: not in the main bundle']);
  });

  it('allows only the entry at the bundle root', () => {
    expect(findDevLeaks(outDir({ 'nested/index.js': 'main();\n' }))).toEqual([
      'nested/index.js: not in the main bundle',
    ]);
  });

  // ADR 017 §3: the AI worker is the second allowed entry; everything else still fails.
  it('allows the ai-worker entry beside index.js, and scans it for dev markers too', () => {
    const nl = '\n';
    expect(findDevLeaks(outDir({ 'index.js': `main();${nl}`, 'ai-worker.js': `worker();${nl}` }))).toEqual([]);
    expect(findDevLeaks(outDir({ 'index.js': `main();${nl}`, 'ai-worker.js': `x("dev-windows");${nl}` }))).toEqual([
      'ai-worker.js: dev-windows',
    ]);
    expect(findDevLeaks(outDir({ 'chunks/ai-worker.js': `worker();${nl}` }))).toEqual([
      'chunks/ai-worker.js: not in the main bundle',
    ]);
    // The port contract both entries import is the one named shared chunk (electron.vite.config.ts).
    expect(findDevLeaks(outDir({ 'chunks/ai-contract.js': `export{p as t};${nl}` }))).toEqual([]);
    expect(findDevLeaks(outDir({ 'chunks/ai-contract-a1b2.js': `export{p as t};${nl}` }))).toEqual([
      'chunks/ai-contract-a1b2.js: not in the main bundle',
    ]);
  });

  // D-41: the AI SDK must never load into main (it could not be unloaded); only the worker may import it.
  it('fails an AI SDK import anywhere but ai-worker.js', () => {
    const sdk = [
      'import { streamText } from "ai";',
      "import { createAnthropic } from '@ai-sdk/anthropic';",
      'import{createOpenAICompatible}from"@ai-sdk/openai-compatible";',
      'const m = await import("ai-sdk-ollama");',
      'import { x } from "ai-sdk-ollama/sub";',
      'import "ai/test";',
    ];
    for (const line of sdk) {
      expect(findDevLeaks(outDir({ 'index.js': line, 'ai-worker.js': line }))).toEqual([
        'index.js: imports the AI SDK (only ai-worker.js may)',
      ]);
    }
    const unrelated = [
      'import { z } from "zod";',
      'const ai = "ai";',
      'import x from "./ai.js";',
      'import y from "aight";',
    ];
    expect(findDevLeaks(outDir({ 'index.js': unrelated.join('\n') }))).toEqual([]);
  });

  // ADR 018 §3 (M4-01): the MCP SDK loads lazily — only its named chunk may import it, never an entry.
  it('allows the mcp-server chunk and fails an MCP SDK import anywhere else', () => {
    const sdk = [
      'import { createMcpHandler } from "@modelcontextprotocol/server";',
      'import{McpServer as e}from"@modelcontextprotocol/server";',
      'const m = await import("@modelcontextprotocol/server");',
      "import { Client } from '@modelcontextprotocol/client';",
      'const { McpServer } = require("@modelcontextprotocol/server");',
      "const c=require('@modelcontextprotocol/client/stdio');",
    ];
    for (const line of sdk) {
      expect(findDevLeaks(outDir({ 'index.js': 'main();', 'chunks/mcp-server.js': line }))).toEqual([]);
      expect(findDevLeaks(outDir({ 'index.js': line }))).toEqual([
        'index.js: imports the MCP SDK (only chunks/mcp-server.js may)',
      ]);
      expect(findDevLeaks(outDir({ 'ai-worker.js': line }))).toEqual([
        'ai-worker.js: imports the MCP SDK (only chunks/mcp-server.js may)',
      ]);
    }
    // The entry's lazy import of the chunk itself is fine.
    expect(findDevLeaks(outDir({ 'index.js': 'const m = await import("./chunks/mcp-server.js");' }))).toEqual([]);
    expect(findDevLeaks(outDir({ 'chunks/mcp-server-a1b2.js': 'x();' }))).toEqual([
      'chunks/mcp-server-a1b2.js: not in the main bundle',
    ]);
  });

  // `ai-worker.js` inlines its deps (`externalizeDeps: false`): an inlined SDK leaves no import string, only its text.
  it('fails inlined MCP SDK code anywhere but the mcp-server chunk', () => {
    const inlined = 'const RELATED_TASK_META_KEY = "io.modelcontextprotocol/related-task";';
    expect(findDevLeaks(outDir({ 'ai-worker.js': inlined }))).toEqual([
      'ai-worker.js: inlines the MCP SDK (only chunks/mcp-server.js may load it)',
    ]);
    expect(findDevLeaks(outDir({ 'index.js': inlined }))).toEqual([
      'index.js: inlines the MCP SDK (only chunks/mcp-server.js may load it)',
    ]);
    expect(findDevLeaks(outDir({ 'chunks/mcp-server.js': inlined }))).toEqual([]);
  });

  // The marker must be text the installed SDK really carries, or the check would pass on a real inline.
  it('matches the installed MCP SDK core', () => {
    // pnpm: `core` is the server package's sibling in its store folder.
    const server = realpathSync(join(root, 'node_modules', '@modelcontextprotocol', 'server'));
    const dist = join(server, '..', 'core', 'dist');
    const text = readdirSync(dist)
      .filter((name) => name.endsWith('.mjs'))
      .map((name) => readFileSync(join(dist, name), 'utf8'))
      .join('\n');
    expect(findDevLeaks(outDir({ 'ai-worker.js': text }))).toContain(
      'ai-worker.js: inlines the MCP SDK (only chunks/mcp-server.js may load it)',
    );
  });

  // The markers must be what the dev code really contains, or the check would pass on a real leak.
  it('matches the dev block in src/main/index.ts', () => {
    const index = readFileSync(join(root, 'src', 'main', 'index.ts'), 'utf8');
    const bundle = outDir({ 'index.js': index });
    expect(findDevLeaks(bundle)).toEqual(
      expect.arrayContaining(['index.js: capture-stage', 'index.js: dev-windows', 'index.js: capture-menu']),
    );
  });

  // Exported dev identifiers survive minification in a chunk's export list; each must exist in src/main/dev.
  it('matches the exports of src/main/dev', () => {
    const dev = readdirSync(join(root, 'src', 'main', 'dev'))
      .map((name) => readFileSync(join(root, 'src', 'main', 'dev', name), 'utf8'))
      .join('\n');
    const exported = [...dev.matchAll(/^export (?:function|const) (\w+)/gm)].flatMap((m) =>
      m[1] === undefined ? [] : [m[1]],
    );
    expect(exported.length).toBeGreaterThan(0);
    expect(DEV_MARKERS).toEqual(expect.arrayContaining(exported));
    const bundle = outDir({ 'index.js': dev });
    expect(findDevLeaks(bundle)).toEqual(expect.arrayContaining(exported.map((name) => `index.js: ${name}`)));
  });
});
