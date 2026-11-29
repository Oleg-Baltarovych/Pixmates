// Menu preload (sandboxed, CommonJS bundle; ADR 015). M1-25 ships the window shell only, so nothing is exposed yet:
// M1-26 adds `onState` (`menu:state`) and `act` (`menu:action`), one named function per channel, never ipcRenderer.
export {};
