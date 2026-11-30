// Chat preload (sandboxed, CommonJS bundle): a placeholder exposing `ping` only until M2 (the chat channels); one named
// function per channel, never ipcRenderer (rules/ipc.md; shape tested in tests/unit/preload/preload-api.test.ts).
import { contextBridge, ipcRenderer } from 'electron';
import type { ChatWindowApi } from '../shared/ipc.ts';
import { CHANNEL } from '../shared/ipc-channels.ts';

const api: ChatWindowApi = {
  ping: (nonce) => ipcRenderer.invoke(CHANNEL.ping, { nonce }),
};

contextBridge.exposeInMainWorld('pixmates', api);
