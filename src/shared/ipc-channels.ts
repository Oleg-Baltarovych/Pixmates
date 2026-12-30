// Channel names only, without zod, so the sandboxed preload bundles stay a few hundred bytes instead of ~160 kB
// (zod would be inlined into each). The contracts for these names live in ./ipc.ts, keyed by these constants.
export const CHANNEL = {
  ping: 'app:ping',
  stageHit: 'stage:hit',
  stageInput: 'stage:input',
  stageCharacters: 'stage:characters',
  stageFrameState: 'stage:frame-state',
  stageLoaded: 'stage:loaded',
  menuState: 'menu:state',
  menuAction: 'menu:action',
  /** A link from the chat or settings (M2-17 review: one channel, one rate budget). */
  openLink: 'app:open-link',
  // Chat bubble (M2-17, ADR 017).
  chatSend: 'chat:send',
  chatChip: 'chat:chip',
  chatAbort: 'chat:abort',
  chatNew: 'chat:new',
  chatCopy: 'chat:copy',
  chatUndoFact: 'chat:undo-fact',
  chatPrivacyAck: 'chat:privacy-ack',
  chatClose: 'chat:close',
  chatStream: 'chat:stream',
  chatState: 'chat:state',
  chatGetState: 'chat:get-state',
  /** The bubble's «Settings» buttons (M2-23): main opens or focuses the settings window. */
  chatOpenSettings: 'chat:open-settings',
  /** Main → settings (M2-23 review): bring a section into view (the chat's «Open memory»). */
  settingsShowSection: 'settings:show-section',
  // Settings, «General» (language switch LS-04, D-61).
  settingsLocaleGet: 'settings:locale-get',
  settingsLocaleSet: 'settings:locale-set',
  // Settings, AI section (M2-17).
  aiGet: 'ai:get',
  aiSet: 'ai:set',
  aiSetKey: 'ai:set-key',
  aiClearKey: 'ai:clear-key',
  aiResetKeys: 'ai:reset-keys',
  aiTest: 'ai:test',
  aiUsage: 'ai:usage',
  memoryList: 'memory:list',
  memoryUpdate: 'memory:update',
  memoryDelete: 'memory:delete',
  memoryClear: 'memory:clear',
  // Chat dev companion (M4-16): notices, handoff cards.
  chatNotice: 'chat:notice',
  /** The notice bubble is hovered / focused (M4-17). */
  chatNoticeHold: 'chat:notice-hold',
  chatNoticeSize: 'chat:notice-size',
  chatHandoff: 'chat:handoff',
  chatHandoffTransfer: 'chat:handoff-transfer',
  chatHandoffCancel: 'chat:handoff-cancel',
  // Settings, dev companion section (M4-16).
  devGet: 'dev:get',
  devSet: 'dev:set',
  devCopy: 'dev:copy',
  devRotateToken: 'dev:rotate-token',
  devNewPort: 'dev:new-port',
  devPickRepo: 'dev:pick-repo',
  devConfirmRepo: 'dev:confirm-repo',
  devClearRepo: 'dev:clear-repo',
  devCheckGh: 'dev:check-gh',
  devCheckConnection: 'dev:check-connection',
  devStatus: 'dev:status',
  handoffWithdraw: 'handoff:withdraw',
} as const;
