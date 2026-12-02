// System data for the built-in AI tools (ADR 016, SPEC §6.4, plan M2-12): memory, CPU load, uptime, battery, the top
// processes by CPU / private memory, fixed-drive space and the online flag. On demand only: nothing runs at idle, and
// the native binding (`system.win32.ts` over koffi; a fake in tests) is loaded on the first call that needs it. This
// module owns the validation (finite, bounded numbers; cleaned, capped names), the two-snapshot CPU arithmetic and the
// degradation: a binding that does not load makes those tools `unavailable` (one warning, no retry, never a shell).
// No window titles, command lines, paths, IP addresses or adapter names: the binding offers none of them. Names in the
// results are still untrusted text — M2-13 puts them into prompts only through `dataBlock`.
import os from 'node:os';
import {
  PROCESS_NAME_MAX,
  PROCESS_SCAN_MAX,
  SYSTEM_TEXT_MAX,
  TOP_PROCESSES_MAX,
  TOP_SAMPLE_MS,
} from '../../content/ai.ts';
import { cutText } from '../../shared/text.ts';

/** Physical memory (`GlobalMemoryStatusEx`), bytes. */
export interface MemoryStatus {
  readonly totalBytes: number;
  readonly availBytes: number;
}

/** System times summed over all CPUs (`GetSystemTimes`), 100-ns ticks; `kernel` includes `idle`. */
export interface CpuTimes {
  readonly idle: number;
  readonly kernel: number;
  readonly user: number;
}

/** The raw `SYSTEM_POWER_STATUS` bytes the summary reads. */
export interface PowerStatus {
  /** 0 offline, 1 online, 255 unknown. */
  readonly acLine: number;
  /** Bit flags: 8 charging, 128 no system battery; 255 unknown. */
  readonly batteryFlag: number;
  /** 0…100, 255 unknown. */
  readonly batteryPercent: number;
}

/** One entry of a process snapshot: the pid and the exe name only (no path, no command line). */
export interface ProcessEntry {
  readonly pid: number;
  readonly name: string;
}

/** One process's counters (`GetProcessTimes` + `K32GetProcessMemoryInfo`). */
export interface ProcessUsage {
  /** Creation time, 100-ns ticks: tells a reused pid from the process sampled before. */
  readonly started: number;
  /** Kernel + user time, 100-ns ticks. */
  readonly cpuTime: number;
  readonly privateBytes: number;
}

/** One volume's space (`GetDiskFreeSpaceExW`), bytes. */
export interface DiskSpace {
  readonly totalBytes: number;
  readonly freeBytes: number;
}

/**
 * The native calls the reader needs. `null` = the call failed; a call may also throw (the reader degrades that part).
 * Every value is checked again here: the binding's types are a promise, not a guarantee.
 */
export interface SystemBinding {
  memory(): MemoryStatus | null;
  cpuTimes(): CpuTimes | null;
  power(): PowerStatus | null;
  /** A process snapshot of at most `max` entries; `null` when no snapshot could be taken. */
  processes(max: number): readonly ProcessEntry[] | null;
  /** `null` when the process refuses limited query access or is gone (the reader skips it). */
  processUsage(pid: number): ProcessUsage | null;
  /** Letters (`'C'`) of the fixed drives. */
  fixedDrives(): readonly string[];
  diskSpace(letter: string): DiskSpace | null;
}

/** What Node's `os` gives (no binding needed); injectable for tests. */
export interface SystemHost {
  osVersion(): string;
  cpuModel(): string;
  cpuCount(): number;
  uptimeS(): number;
}

export interface SystemReaderDeps {
  /** Called once, on the first call that needs native data; a throw makes those calls `unavailable` for good. */
  readonly loadBinding: () => SystemBinding;
  /** Electron `net.isOnline()`. */
  readonly isOnline: () => boolean;
  readonly host?: SystemHost;
  /** The gap between two snapshots. Default: a timer. */
  readonly wait?: (ms: number) => Promise<void>;
  /** One line per failure kind, no system data. Default `console.warn`. */
  readonly warn?: (message: string) => void;
}

export interface BatteryState {
  /** 0…100, `null` when Windows does not know. */
  readonly percent: number | null;
  readonly onAc: boolean | null;
  readonly charging: boolean;
}

