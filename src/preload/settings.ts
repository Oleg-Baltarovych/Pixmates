// Settings preload (sandboxed, CommonJS bundle; plan M2-17): one named function per `settings` channel in `IPC`,
// never ipcRenderer (rules/ipc.md; shape tested in tests/unit/preload/preload-api.test.ts). The key is write-only:
// `setKey` sends it once and gets back a result code, nothing here can read a key. The dev token likewise (M4-16):
// snippets come masked, `copySnippet` makes main write the real one to the clipboard.
import { contextBridge, ipcRenderer } from 'electron';
import type { SettingsApi, SettingsWindowApi } from '../shared/ipc.ts';
import { CHANNEL } from '../shared/ipc-channels.ts';
import { subscribe } from './subscribe.ts';

const settings: SettingsApi = {
  getLocale: () => ipcRenderer.invoke(CHANNEL.settingsLocaleGet, {}),
  setLocale: (locale) => ipcRenderer.invoke(CHANNEL.settingsLocaleSet, { locale }),
  getAi: () => ipcRenderer.invoke(CHANNEL.aiGet, {}),
  setAi: (change) => ipcRenderer.invoke(CHANNEL.aiSet, change),
  setKey: (request) => ipcRenderer.invoke(CHANNEL.aiSetKey, request),
  clearKey: (preset) => ipcRenderer.invoke(CHANNEL.aiClearKey, { preset }),
  resetKeys: () => ipcRenderer.invoke(CHANNEL.aiResetKeys, {}),
  testProvider: () => ipcRenderer.invoke(CHANNEL.aiTest, {}),
  usage: () => ipcRenderer.invoke(CHANNEL.aiUsage, {}),
  listMemory: () => ipcRenderer.invoke(CHANNEL.memoryList, {}),
  updateMemory: (id, text) => ipcRenderer.invoke(CHANNEL.memoryUpdate, { id, text }),
  deleteMemory: (id) => ipcRenderer.invoke(CHANNEL.memoryDelete, { id }),
  clearMemory: () => ipcRenderer.invoke(CHANNEL.memoryClear, {}),
  openLink: (url) => {
    ipcRenderer.send(CHANNEL.openLink, { url });
  },
  onShowSection: (listener) => subscribe(CHANNEL.settingsShowSection, listener),
  getDev: () => ipcRenderer.invoke(CHANNEL.devGet, {}),
  setDev: (change) => ipcRenderer.invoke(CHANNEL.devSet, change),
  copySnippet: (snippet) => ipcRenderer.invoke(CHANNEL.devCopy, { snippet }),
  rotateToken: () => ipcRenderer.invoke(CHANNEL.devRotateToken, {}),
  newPort: () => ipcRenderer.invoke(CHANNEL.devNewPort, {}),
  pickRepo: () => ipcRenderer.invoke(CHANNEL.devPickRepo, {}),
  confirmRepo: () => ipcRenderer.invoke(CHANNEL.devConfirmRepo, {}),
  clearRepo: () => ipcRenderer.invoke(CHANNEL.devClearRepo, {}),
  checkGh: () => ipcRenderer.invoke(CHANNEL.devCheckGh, {}),
  checkConnection: () => ipcRenderer.invoke(CHANNEL.devCheckConnection, {}),
  withdrawHandoff: (id) => ipcRenderer.invoke(CHANNEL.handoffWithdraw, { id }),
  onDevStatus: (listener) => subscribe(CHANNEL.devStatus, listener),
};

const api: SettingsWindowApi = {
  ping: (nonce) => ipcRenderer.invoke(CHANNEL.ping, { nonce }),
  settings,
};

contextBridge.exposeInMainWorld('pixmates', api);
