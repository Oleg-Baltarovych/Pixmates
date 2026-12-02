import { describe, expect, it } from 'vitest';
import { TOP_PROCESSES_MAX } from '../../../src/content/ai.ts';
import { createSystemReader } from '../../../src/main/sensors/system.ts';
import {
  bindKernel32,
  createWin32SystemBinding,
  PROCESS_QUERY_LIMITED_INFORMATION,
  TH32CS_SNAPPROCESS,
  type Handle,
  type Kernel32Calls,
  type Out64,
} from '../../../src/main/sensors/system.win32.ts';

const SIZES = { memoryStatus: 64, processEntry: 568, memoryCounters: 80 } as const;
const INVALID_HANDLE_VALUE = -1;

interface FakeProc {
  readonly pid: number;
  readonly name: string;
  /** OpenProcess refuses it (access denied). */
  readonly denied?: boolean;
  readonly timesFail?: boolean;
  readonly timesThrow?: boolean;
  readonly memoryFail?: boolean;
}

/** A fake kernel32 that tracks every handle it hands out, so a test can see which ones are still open. */
function fakeKernel(procs: readonly FakeProc[]) {
  const state = {
    open: new Set<Handle>(),
    next: 100,
    accessAsked: [] as number[],
    snapshotFlags: [] as number[],
    snapshotFails: false,
    nextThrowsAt: -1,
    nextCalls: 0,
  };
  const handle = (): Handle => {
    const h = state.next++;
    state.open.add(h);
    return h;
  };
  const byHandle = new Map<Handle, FakeProc>();
  const cursor = new Map<Handle, number>();
  const set = (o: Out64, v: number | bigint): void => {
    o[0] = v;
  };
  const calls: Kernel32Calls = {
    GlobalMemoryStatusEx: (s) => {
      if (s.dwLength !== SIZES.memoryStatus) return false;
      s.ullTotalPhys = 17_179_869_184;
      s.ullAvailPhys = 2n ** 60n; // beyond the safe range → NaN
      return true;
    },
    GetSystemTimes: (idle, kernel, user) => (set(idle, 1), set(kernel, 2), set(user, 3), true),
    GetSystemPowerStatus: (s) => {
      s.ACLineStatus = 1;
      s.BatteryFlag = 128;
      s.BatteryLifePercent = 255;
      return true;
    },
    CreateToolhelp32Snapshot: (flags) => {
      state.snapshotFlags.push(flags);
      if (state.snapshotFails) return INVALID_HANDLE_VALUE;
      const h = handle();
      cursor.set(h, 0);
      return h;
    },
    Process32FirstW: (snap, entry) => {
      if (entry.dwSize !== SIZES.processEntry) return false;
      cursor.set(snap, 0);
      const p = procs[0];
      if (!p) return false;
      entry.th32ProcessID = p.pid;
      entry.szExeFile = p.name;
      return true;
    },
    Process32NextW: (snap, entry) => {
      if (state.nextCalls++ === state.nextThrowsAt) throw new Error('native fault');
      const i = (cursor.get(snap) ?? 0) + 1;
      cursor.set(snap, i);
      const p = procs[i];
      if (!p) return false;
      entry.th32ProcessID = p.pid;
      entry.szExeFile = p.name;
      return true;
    },
    OpenProcess: (access, _inherit, pid) => {
      state.accessAsked.push(access);
      const p = procs.find((x) => x.pid === pid);
      if (!p || p.denied) return 0;
      const h = handle();
      byHandle.set(h, p);
      return h;
    },
    GetProcessTimes: (h, creation, _exit, kernel, user) => {
      const p = byHandle.get(h);
      if (p?.timesThrow) throw new Error('native fault');
      if (!p || p.timesFail) return false;
      set(creation, 134_000_000_000_000_000n);
      set(kernel, p.pid * 10);
      set(user, 5n);
      return true;
    },
    K32GetProcessMemoryInfo: (h, counters, size) => {
      const p = byHandle.get(h);
      if (!p || p.memoryFail || size !== SIZES.memoryCounters || counters.cb !== size) return false;
      counters.PrivateUsage = p.pid * 1024;
      return true;
    },
    CloseHandle: (h) => state.open.delete(h),
    // A, C, D, E, Z present.
    GetLogicalDrives: () => 0b10_0000_0000_0000_0000_0001_1101,
    GetDriveTypeW: (root) => ({ 'C:\\': 3, 'D:\\': 3, 'E:\\': 2, 'Z:\\': 4 })[root] ?? 1,
    GetDiskFreeSpaceExW: (root, freeToCaller, total, totalFree) => {
      if (root !== 'C:\\') return false;
      set(freeToCaller, 100);
      set(total, 1000);
      set(totalFree, 200);
      return true;
    },
  };
  return { state, calls };
}