export interface SystemSummary {
  readonly os: string;
  readonly cpuModel: string;
  readonly cpuCount: number | null;
  /** Whole-system CPU load over `TOP_SAMPLE_MS`, 0…100 with one decimal. */
  readonly cpuLoadPercent: number | null;
  /** MiB (as Task Manager shows "MB"); `usedPercent` 0…100 with one decimal. */
  readonly memory: { readonly totalMb: number; readonly usedMb: number; readonly usedPercent: number } | null;
  readonly uptimeMinutes: number | null;
  /** `null` = no system battery (a desktop) or its state is unreadable. */
  readonly battery: BatteryState | null;
}

export type TopBy = 'cpu' | 'ram';

export interface ProcessRow {
  /** Exe name: NFC, no control / format characters, ≤ `PROCESS_NAME_MAX`. Untrusted text. */
  readonly name: string;
  /** Share of all CPUs over `TOP_SAMPLE_MS`, 0…100 with one decimal. */
  readonly cpuPercent: number;
  /** Private bytes in MiB, whole. */
  readonly privateMb: number;
}

export interface TopProcesses {
  readonly by: TopBy;
  /** ≤ `TOP_PROCESSES_MAX` rows, highest first. */
  readonly rows: readonly ProcessRow[];
  /** Snapshot entries looked at (≤ `PROCESS_SCAN_MAX`). */
  readonly seen: number;
  /** Entries not measured: access denied (protected processes without elevation), exited, invalid. */
  readonly skipped: number;
}

export interface DiskVolume {
  /** `C:` … `Z:`; no volume label (user text). */
  readonly drive: string;
  /** GiB with one decimal (as Explorer shows "GB"). */
  readonly totalGb: number;
  readonly freeGb: number;
}

export interface DiskUsage {
  readonly drives: readonly DiskVolume[];
}

/** Fixed values only (no adapter name, SSID, host or address): `BUILTIN_TOOL_RESULT.get_network_status` is trusted. */
export interface NetworkStatus {
  readonly online: boolean;
}

export type SystemRead<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: 'unavailable' };

export interface SystemReader {
  /** Waits `TOP_SAMPLE_MS` (CPU load). */
  summary(): Promise<SystemRead<SystemSummary>>;
  /** Waits `TOP_SAMPLE_MS` (CPU %). `limit` is bounded to 1…`TOP_PROCESSES_MAX`. */
  topProcesses(by: TopBy, limit: number): Promise<SystemRead<TopProcesses>>;
  diskUsage(): SystemRead<DiskUsage>;
  /** Never loads the binding. */
  networkStatus(): SystemRead<NetworkStatus>;
}

const UNAVAILABLE = { ok: false, code: 'unavailable' } as const;
const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const S_PER_MIN = 60;
const PERCENT = 100;
/** One decimal. */
const TENTHS = 10;
const BATTERY_CHARGING = 8;
const BATTERY_NONE = 128;
const POWER_UNKNOWN = 255;
const AC_OFFLINE = 0;
const AC_ONLINE = 1;
/** The System Idle Process: its "CPU time" is idle time. */
const IDLE_PID = 0;
const PID_MAX = 0xffff_ffff;
/** A FILETIME (unsigned 64-bit ticks since 1601, ≈ 1.3e17 today: beyond the safe-integer range, compared only). */
const STAMP_MAX = 2 ** 64;
const DRIVE_LETTER = /^[A-Z]$/;
/** Control, format (bidi, zero-width, tags), line and paragraph separators. */
const UNSAFE_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

const nodeHost: SystemHost = {
  osVersion: () => os.version(),
  cpuModel: () => os.cpus()[0]?.model ?? '',
  cpuCount: () => os.availableParallelism(),
  uptimeS: () => os.uptime(),
};

/** A finite number in 0…`max`, else `null`. */
function amount(value: unknown, max = Number.MAX_SAFE_INTEGER): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max ? value : null;
}

const tenths = (value: number): number => Math.round(value * TENTHS) / TENTHS;
const percentOf = (part: number, whole: number): number => tenths(Math.min(PERCENT, (part / whole) * PERCENT));

/** System text as plain bounded text: NFC, no control or format characters, trimmed, cut to `max`. */
export function cleanName(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return cutText(
    cutText(value, max * 4)
      .normalize('NFC')
      .replace(UNSAFE_TEXT, '')
      .trim(),
    max,
  );
}

