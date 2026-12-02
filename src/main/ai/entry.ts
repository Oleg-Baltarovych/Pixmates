// Build entry `ai-worker` (out/main/ai-worker.js, ADR 017 §2): runs in the Electron utility process main forks with
// `utilityProcess.fork`. Only wiring: the loop (`worker.ts`) is Electron-free and tested on its own.
// First import, on purpose: refuses string model ids (no Vercel gateway) before any other worker code runs.
import './install-guard.ts';
import { buildPerfModels } from './perf-load.ts';
import { createTurnRunner } from './service.ts';
import { createWorkerLoop } from './worker.ts';

const port = process.parentPort;
const loop = createWorkerLoop({
  post: (message) => {
    port.postMessage(message);
  },
  now: () => performance.now(),
  build: () => buildPerfModels(),
  // The AI service (M2-16): one `streamText` tool loop per turn, the provider built per turn from its key.
  runTurn: createTurnRunner(),
});
port.on('message', (event) => {
  loop.onMessage(event.data);
});
loop.start();
