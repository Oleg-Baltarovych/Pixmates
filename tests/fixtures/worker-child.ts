// A fake Electron `UtilityProcess` for the AI worker host tests (`WorkerChild`): records what main posts, kills and
// drains; tests drive it with `emit('spawn' | 'message' | 'exit', …)`.
import { EventEmitter } from 'node:events';
import type { WorkerChild } from '../../src/main/ai-host/start-worker.ts';

export class FakeChild extends EventEmitter implements WorkerChild {
  readonly sent: unknown[] = [];
  killed = 0;
  resumed = 0;
  readonly stdout = {
    resume: (): void => {
      this.resumed++;
    },
  };
  readonly stderr = {
    resume: (): void => {
      this.resumed++;
    },
  };
  postMessage(message: unknown): void {
    this.sent.push(message);
  }
  kill(): boolean {
    this.killed++;
    return true;
  }
}
