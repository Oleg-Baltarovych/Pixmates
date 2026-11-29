// Menu preload (sandboxed, CommonJS bundle; ADR 015): one named function per `menu` channel in `IPC`, never
// ipcRenderer (rules/ipc.md; shape tested in tests/unit/preload/preload-api.test.ts). No `ping`: `app:ping` does not
// list the menu role.
import { contextBridge, ipcRenderer } from 'electron';
import type { MenuApi, PixmatesApi } from '../shared/ipc.ts';
import { CHANNEL } from '../shared/ipc-channels.ts';
import { subscribe } from './subscribe.ts';

const menu: MenuApi = {
  onState: (listener) => subscribe(CHANNEL.menuState, listener),
  act: (action) => {
    ipcRenderer.send(CHANNEL.menuAction, action);
  },
};

const api: Required<Pick<PixmatesApi, 'menu'>> = { menu };

contextBridge.exposeInMainWorld('pixmates', api);
