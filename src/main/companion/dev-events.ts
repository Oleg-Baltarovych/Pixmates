// The dev companion's incoming events (M4-24 code review of batch C, out of `wire.ts`): a hook or MCP signal → the
// stage, the watcher's active cadence and the settings' last event; a `get_handoff` take → the chat's card and the
// settings' queue. At quit `close()` runs before the chat, tools and stage are disposed, while the listener still
// drains for up to `LOCAL_SERVER_CLOSE_MAX_MS`: after it a call in flight reaches none of them, and a take answers
// «nothing to hand over» without touching the DB.
import type { DevSignal } from '../../core/dev/signals.ts';
import type { ChatController } from '../chat/controller.ts';
import type { StageController } from '../stage/controller.ts';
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

export interface DevEvents {
  onEvent(signal: DevSignal, from: 'hook' | 'mcp'): void;
  /** `get_handoff`: the oldest ready handoff, or null (none, or after `close()`). */
  takeOldest(now: number): TakenHandoff | null;
  /** The last Claude Code agent hook event (`get_dev_status`). */
  lastAgent(): LastAgentEvent | null;
  /** The last hook / MCP event, wall ms. */
  lastEventAt(): number | null;
  close(): void;
}

export function createDevEvents(deps: DevEventsDeps): DevEvents {
  let lastAgent: LastAgentEvent | null = null;
  let lastEventAt: number | null = null;
  let closed = false;
  return {
    onEvent(signal, from) {
      if (closed) return;
      deps.stage.devEvent(signal);
      const at = deps.wallNow();
      if (from === 'hook') {
        deps.agent();
        if (signal.source === 'agent') lastAgent = { kind: signal.kind, at };
      }
      lastEventAt = at;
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
    close() {
      closed = true;
    },
  };
}
