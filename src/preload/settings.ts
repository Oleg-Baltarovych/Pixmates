// Settings preload (sandboxed, CommonJS bundle): a placeholder exposing `ping` only until M5 (the settings channels); one named
// function per channel, never ipcRenderer (rules/ipc.md; shape tested in tests/unit/preload/preload-api.test.ts).
import { contextBridge, ipcRenderer } from 'electron';
import type { SettingsWindowApi } from '../shared/ipc.ts';
import { CHANNEL } from '../shared/ipc-channels.ts';

const api: SettingsWindowApi = {
  ping: (nonce) => ipcRenderer.invoke(CHANNEL.ping, { nonce }),
};

contextBridge.exposeInMainWorld('pixmates', api);
