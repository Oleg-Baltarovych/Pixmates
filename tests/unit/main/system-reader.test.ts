import { describe, expect, it, vi } from 'vitest';
import {
  PROCESS_NAME_MAX,
  PROCESS_SCAN_MAX,
  SYSTEM_TEXT_MAX,
  TOP_PROCESSES_MAX,
  TOP_SAMPLE_MS,
} from '../../../src/content/ai.ts';
import {
  createSystemReader,
  type CpuTimes,
  type ProcessUsage,
  type SystemBinding,
  type SystemHost,
  type SystemReaderDeps,
} from '../../../src/main/sensors/system.ts';

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

interface FakeProcess {
  readonly pid: number;
  readonly name: string;
  /** Usage at the first and the second snapshot; `null` = OpenProcess refused (access denied) or gone. */
  readonly before: ProcessUsage | null;
  readonly after: ProcessUsage | null;
}

const usage = (cpuTime: number, privateBytes: number, started = 1): ProcessUsage => ({
  started,
  cpuTime,
  privateBytes,
});
const proc = (pid: number, name: string, cpuBefore: number, cpuAfter: number, privateBytes: number): FakeProcess => ({
  pid,
  name,
  before: usage(cpuBefore, privateBytes),
  after: usage(cpuAfter, privateBytes),
});

/**
 * A fake binding with two phases: everything read before `wait` returns the `before` values, after it the `after` ones
 * (the reader's wait is the only thing that moves the phase). System times: 10 000 000 ticks (1 s on one core × 10)
 * pass between the phases, 25 % of them idle.
 */
function fakeBinding(processes: readonly FakeProcess[] = []) {
  const state = {
    phase: 0 as 0 | 1,
    memory: { totalBytes: 16 * GIB, availBytes: 4 * GIB } as unknown,
    times: [
      { idle: 1_000, kernel: 2_000, user: 1_000 },
      { idle: 1_000 + 2_500_000, kernel: 2_000 + 6_000_000, user: 1_000 + 4_000_000 },
    ] as unknown[],
    power: { acLine: 0, batteryFlag: 1, batteryPercent: 76 } as unknown,
    drives: ['C', 'D'] as unknown,
    disks: new Map<string, unknown>([
      ['C', { totalBytes: 512 * GIB, freeBytes: 128 * GIB }],
      ['D', { totalBytes: 1024 * GIB, freeBytes: 1000 * GIB }],
    ]),
    processes,
    listMax: [] as number[],
    usageCalls: 0,
    throws: new Set<keyof SystemBinding>(),
  };
  const guard = (kind: keyof SystemBinding): void => {
    if (state.throws.has(kind)) throw new Error(`${kind} failed`);
  };
  // The declared return types; the reader still checks every value at run time.
  const binding: SystemBinding = {
    memory: () => (guard('memory'), state.memory as ReturnType<SystemBinding['memory']>),
    cpuTimes: () => (guard('cpuTimes'), state.times[state.phase] as CpuTimes),
    power: () => (guard('power'), state.power as ReturnType<SystemBinding['power']>),
    processes: (max) => {
      guard('processes');
      state.listMax.push(max);
      return state.processes.map(({ pid, name }) => ({ pid, name })).slice(0, max);
    },
    processUsage: (pid) => {
      guard('processUsage');
      state.usageCalls++;
      const found = state.processes.find((p) => p.pid === pid);
      return found ? (state.phase === 0 ? found.before : found.after) : null;
    },
    fixedDrives: () => (guard('fixedDrives'), state.drives as readonly string[]),
    diskSpace: (letter) => (
      guard('diskSpace'),
      (state.disks.get(letter) ?? null) as ReturnType<SystemBinding['diskSpace']>
    ),
  };
  return { state, binding };
}

const host: SystemHost = {
  osVersion: () => 'Windows 11 Pro',
  cpuModel: () => 'Some CPU 8-Core',
  cpuCount: () => 16,
  uptimeS: () => 3 * 3600 + 125,
};

