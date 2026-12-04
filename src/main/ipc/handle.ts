// IPC entry point in main (rules/ipc.md, plan M0-04): every message is sender-checked and zod-validated against
// the registry in src/shared/ipc.ts before a handler runs. Errors leave as `{ ok: false, code }`, never as stacks.
import type { IpcMain, IpcMainEvent, IpcMainInvokeEvent, WebContents } from 'electron';
import {
  IPC,
  isChannelName,
  type InvokeChannelName,
  type IpcResult,
  type RequestOf,
  type ResponseOf,
  type SendChannelName,
  type EventChannelName,
  type PayloadOf,
} from '../../shared/ipc.ts';
import { RateGate } from '../../shared/rate-gate.ts';
import type { WindowRole } from '../../shared/windows.ts';

/** Who sent a message, as main sees it (from the Electron event). */
export interface Sender {
  readonly webContentsId: number;
  /** `event.senderFrame?.url`; undefined when the frame is gone. */
  readonly frameUrl: string | undefined;
  /** `event.senderFrame` is the top-level frame of its web contents. */
  readonly isMainFrame: boolean;
}

/** Which window owns a web contents id, and which page URL that window must be showing. */
export interface SenderRegistry {
  roleOf(webContentsId: number): WindowRole | undefined;
  expectedUrl(role: WindowRole): string;
}

export type Checked<T> =
  { readonly ok: true; readonly data: T; readonly role: WindowRole } | Extract<IpcResult<never>, { ok: false }>;

function stripQueryAndHash(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    parsed.search = '';
    parsed.hash = '';
    return parsed.href;
  } catch {
    return undefined;
  }
}

/** Sender check + schema parse. Pure: no Electron objects, so it is unit-tested directly. */
export function checkMessage(
  channel: string,
  sender: Sender,
  payload: unknown,
  registry: SenderRegistry,
): Checked<unknown> {
  if (!isChannelName(channel)) return { ok: false, code: 'invalid' };
  const def = IPC[channel];
  // Event channels flow main → renderer only; a renderer sending on one is rejected.
  if (def.kind === 'event') return { ok: false, code: 'forbidden' };
  const allowed: readonly WindowRole[] = def.windows;
  const role = registry.roleOf(sender.webContentsId);
  if (role === undefined || !allowed.includes(role) || !sender.isMainFrame || sender.frameUrl === undefined) {
    return { ok: false, code: 'forbidden' };
  }
  if (stripQueryAndHash(sender.frameUrl) !== registry.expectedUrl(role)) return { ok: false, code: 'forbidden' };
  const parsed = def.request.safeParse(payload);
  if (!parsed.success) return { ok: false, code: 'invalid' };
  return { ok: true, data: parsed.data, role };
}

function senderOf(event: IpcMainEvent | IpcMainInvokeEvent): Sender {
  const frame = event.senderFrame;
  return {
    webContentsId: event.sender.id,
    frameUrl: frame?.url,
    isMainFrame: frame !== null && frame.parent === null,
  };
}

export type InvokeHandler<K extends InvokeChannelName> = (
  request: RequestOf<K>,
  role: WindowRole,
) => ResponseOf<K> | Promise<ResponseOf<K>>;
export type SendHandler<K extends SendChannelName> = (request: RequestOf<K>, role: WindowRole) => void;

/**
 * Per-channel options. `rate` runs after the sender check and the parse (a forbidden or malformed message never spends
 * the budget): false refuses an invoke with `rate-limited` and drops a send. A caller-owned predicate, usually
 * `() => gate.pass(clock())` over a `RateGate` (`shared/rate-gate.ts`), so channels can share one budget.
 */
export interface RouteOptions {
  readonly rate?: () => boolean;
}

const SECONDS_PER_MINUTE = 60;

/** A `RateGate` over a `{burst, perMinute}` content rate, as a `RouteOptions.rate` predicate on `clock` (ms). */
export function rateOf(
  rate: { readonly burst: number; readonly perMinute: number },
  clock: () => number,
): () => boolean {
  const gate = new RateGate(rate.perMinute / SECONDS_PER_MINUTE, rate.burst);
  return () => gate.pass(clock());
}

