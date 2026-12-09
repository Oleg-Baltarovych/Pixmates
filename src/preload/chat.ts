// Chat bubble preload (sandboxed, CommonJS bundle; ADR 017, plan M2-17): one named function per `chat` channel in
// `IPC`, never ipcRenderer (rules/ipc.md; shape tested in tests/unit/preload/preload-api.test.ts). Main validates
// every payload and the sender; nothing here decides anything.
import { contextBridge, ipcRenderer } from 'electron';
import type { ChatApi, ChatWindowApi } from '../shared/ipc.ts';
import { CHANNEL } from '../shared/ipc-channels.ts';
import { subscribe } from './subscribe.ts';

const chat: ChatApi = {
  sendMessage: (requestId, text) => ipcRenderer.invoke(CHANNEL.chatSend, { requestId, text }),
  chip: (requestId, chip) => ipcRenderer.invoke(CHANNEL.chatChip, { requestId, chip }),
  abort: (requestId) => {
    ipcRenderer.send(CHANNEL.chatAbort, { requestId });
  },
  newChat: () => {
    ipcRenderer.send(CHANNEL.chatNew, {});
  },
  copy: (messageId, block) =>
    ipcRenderer.invoke(CHANNEL.chatCopy, block === undefined ? { messageId } : { messageId, block }),
  undoFact: (factId) => ipcRenderer.invoke(CHANNEL.chatUndoFact, { factId }),
  ackPrivacy: (destination, dev) => {
    ipcRenderer.send(CHANNEL.chatPrivacyAck, { destination, dev });
  },
  openLink: (url) => {
    ipcRenderer.send(CHANNEL.openLink, { url });
  },
  close: () => {
    ipcRenderer.send(CHANNEL.chatClose, {});
  },
  getState: () => ipcRenderer.invoke(CHANNEL.chatGetState, {}),
  openSettings: (section) => {
    ipcRenderer.send(CHANNEL.chatOpenSettings, section === undefined ? {} : { section });
  },
  onStream: (listener) => subscribe(CHANNEL.chatStream, listener),
  onState: (listener) => subscribe(CHANNEL.chatState, listener),
  transferHandoff: (draftId, title, body) => ipcRenderer.invoke(CHANNEL.chatHandoffTransfer, { draftId, title, body }),
  cancelHandoff: (draftId) => {
    ipcRenderer.send(CHANNEL.chatHandoffCancel, { draftId });
  },
  onNotice: (listener) => subscribe(CHANNEL.chatNotice, listener),
  noticeHold: (held) => {
    ipcRenderer.send(CHANNEL.chatNoticeHold, { held });
  },
  noticeSize: (heightDip) => {
    ipcRenderer.send(CHANNEL.chatNoticeSize, { heightDip });
  },
  onHandoff: (listener) => subscribe(CHANNEL.chatHandoff, listener),
};

const api: ChatWindowApi = {
  ping: (nonce) => ipcRenderer.invoke(CHANNEL.ping, { nonce }),
  chat,
};

contextBridge.exposeInMainWorld('pixmates', api);
