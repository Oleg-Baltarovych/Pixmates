// The dev companion's incoming events (M4-24 code review of batch C, out of `wire.ts`): a hook or MCP signal → the
// stage, the watcher's active cadence and the settings' last event; a `get_handoff` take → the chat's card and the
// settings' queue. At quit `close()` runs before the chat, tools and stage are disposed, while the listener still
// drains for up to `LOCAL_SERVER_CLOSE_MAX_MS`: after it a call in flight reaches none of them, and a take answers
// «nothing to hand over» without touching the DB.
// Each event also records which credential its call used (`via`, plan M4b Design (c)): the settings show the last one
// and «both» while the plugin and the manual config both send (double events). «Both» compares the two vias' latest
// events with each other (within `DEV_VIA_BOTH_WINDOW_MS`), not with the clock, so it changes only on an event and the
// pushed view never goes stale by time alone.
import { DEV_VIA_BOTH_WINDOW_MS } from '../../content/dev.ts';
import type { DevSignal } from '../../core/dev/signals.ts';
import type { ChatController } from '../chat/controller.ts';
import type { StageController } from '../stage/controller.ts';
import type { TokenVia } from '../../shared/claude-code.ts';
import type { Db, TakenHandoff } from '../storage/db.ts';
import type { LastAgentEvent } from './dev-status.ts';

export interface DevEventsDeps {
  readonly stage: Pick<StageController, 'devEvent'>;
  readonly chat: Pick<ChatController, 'handoff'>;
  readonly handoffs: Pick<Db['handoffs'], 'takeOldest'>;
  /** A hook event: the CI watcher keeps its active cadence. */
  readonly agent: () => void;
  /** Something the settings' «Dev companion» view shows changed. */
  readonly changed: () => void;
  /** Wall-clock ms (the settings and `get_dev_status` show «minutes ago»). */
  readonly wallNow: () => number;
}

/** The settings' Claude Code status from the events (`DevView.claudeCode.last` / `both`). */
export interface ViaStatus {
  readonly last: { readonly at: number; readonly via: TokenVia } | null;
  readonly both: boolean;
}

export interface DevEvents {
  onEvent(signal: DevSignal, from: 'hook' | 'mcp', via: TokenVia): void;
  /** `get_handoff`: the oldest ready handoff, or null (none, or after `close()`). */
  takeOldest(now: number): TakenHandoff | null;
  /** The last Claude Code agent hook event (`get_dev_status`). */
  lastAgent(): LastAgentEvent | null;
  /** The last hook / MCP event, wall ms. */
  lastEventAt(): number | null;
  /** The last event's via and whether both vias sent within `DEV_VIA_BOTH_WINDOW_MS` of each other. */
  claudeCode(): ViaStatus;
  close(): void;
}

export function createDevEvents(deps: DevEventsDeps): DevEvents {
  let lastAgent: LastAgentEvent | null = null;
  let lastEventAt: number | null = null;
  /** Each via's latest event, wall ms. */
  const lastBy: Record<TokenVia, number | null> = { plugin: null, manual: null };
  let lastVia: TokenVia | null = null;
  let closed = false;
  return {
    onEvent(signal, from, via) {
      if (closed) return;
      deps.stage.devEvent(signal);
      const at = deps.wallNow();
      if (from === 'hook') {
        deps.agent();
        if (signal.source === 'agent') lastAgent = { kind: signal.kind, at };
      }
      lastEventAt = at;
      lastBy[via] = at;
      lastVia = via;
      deps.changed();
    },
    takeOldest(now) {
      if (closed) return null;
      const taken = deps.handoffs.takeOldest(now);
      if (taken !== null) {
        deps.chat.handoff({ state: 'taken', handoffId: taken.id });
        deps.changed();
      }
      return taken;
    },
    lastAgent: () => lastAgent,
    lastEventAt: () => lastEventAt,
    claudeCode() {
      const { plugin, manual } = lastBy;
      return {
        last: lastVia === null || lastEventAt === null ? null : { at: lastEventAt, via: lastVia },
        both: plugin !== null && manual !== null && Math.abs(plugin - manual) <= DEV_VIA_BOTH_WINDOW_MS,
      };
    },
    close() {
      closed = true;
    },
  };
}