function makeReader(processes: readonly FakeProcess[] = [], overrides: Partial<SystemReaderDeps> = {}) {
  const fake = fakeBinding(processes);
  const loadBinding = vi.fn(() => fake.binding);
  const warn = vi.fn<(message: string) => void>();
  const waits: number[] = [];
  const reader = createSystemReader({
    loadBinding,
    isOnline: () => true,
    host,
    warn,
    wait: (ms) => {
      waits.push(ms);
      fake.state.phase = 1;
      return Promise.resolve();
    },
    ...overrides,
  });
  return { reader, fake, loadBinding, warn, waits };
}

describe('system reader: lazy, on demand (ADR 016)', () => {
  it('loads nothing until the first call that needs the binding, then reuses it', async () => {
    const { reader, loadBinding } = makeReader();
    expect(loadBinding).not.toHaveBeenCalled();
    expect(reader.networkStatus()).toEqual({ ok: true, value: { online: true } });
    expect(loadBinding).not.toHaveBeenCalled();
    await reader.summary();
    reader.diskUsage();
    await reader.topProcesses('cpu', 5);
    expect(loadBinding).toHaveBeenCalledTimes(1);
  });

  it('creating the reader starts no timer and touches no binding or host (nothing at idle)', () => {
    vi.useFakeTimers();
    try {
      const touched = vi.fn();
      const loadBinding = vi.fn((): SystemBinding => {
        throw new Error('not expected');
      });
      createSystemReader({
        loadBinding,
        isOnline: () => (touched(), true),
        host: {
          osVersion: () => (touched(), ''),
          cpuModel: () => (touched(), ''),
          cpuCount: () => (touched(), 1),
          uptimeS: () => (touched(), 0),
        },
      });
      expect(vi.getTimerCount()).toBe(0);
      expect(loadBinding).not.toHaveBeenCalled();
      expect(touched).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a binding that fails to load makes the binding tools unavailable, warns once and never retries', async () => {
    const loadBinding = vi.fn((): SystemBinding => {
      throw new Error('koffi missing at C:\\Users\\someone');
    });
    const { reader, warn } = makeReader([], { loadBinding });
    expect(await reader.summary()).toEqual({ ok: false, code: 'unavailable' });
    expect(await reader.topProcesses('ram', 3)).toEqual({ ok: false, code: 'unavailable' });
    expect(reader.diskUsage()).toEqual({ ok: false, code: 'unavailable' });
    expect(reader.networkStatus()).toEqual({ ok: true, value: { online: true } });
    expect(loadBinding).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatch(/^\[system\] /);
    expect(warn.mock.calls[0]?.[0]).not.toContain('someone');
  });
});

describe('system reader: summary', () => {
  it('reports memory, CPU load from two system-time samples TOP_SAMPLE_MS apart, uptime and battery', async () => {
    const { reader, waits } = makeReader();
    const result = await reader.summary();
    expect(waits).toEqual([TOP_SAMPLE_MS]);
    expect(result).toEqual({
      ok: true,
      value: {
        os: 'Windows 11 Pro',
        cpuModel: 'Some CPU 8-Core',
        cpuCount: 16,
        // 2.5 M idle of 10 M busy + idle ticks.
        cpuLoadPercent: 75,
        memory: { totalMb: 16 * 1024, usedMb: 12 * 1024, usedPercent: 75 },
        uptimeMinutes: 182,
        battery: { percent: 76, onAc: false, charging: false },
      },
    });
  });

  it('no system battery → battery null; unknown fields → null', async () => {
    const { reader, fake } = makeReader();
    fake.state.power = { acLine: 1, batteryFlag: 128, batteryPercent: 255 };
    expect(await reader.summary()).toMatchObject({ ok: true, value: { battery: null } });
    fake.state.phase = 0;
    fake.state.power = { acLine: 255, batteryFlag: 8, batteryPercent: 255 };
    expect(await reader.summary()).toMatchObject({
      ok: true,
      value: { battery: { percent: null, onAc: null, charging: true } },
    });
  });

  it.each([
    ['NaN total', { totalBytes: Number.NaN, availBytes: 1 }],
    ['available above total', { totalBytes: GIB, availBytes: 2 * GIB }],
    ['negative', { totalBytes: -1, availBytes: 0 }],
    ['zero total', { totalBytes: 0, availBytes: 0 }],
    ['not a number', { totalBytes: '16', availBytes: 1 }],
    ['null', null],
  ])('invalid memory (%s) → memory null, the rest still reported', async (_label, memory) => {
    const { reader, fake } = makeReader();
    fake.state.memory = memory;
    expect(await reader.summary()).toMatchObject({ ok: true, value: { memory: null, cpuLoadPercent: 75 } });
  });

  it('system times that go backwards, are missing or not finite → CPU load null', async () => {
    const backwards = makeReader();
    backwards.fake.state.times = [
      { idle: 10, kernel: 10, user: 10 },
      { idle: 5, kernel: 5, user: 5 },
    ];
    expect(await backwards.reader.summary()).toMatchObject({ ok: true, value: { cpuLoadPercent: null } });
    const missing = makeReader();
    missing.fake.state.times = [null, null];
    expect(await missing.reader.summary()).toMatchObject({ ok: true, value: { cpuLoadPercent: null } });
    const infinite = makeReader();
    infinite.fake.state.times = [
      { idle: 0, kernel: 0, user: 0 },
      { idle: 0, kernel: Number.POSITIVE_INFINITY, user: 0 },
    ];
    expect(await infinite.reader.summary()).toMatchObject({ ok: true, value: { cpuLoadPercent: null } });
  });

  it('a throwing call degrades only its field and warns once per kind', async () => {
    const { reader, fake, warn } = makeReader();
    fake.state.throws.add('power');
    fake.state.throws.add('memory');
    await reader.summary();
    fake.state.phase = 0;
    const result = await reader.summary();
    expect(result).toMatchObject({ ok: true, value: { battery: null, memory: null, cpuLoadPercent: 75 } });
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('host strings are cleaned (NFC, no control / bidi / zero-width) and capped; bad numbers → null', async () => {
    const { reader } = makeReader([], {
      host: {
        osVersion: () => `Win\u202edows\u0000 1\u200b1 ${'x'.repeat(500)}`,
        cpuModel: () => 'Cafe\u0301\nCPU',
        cpuCount: () => Number.NaN,
        uptimeS: () => -5,
      },
    });
    const result = await reader.summary();
    if (!result.ok) throw new Error('expected a summary');
    expect(result.value.os.startsWith('Windows 11 x')).toBe(true);
    expect(result.value.os.length).toBe(SYSTEM_TEXT_MAX);
    expect(result.value.cpuModel).toBe('Caf\u00e9CPU');
    expect(result.value.cpuCount).toBeNull();
    expect(result.value.uptimeMinutes).toBeNull();
  });
});

describe('system reader: top processes', () => {
  // 10 M system ticks pass between the snapshots: 1 M process ticks = 10 %.
  const set = [
    proc(4, 'System', 0, 100_000, 1 * MIB),
    proc(100, 'game.exe', 0, 4_000_000, 900 * MIB),
    proc(200, 'editor.exe', 50, 1_000_050, 2_000 * MIB),
    proc(300, 'idle.exe', 7, 7, 10 * MIB),
  ];

  it('CPU % comes from two snapshots TOP_SAMPLE_MS apart, sorted by CPU, with private MB', async () => {
    const { reader, waits } = makeReader(set);
    const result = await reader.topProcesses('cpu', 3);
    expect(waits).toEqual([TOP_SAMPLE_MS]);
    expect(result).toEqual({
      ok: true,
      value: {
        by: 'cpu',
        rows: [
          { name: 'game.exe', cpuPercent: 40, privateMb: 900 },
          { name: 'editor.exe', cpuPercent: 10, privateMb: 2_000 },
          { name: 'System', cpuPercent: 1, privateMb: 1 },
        ],
        seen: 4,
        skipped: 0,
      },
    });
  });

  it('sorts by private memory for `ram`', async () => {
    const { reader } = makeReader(set);
    const result = await reader.topProcesses('ram', 2);
    expect(result).toMatchObject({ ok: true, value: { by: 'ram' } });
    if (!result.ok) throw new Error('expected rows');
    expect(result.value.rows.map((row) => row.name)).toEqual(['editor.exe', 'game.exe']);
  });

  it('skips processes that refuse access, exit, or whose pid was reused between the snapshots', async () => {
    const { reader } = makeReader([
      { pid: 8, name: 'protected.exe', before: null, after: null },
      { pid: 9, name: 'exited.exe', before: usage(0, MIB), after: null },
      { pid: 10, name: 'reused.exe', before: usage(0, MIB, 1), after: usage(10, MIB, 2) },
      proc(11, 'ok.exe', 0, 0, MIB),
    ]);
    const result = await reader.topProcesses('cpu', 10);
    expect(result).toEqual({
      ok: true,
      value: { by: 'cpu', rows: [{ name: 'ok.exe', cpuPercent: 0, privateMb: 1 }], seen: 4, skipped: 3 },
    });
  });

  it('accepts real FILETIME start stamps (beyond the safe-integer range) and compares them', async () => {
    const stamp = 134_000_000_000_000_000; // ≈ 2025 in 100-ns ticks since 1601
    const { reader } = makeReader([
      { pid: 30, name: 'real.exe', before: usage(0, MIB, stamp), after: usage(1_000_000, MIB, stamp) },
      { pid: 31, name: 'reused.exe', before: usage(0, MIB, stamp), after: usage(0, MIB, stamp + 1e6) },
    ]);
    expect(await reader.topProcesses('cpu', 10)).toEqual({
      ok: true,
      value: { by: 'cpu', rows: [{ name: 'real.exe', cpuPercent: 10, privateMb: 1 }], seen: 2, skipped: 1 },
    });
  });

  it('skips the idle pseudo-process (pid 0) and invalid entries; names are cleaned and capped', async () => {
    const { reader } = makeReader([
      proc(0, '[System Process]', 0, 9_000_000, 0),
      proc(-1, 'negative.exe', 0, 0, MIB),
      proc(1.5, 'fraction.exe', 0, 0, MIB),
      proc(20, '\u202e\u0007\u200b', 0, 0, MIB),
      proc(21, `evil\u202egnp.exe\n${'a'.repeat(300)}`, 0, 0, MIB),
      { pid: 22, name: 'nan.exe', before: usage(Number.NaN, MIB), after: usage(1, MIB) },
      { pid: 23, name: 'back.exe', before: usage(50, MIB), after: usage(10, MIB) },
      { pid: 24, name: 'mem.exe', before: usage(0, -1), after: usage(0, -1) },
    ]);
    const result = await reader.topProcesses('cpu', 10);
    if (!result.ok) throw new Error('expected rows');
    expect(result.value.seen).toBe(8);
    expect(result.value.rows).toHaveLength(1);
    const [row] = result.value.rows;
    expect(row?.name.startsWith('evilgnp.exeaaa')).toBe(true);
    expect(row?.name).toHaveLength(PROCESS_NAME_MAX);
    expect(result.value.skipped).toBe(7);
  });

  it('CPU % is clamped to 0…100', async () => {
    const { reader } = makeReader([proc(5, 'hog.exe', 0, 50_000_000, MIB)]);
    expect(await reader.topProcesses('cpu', 1)).toMatchObject({
      ok: true,
      value: { rows: [{ name: 'hog.exe', cpuPercent: 100 }] },
    });
  });

  it('limit is bounded to 1…TOP_PROCESSES_MAX and the snapshot to PROCESS_SCAN_MAX entries', async () => {
    const many = Array.from({ length: 30 }, (_, i) => proc(i + 1, `p${String(i)}.exe`, 0, i, MIB));
    const { reader, fake } = makeReader(many);
    for (const [limit, rows] of [
      [50, TOP_PROCESSES_MAX],
      [0, 1],
      [-3, 1],
      [Number.NaN, TOP_PROCESSES_MAX],
      [2.7, 2],
    ] as const) {
      fake.state.phase = 0;
      const result = await reader.topProcesses('cpu', limit);
      if (!result.ok) throw new Error('expected rows');
      expect(result.value.rows).toHaveLength(rows);
    }
    expect(new Set(fake.state.listMax)).toEqual(new Set([PROCESS_SCAN_MAX]));
  });

  it('a binding whose list fails, throws or whose system times fail → unavailable', async () => {
    const failed = makeReader(set);
    failed.fake.binding.processes = () => null;
    expect(await failed.reader.topProcesses('cpu', 3)).toEqual({ ok: false, code: 'unavailable' });
    const throws = makeReader(set);
    throws.fake.state.throws.add('processes');
    expect(await throws.reader.topProcesses('cpu', 3)).toEqual({ ok: false, code: 'unavailable' });
    expect(throws.warn).toHaveBeenCalledTimes(1);
    const times = makeReader(set);
    times.fake.state.times = [null, null];
    expect(await times.reader.topProcesses('ram', 3)).toEqual({ ok: false, code: 'unavailable' });
  });

  it('a process whose usage call throws is skipped, not fatal', async () => {
    const { reader, fake } = makeReader(set);
    fake.state.throws.add('processUsage');
    expect(await reader.topProcesses('cpu', 3)).toEqual({
      ok: true,
      value: { by: 'cpu', rows: [], seen: 4, skipped: 4 },
    });
  });
});

describe('system reader: disks and network', () => {
  it('lists fixed drives with total / free GiB (one decimal)', () => {
    const { reader } = makeReader();
    expect(reader.diskUsage()).toEqual({
      ok: true,
      value: {
        drives: [
          { drive: 'C:', totalGb: 512, freeGb: 128 },
          { drive: 'D:', totalGb: 1024, freeGb: 1000 },
        ],
      },
    });
  });

  it('drops invalid letters, duplicates and drives whose space is unreadable or inconsistent', () => {
    const { reader, fake } = makeReader();
    fake.state.drives = ['C', 'C', 'c', 'AB', '1', 'E', 'F', 'G'];
    fake.state.disks.set('E', null);
    fake.state.disks.set('F', { totalBytes: GIB, freeBytes: 2 * GIB });
    fake.state.disks.set('G', { totalBytes: 1.5 * GIB, freeBytes: 0.25 * GIB });
    expect(reader.diskUsage()).toEqual({
      ok: true,
      value: {
        drives: [
          { drive: 'C:', totalGb: 512, freeGb: 128 },
          { drive: 'G:', totalGb: 1.5, freeGb: 0.3 },
        ],
      },
    });
  });

  it('a drive list that is not a list or throws → unavailable', () => {
    const { reader, fake } = makeReader();
    fake.state.drives = 'C';
    expect(reader.diskUsage()).toEqual({ ok: false, code: 'unavailable' });
    fake.state.throws.add('fixedDrives');
    expect(reader.diskUsage()).toEqual({ ok: false, code: 'unavailable' });
  });

  it('network status is only the online flag (no adapter, SSID, host or address), never the binding', () => {
    const offline = makeReader([], { isOnline: () => false });
    expect(offline.reader.networkStatus()).toEqual({ ok: true, value: { online: false } });
    const odd = makeReader([], { isOnline: () => 'yes' as unknown as boolean }); // a broken binding's answer
    expect(odd.reader.networkStatus()).toEqual({ ok: true, value: { online: false } });
    const throws = makeReader([], {
      isOnline: () => {
        throw new Error('net failed');
      },
    });
    expect(throws.reader.networkStatus()).toEqual({ ok: false, code: 'unavailable' });
    expect(offline.loadBinding).not.toHaveBeenCalled();
  });
});
