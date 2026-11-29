// Stage preload (sandboxed, CommonJS bundle): one named function per `stage` channel in `IPC`, never ipcRenderer
// (rules/ipc.md; shape tested in tests/unit/preload/preload-api.test.ts).
import { contextBridge, ipcRenderer } from 'electron';
import type { PixmatesApi, StageApi } from '../shared/ipc.ts';
import { CHANNEL } from '../shared/ipc-channels.ts';
import { subscribe } from './subscribe.ts';

const stage: StageApi = {
  reportHit: (overOpaque) => {
    ipcRenderer.send(CHANNEL.stageHit, { overOpaque });
  },
  sendInput: (input) => {
    ipcRenderer.send(CHANNEL.stageInput, input);
  },
  reportLoaded: (key, ok) => {
    ipcRenderer.send(CHANNEL.stageLoaded, { key, ok });
  },
  onCharacters: (listener) => subscribe(CHANNEL.stageCharacters, listener),
  onFrameState: (listener) => subscribe(CHANNEL.stageFrameState, listener),
};

const api: Required<Pick<PixmatesApi, 'ping' | 'stage'>> = {
  ping: (nonce) => ipcRenderer.invoke(CHANNEL.ping, { nonce }),
  stage,
};

contextBridge.exposeInMainWorld('pixmates', api);