function memoryOf(raw: MemoryStatus | null): SystemSummary['memory'] {
  const total = amount(raw?.totalBytes);
  const avail = amount(raw?.availBytes);
  if (total === null || avail === null || total === 0 || avail > total) return null;
  const used = total - avail;
  return { totalMb: Math.round(total / MIB), usedMb: Math.round(used / MIB), usedPercent: percentOf(used, total) };
}

function loadOf(before: CpuTimes | null, after: CpuTimes | null): number | null {
  const d = (key: keyof CpuTimes): number | null => {
    const a = amount(before?.[key]);
    const b = amount(after?.[key]);
    return a === null || b === null || b < a ? null : b - a;
  };
  const idle = d('idle');
  const kernel = d('kernel');
  const user = d('user');
  if (idle === null || kernel === null || user === null) return null;
  const total = kernel + user;
  return total > 0 && idle <= total ? percentOf(total - idle, total) : null;
}

function batteryOf(raw: PowerStatus | null): BatteryState | null {
  const flag = amount(raw?.batteryFlag, POWER_UNKNOWN);
  if (flag === null || flag === POWER_UNKNOWN || (flag & BATTERY_NONE) !== 0) return null;
  const percent = amount(raw?.batteryPercent, PERCENT);
  const ac = raw?.acLine;
  return {
    percent: percent === null ? null : Math.round(percent),
    onAc: ac === AC_ONLINE ? true : ac === AC_OFFLINE ? false : null,
    charging: (flag & BATTERY_CHARGING) !== 0,
  };
}

/** A sampled process: valid name and counters. */
interface Sample {
  readonly name: string;
  readonly usage: ProcessUsage;
}

function validUsage(raw: ProcessUsage | null): ProcessUsage | null {
  const started = amount(raw?.started, STAMP_MAX);
  const cpuTime = amount(raw?.cpuTime);
  const privateBytes = amount(raw?.privateBytes);
  return started === null || cpuTime === null || privateBytes === null ? null : { started, cpuTime, privateBytes };
}