/**
 * What a handler failure log may say: the error's class name only (M2-29 review). Messages and stacks can carry paths,
 * model text or key material, so they never reach the log (same rule as `storage/secrets.ts` `errorCode`).
 */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

/** Structural slice of `ipcMain` (lets tests drive the wiring with a fake). */
export type IpcMainLike = Pick<IpcMain, 'handle' | 'on' | 'removeHandler' | 'removeAllListeners'>;

export class IpcRouter {
  readonly #ipcMain: IpcMainLike;
  readonly #registry: SenderRegistry;
  readonly #registered = new Set<string>();

  constructor(ipcMain: IpcMainLike, registry: SenderRegistry) {
    this.#ipcMain = ipcMain;
    this.#registry = registry;
  }

  handle<K extends InvokeChannelName>(channel: K, handler: InvokeHandler<K>, options: RouteOptions = {}): void {
    this.#claim(channel);
    const def = IPC[channel];
    this.#ipcMain.handle(channel, async (event, payload: unknown): Promise<IpcResult<ResponseOf<K>>> => {
      const checked = checkMessage(channel, senderOf(event), payload, this.#registry);
      if (!checked.ok) return checked;
      if (options.rate?.() === false) return { ok: false, code: 'rate-limited' };
      try {
        // checkMessage parsed `payload` with IPC[channel].request, so the data has this channel's request type.
        const response = await handler(checked.data as RequestOf<K>, checked.role);
        const valid = def.response.safeParse(response);
        if (!valid.success) {
          console.error(`[ipc] ${channel}: handler returned a response outside the contract`);
          return { ok: false, code: 'internal' };
        }
        return { ok: true, data: valid.data as ResponseOf<K> };
      } catch (error: unknown) {
        console.error(`[ipc] ${channel}: handler failed (${errorName(error)})`);
        return { ok: false, code: 'internal' };
      }
    });
  }

  on<K extends SendChannelName>(channel: K, handler: SendHandler<K>, options: RouteOptions = {}): void {
    this.#claim(channel);
    this.#ipcMain.on(channel, (event, payload: unknown) => {
      const checked = checkMessage(channel, senderOf(event), payload, this.#registry);
      if (!checked.ok) return; // fire-and-forget: a rejected message is dropped
      if (options.rate?.() === false) return;
      try {
        // Parsed with IPC[channel].request above.
        handler(checked.data as RequestOf<K>, checked.role);
      } catch (error: unknown) {
        console.error(`[ipc] ${channel}: handler failed (${errorName(error)})`);
      }
    });
  }

  /** Removes every handler and listener this router added (called on quit). */
  dispose(): void {
    for (const channel of this.#registered) {
      if (isChannelName(channel) && IPC[channel].kind === 'invoke') this.#ipcMain.removeHandler(channel);
      else this.#ipcMain.removeAllListeners(channel);
    }
    this.#registered.clear();
  }

  #claim(channel: string): void {
    if (this.#registered.has(channel)) throw new Error(`[ipc] ${channel} is already registered`);
    this.#registered.add(channel);
  }
}

/** The web contents a main → renderer push goes to. */
export type RendererTarget = Pick<WebContents, 'send' | 'isDestroyed'>;
/** The live web contents of a role's window, if any (main: `WindowManager.windowOf(role)?.webContents`). */
export type EventTargets = (role: WindowRole) => RendererTarget | undefined;

/**
 * Main → renderer push to the window of `role`. Refused (false, logged) unless the channel lists that role (M1-17
 * security review) and the payload passes the contract (main does not trust its own callers either); false without a
 * live window.
 */
export function sendEvent<K extends EventChannelName>(
  targets: EventTargets,
  role: WindowRole,
  channel: K,
  payload: PayloadOf<K>,
): boolean {
  const allowed: readonly WindowRole[] = IPC[channel].windows;
  if (!allowed.includes(role)) {
    console.error(`[ipc] ${channel}: not an event for the ${role} window`);
    return false;
  }
  const target = targets(role);
  if (!target || target.isDestroyed()) return false;
  if (!IPC[channel].payload.safeParse(payload).success) {
    console.error(`[ipc] ${channel}: payload outside the contract`);
    return false;
  }
  target.send(channel, payload);
  return true;
}
