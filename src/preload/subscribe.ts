// Shared by the preloads (bundled into each entry; not a window of its own): a main → renderer push subscription.
import { ipcRenderer } from 'electron';
import type { EventChannelName, PayloadOf } from '../shared/ipc.ts';

/**
 * Forwards each push on `channel` to `listener` with its payload only, never the IpcRendererEvent (it carries the
 * sender object); returns the unsubscribe function.
 */
export function subscribe<K extends EventChannelName>(
  channel: K,
  listener: (payload: PayloadOf<K>) => void,
): () => void {
  const handler = (_event: unknown, payload: PayloadOf<K>): void => {
    listener(payload);
  };
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.removeListener(channel, handler);
  };
}