/** `value[key]` of an object from the binding, else `undefined`. */
function fieldOf(value: unknown, key: keyof ProcessEntry): unknown {
  return typeof value === 'object' && value !== null && key in value
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

const validPid = (pid: unknown): pid is number =>
  typeof pid === 'number' && Number.isInteger(pid) && pid > IDLE_PID && pid <= PID_MAX;

const boundedLimit = (limit: number): number =>
  Number.isFinite(limit) ? Math.min(TOP_PROCESSES_MAX, Math.max(1, Math.trunc(limit))) : TOP_PROCESSES_MAX;

export function createSystemReader(deps: SystemReaderDeps): SystemReader {
  const host = deps.host ?? nodeHost;
  const wait = deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const warn =
    deps.warn ??
    ((message: string) => {
      console.warn(message);
    });
  const warned = new Set<string>();
  const warnOnce = (kind: string): void => {
    if (warned.has(kind)) return;
    warned.add(kind);
    warn(`[system] ${kind} failed`);
  };
  let binding: SystemBinding | 'failed' | undefined;

  const native = (): SystemBinding | null => {
    if (binding === undefined) {
      try {
        binding = deps.loadBinding();
      } catch {
        // The error text may carry a path; the kind is enough.
        binding = 'failed';
        warnOnce('reader load');
      }
    }
    return binding === 'failed' ? null : binding;
  };

  /** `fn()`, or `fallback` (+ one warning per kind) when it throws. */
  const attempt = <T>(kind: string, fn: () => T, fallback: T): T => {
    try {
      return fn();
    } catch {
      warnOnce(kind);
      return fallback;
    }
  };
  /** `fn()` of host data; a throw → `null` (+ one warning per kind). */
  const hostValue = <T>(kind: string, fn: () => T): T | null => attempt<T | null>(kind, fn, null);

  return {
    async summary() {
      const b = native();
      if (!b) return UNAVAILABLE;
      const before = attempt('cpu times', () => b.cpuTimes(), null);
      await wait(TOP_SAMPLE_MS);
      const after = attempt('cpu times', () => b.cpuTimes(), null);
      const uptime = amount(hostValue('uptime', () => host.uptimeS()));
      const cpuCount = amount(
        hostValue('cpu count', () => host.cpuCount()),
        PID_MAX,
      );
      return {
        ok: true,
        value: {
          os: cleanName(
            hostValue('os version', () => host.osVersion()),
            SYSTEM_TEXT_MAX,
          ),
          cpuModel: cleanName(
            hostValue('cpu model', () => host.cpuModel()),
            SYSTEM_TEXT_MAX,
          ),
          cpuCount: cpuCount !== null && Number.isInteger(cpuCount) && cpuCount > 0 ? cpuCount : null,
          cpuLoadPercent: loadOf(before, after),
          memory: memoryOf(attempt('memory', () => b.memory(), null)),
          uptimeMinutes: uptime === null ? null : Math.floor(uptime / S_PER_MIN),
          battery: batteryOf(attempt('power', () => b.power(), null)),
        },
      };
    },

    async topProcesses(by, limit) {
      const b = native();
      if (!b) return UNAVAILABLE;
      const list: unknown = attempt('process list', () => b.processes(PROCESS_SCAN_MAX), null);
      if (!Array.isArray(list)) return UNAVAILABLE;
      const entries: readonly unknown[] = list.slice(0, PROCESS_SCAN_MAX);
      const usageOf = (pid: number): ProcessUsage | null =>
        validUsage(attempt('process usage', () => b.processUsage(pid), null));

      const first = new Map<number, Sample>();
      const timesBefore = attempt('cpu times', () => b.cpuTimes(), null);
      for (const entry of entries) {
        const pid = fieldOf(entry, 'pid');
        const name = cleanName(fieldOf(entry, 'name'), PROCESS_NAME_MAX);
        if (!validPid(pid) || name === '' || first.has(pid)) continue;
        const usage = usageOf(pid);
        if (usage) first.set(pid, { name, usage });
      }
      await wait(TOP_SAMPLE_MS);
      const measured: { name: string; cpuTicks: number; privateBytes: number }[] = [];
      for (const [pid, { name, usage }] of first) {
        const now = usageOf(pid);
        if (!now || now.started !== usage.started || now.cpuTime < usage.cpuTime) continue;
        measured.push({ name, cpuTicks: now.cpuTime - usage.cpuTime, privateBytes: now.privateBytes });
      }
      const timesAfter = attempt('cpu times', () => b.cpuTimes(), null);
      const before = amount(timesBefore ? timesBefore.kernel + timesBefore.user : null);
      const after = amount(timesAfter ? timesAfter.kernel + timesAfter.user : null);
      if (before === null || after === null || after <= before) return UNAVAILABLE;
      const systemTicks = after - before;

      const rows = measured
        .map((m) => ({ ...m, cpuPercent: percentOf(m.cpuTicks, systemTicks) }))
        .sort((x, y) =>
          by === 'cpu'
            ? y.cpuPercent - x.cpuPercent || y.privateBytes - x.privateBytes || x.name.localeCompare(y.name)
            : y.privateBytes - x.privateBytes || y.cpuPercent - x.cpuPercent || x.name.localeCompare(y.name),
        )
        .slice(0, boundedLimit(limit))
        .map(({ name, cpuPercent, privateBytes }) => ({ name, cpuPercent, privateMb: Math.round(privateBytes / MIB) }));
      return { ok: true, value: { by, rows, seen: entries.length, skipped: entries.length - measured.length } };
    },

    diskUsage() {
      const b = native();
      if (!b) return UNAVAILABLE;
      const letters = attempt<unknown>('drive list', () => b.fixedDrives(), null);
      if (!Array.isArray(letters)) return UNAVAILABLE;
      const unique = [...new Set(letters.filter((l): l is string => typeof l === 'string' && DRIVE_LETTER.test(l)))];
      const drives: DiskVolume[] = [];
      for (const letter of unique) {
        const space = attempt('disk space', () => b.diskSpace(letter), null);
        const total = amount(space?.totalBytes);
        const free = amount(space?.freeBytes);
        if (total === null || free === null || total === 0 || free > total) continue;
        drives.push({ drive: `${letter}:`, totalGb: tenths(total / GIB), freeGb: tenths(free / GIB) });
      }
      return { ok: true, value: { drives } };
    },

    networkStatus() {
      try {
        // Checked at run time: anything but `true` (a broken binding's answer) reads as offline.
        const online: unknown = deps.isOnline();
        return { ok: true, value: { online: online === true } };
      } catch {
        warnOnce('network status');
        return UNAVAILABLE;
      }
    },
  };
}
