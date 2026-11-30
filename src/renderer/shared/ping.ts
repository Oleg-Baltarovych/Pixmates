// Startup health check through the typed preload API (plan M0-04): proves the window → main round trip.
import type { PingApi } from '../../shared/ipc.ts';

export async function pingMain({ ping }: PingApi): Promise<string> {
  const nonce = crypto.randomUUID();
  const result = await ping(nonce);
  if (!result.ok) return `error: ${result.code}`;
  return result.data.nonce === nonce ? `ok v${result.data.version}` : 'error: nonce mismatch';
}