describe('bindKernel32: handle discipline and conversions (ADR 016)', () => {
  const procs: FakeProc[] = [
    { pid: 4, name: 'System' },
    { pid: 8, name: 'protected.exe', denied: true },
    { pid: 12, name: 'a.exe', timesFail: true },
    { pid: 16, name: 'b.exe', memoryFail: true },
    { pid: 20, name: 'c.exe', timesThrow: true },
    { pid: 24, name: 'd.exe' },
  ];

  it('opens processes with PROCESS_QUERY_LIMITED_INFORMATION only and closes every handle on every path', () => {
    const { state, calls } = fakeKernel(procs);
    const binding = bindKernel32(calls, SIZES);
    expect(binding.processUsage(4)).toEqual({ started: 134_000_000_000_000_000, cpuTime: 45, privateBytes: 4096 });
    expect(binding.processUsage(8)).toBeNull();
    expect(binding.processUsage(12)).toBeNull();
    expect(binding.processUsage(16)).toBeNull();
    expect(() => binding.processUsage(20)).toThrow('native fault');
    expect(binding.processUsage(999)).toBeNull();
    expect(state.open.size).toBe(0);
    expect(new Set(state.accessAsked)).toEqual(new Set([PROCESS_QUERY_LIMITED_INFORMATION]));
  });

  it('lists pid + exe name from one process snapshot, stops at max and closes the snapshot (also on a throw)', () => {
    const { state, calls } = fakeKernel(procs);
    const binding = bindKernel32(calls, SIZES);
    expect(binding.processes(100)).toEqual(procs.map(({ pid, name }) => ({ pid, name })));
    expect(binding.processes(2)).toEqual([
      { pid: 4, name: 'System' },
      { pid: 8, name: 'protected.exe' },
    ]);
    expect(state.open.size).toBe(0);
    state.nextThrowsAt = state.nextCalls + 1;
    expect(() => binding.processes(100)).toThrow('native fault');
    expect(state.open.size).toBe(0);
    expect(new Set(state.snapshotFlags)).toEqual(new Set([TH32CS_SNAPPROCESS]));
    state.snapshotFails = true;
    expect(binding.processes(100)).toBeNull();
    expect(state.open.size).toBe(0);
  });

  it('sets the struct size fields; 64-bit values beyond the safe range become NaN (the reader drops them)', () => {
    const binding = bindKernel32(fakeKernel([]).calls, SIZES);
    const memory = binding.memory();
    expect(memory?.totalBytes).toBe(17_179_869_184);
    expect(memory?.availBytes).toBeNaN();
    expect(binding.cpuTimes()).toEqual({ idle: 1, kernel: 2, user: 3 });
    expect(binding.power()).toEqual({ acLine: 1, batteryFlag: 128, batteryPercent: 255 });
    expect(bindKernel32(fakeKernel([]).calls, { ...SIZES, memoryStatus: 1 }).memory()).toBeNull();
  });

  it('fixed drives only (no removable, network or other), space = free to the caller and total', () => {
    const binding = bindKernel32(fakeKernel([]).calls, SIZES);
    expect(binding.fixedDrives()).toEqual(['C', 'D']);
    expect(binding.diskSpace('C')).toEqual({ totalBytes: 1000, freeBytes: 100 });
    expect(binding.diskSpace('D')).toBeNull();
  });
});

// The real koffi binding on this machine, through the reader: process names and sizes vary per machine, so only
// shapes and bounds are asserted (and nothing is printed).
describe.runIf(process.platform === 'win32')('Win32 system binding (real machine)', () => {
  it('reads summary, top processes and disks through the real calls', async () => {
    const binding = createWin32SystemBinding();
    expect(createWin32SystemBinding()).toBe(binding);
    // A short real gap: system times tick every ≈ 15.6 ms, so an immediate second sample can show no change.
    const reader = createSystemReader({
      loadBinding: () => binding,
      isOnline: () => true,
      wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms / 10)),
    });

    const summary = await reader.summary();
    if (!summary.ok) throw new Error('summary unavailable');
    expect(summary.value.memory?.totalMb).toBeGreaterThan(0);
    expect(summary.value.cpuCount).toBeGreaterThan(0);
    expect(summary.value.os.length).toBeGreaterThan(0);

    const top = await reader.topProcesses('ram', TOP_PROCESSES_MAX);
    if (!top.ok) throw new Error('process list unavailable');
    expect(top.value.seen).toBeGreaterThan(top.value.rows.length);
    expect(top.value.rows.length).toBeGreaterThan(0);
    expect(top.value.rows.length).toBeLessThanOrEqual(TOP_PROCESSES_MAX);
    for (const row of top.value.rows) {
      expect(row.name.length).toBeGreaterThan(0);
      expect(row.privateMb).toBeGreaterThanOrEqual(0);
      expect(row.cpuPercent).toBeGreaterThanOrEqual(0);
      expect(row.cpuPercent).toBeLessThanOrEqual(100);
    }

    const disks = reader.diskUsage();
    if (!disks.ok) throw new Error('disks unavailable');
    expect(disks.value.drives.length).toBeGreaterThan(0);
    for (const drive of disks.value.drives) expect(drive.freeGb).toBeLessThanOrEqual(drive.totalGb);
  });
});
