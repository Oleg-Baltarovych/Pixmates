// Build entry `ai-worker` (out/main/ai-worker.js, ADR 017 §2): runs in the Electron utility process main forks with
// `utilityProcess.fork`. Only wiring: the loop (`worker.ts`) is Electron-free and tested on its own.
// First import, on purpose: refuses string model ids (no Vercel gateway) before any other worker code runs.
import './install-guard.ts';
import { buildPerfModels } from './perf-load.ts';
import { createWorkerLoop, refuseTurns } from './worker.ts';

const port = process.parentPort;
const loop = createWorkerLoop({
  post: (message) => {
    port.postMessage(message);
  },
  now: () => performance.now(),
  build: () => buildPerfModels(),
  // M2-16 replaces this with the AI service's runner; main sends no turn before then.
  runTurn: refuseTurns,
});
port.on('message', (event) => {
  loop.onMessage(event.data);
});
loop.start();
