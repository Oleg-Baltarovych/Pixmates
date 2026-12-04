import { describe, expect, it, vi } from 'vitest';
import {
  PROCESS_NAME_MAX,
  PROCESS_SCAN_MAX,
  PROCESS_YIELD_EVERY,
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
 * (the reader's wait is the only thing that moves the phase). System times: 16 CPUs × 1 s = 160 000 000 ticks pass
 * between the phases, 25 % of them idle; so 1 s of one core (10 000 000 process ticks) reads 6.25 % ≈ 6.3 %.
 * `processes` ignores `max` (the reader must cut the list itself).
 */
function fakeBinding(processes: readonly FakeProcess[] = []) {
  const state = {
    phase: 0 as 0 | 1,
    memory: { totalBytes: 16 * GIB, availBytes: 4 * GIB } as unknown,
    times: [
      { idle: 1_000, kernel: 2_000, user: 1_000 },
      { idle: 1_000 + 40_000_000, kernel: 2_000 + 96_000_000, user: 1_000 + 64_000_000 },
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
  const byPid = new Map(processes.map((p) => [p.pid, p]));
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
      return state.processes.map(({ pid, name }) => ({ pid, name }));
    },
    processUsage: (pid) => {
      guard('processUsage');
      state.usageCalls++;
      const found = byPid.get(pid);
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
    const { reader, warn, waits } = makeReader([], { loadBinding });
    // Only the binding parts degrade (ADR 016): the Node-derived summary fields stay, with no sampling wait.
    expect(await reader.summary()).toEqual({
      ok: true,
      value: {
        os: 'Windows 11 Pro',
        cpuModel: 'Some CPU 8-Core',
        cpuCount: 16,
        cpuLoadPercent: null,
        memory: null,
        uptimeMinutes: 182,
        battery: null,
      },
    });
    expect(waits).toEqual([]);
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
  it('concurrent calls share one in-flight sample (one wait); a later call samples again', async () => {
    const { reader, waits } = makeReader();
    const [a, b] = await Promise.all([reader.summary(), reader.summary()]);
    expect(waits).toHaveLength(1);
    expect(b).toEqual(a);
    await reader.summary();
    expect(waits).toHaveLength(2);
  });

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
        // 40 M idle of 160 M busy + idle ticks.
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

  it('system times beyond the safe-integer range (long uptime × many cores) still give the load', async () => {
    const { reader, fake } = makeReader();
    // 2^60 is exact as a double, and the deltas are multiples of its spacing (2^9 at the 2^61 sum).
    const base = 2 ** 60;
    fake.state.times = [
      { idle: base, kernel: base, user: base },
      { idle: base + 40_000_000, kernel: base + 96_000_000, user: base + 64_000_000 },
    ];
    expect(await reader.summary()).toMatchObject({ ok: true, value: { cpuLoadPercent: 75 } });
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
        cpuModel: () => 'Cafe\u0301\nCPU\ufe0f\u115f',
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

  it('a CPU count beyond any real machine → null', async () => {
    const { reader } = makeReader([], { host: { ...host, cpuCount: () => 1_000_000 } });
    expect(await reader.summary()).toMatchObject({ ok: true, value: { cpuCount: null } });
  });
});

describe('system reader: top processes', () => {
  // 160 M system ticks (16 CPUs × 1 s) pass between the snapshots: 16 M process ticks = 10 %.
  const set = [
    proc(4, 'System', 0, 1_600_000, 1 * MIB),
    proc(100, 'game.exe', 0, 40_000_000, 900 * MIB),
    proc(200, 'editor.exe', 50, 16_000_050, 2_000 * MIB),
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
          { name: 'game.exe', cpuPercent: 25, privateMb: 900 },
          { name: 'editor.exe', cpuPercent: 10, privateMb: 2_000 },
          { name: 'System', cpuPercent: 1, privateMb: 1 },
        ],
        seen: 4,
        skipped: 0,
        truncated: false,
      },
    });
  });

  it('the system window matches the per-process window, however long each process call takes', async () => {
    // A clocked binding: wall time (100-ns ticks) advances on every process call and by TOP_SAMPLE_MS on the wait.
    // busy.exe keeps one of 16 cores busy the whole time, so it reads 1/16 = 6.25 % ≈ 6.3 % whatever the stall.
    const cpus = 16;
    const perCall = 5_000_000; // an exaggerated 0.5 s per call
    let clock = 0;
    const pids = Array.from({ length: 20 }, (_, i) => i + 1);
    const binding: SystemBinding = {
      ...fakeBinding().binding,
      cpuTimes: () => ({ idle: clock * (cpus - 1), kernel: clock * (cpus - 1), user: clock }),
      processes: () => pids.map((pid) => ({ pid, name: pid === 1 ? 'busy.exe' : `p${String(pid)}.exe` })),
      processUsage: (pid) => {
        clock += perCall;
        return { started: 1, cpuTime: pid === 1 ? clock : 0, privateBytes: MIB };
      },
    };
    const { reader } = makeReader([], {
      loadBinding: () => binding,
      wait: (ms) => {
        clock += ms * 10_000;
        return Promise.resolve();
      },
    });
    const result = await reader.topProcesses('cpu', 1);
    expect(result).toMatchObject({ ok: true, value: { rows: [{ name: 'busy.exe', cpuPercent: 6.3 }] } });
  });

  it('ties are ordered by name code units (deterministic, locale-free)', async () => {
    const { reader } = makeReader([
      proc(1, 'b.exe', 0, 0, MIB),
      proc(2, 'a.exe', 0, 0, MIB),
      proc(3, 'B.exe', 0, 0, MIB),
    ]);
    const result = await reader.topProcesses('ram', 3);
    if (!result.ok) throw new Error('expected rows');
    expect(result.value.rows.map((row) => row.name)).toEqual(['B.exe', 'a.exe', 'b.exe']);
  });

  it('concurrent calls share one sample; each gets its own order and limit', async () => {
    const { reader, fake, waits } = makeReader(set);
    const [cpu, ram] = await Promise.all([reader.topProcesses('cpu', 1), reader.topProcesses('ram', 2)]);
    expect(fake.state.listMax).toHaveLength(1);
    expect(waits).toHaveLength(1);
    expect(cpu).toMatchObject({ ok: true, value: { by: 'cpu', rows: [{ name: 'game.exe' }] } });
    expect(ram).toMatchObject({ ok: true, value: { by: 'ram', rows: [{ name: 'editor.exe' }, { name: 'game.exe' }] } });
    fake.state.phase = 0;
    await reader.topProcesses('cpu', 1);
    expect(fake.state.listMax).toHaveLength(2);
  });

  it('yields to the event loop every PROCESS_YIELD_EVERY processes (no long main-thread stall)', async () => {
    const many = Array.from({ length: PROCESS_YIELD_EVERY * 3 }, (_, i) => proc(i + 1, `p${String(i)}.exe`, 0, i, MIB));
    const { reader, fake } = makeReader(many);
    let callsWhenOtherWorkRan = -1;
    // Queued first: without a yield the whole sample (the fake wait resolves at once) runs before it.
    setImmediate(() => {
      callsWhenOtherWorkRan = fake.state.usageCalls;
    });
    await reader.topProcesses('cpu', 1);
    expect(callsWhenOtherWorkRan).toBe(PROCESS_YIELD_EVERY);
    expect(fake.state.usageCalls).toBe(many.length * 2);
  });

  it('dispose cancels a pending sample (its timer cleared) and later calls are unavailable', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const fake = fakeBinding(set);
      const reader = createSystemReader({ loadBinding: () => fake.binding, isOnline: () => true, host });
      const pending = reader.topProcesses('cpu', 3);
      const summary = reader.summary();
      await vi.waitFor(() => {
        expect(vi.getTimerCount()).toBe(2);
      });
      reader.dispose();
      expect(await pending).toEqual({ ok: false, code: 'unavailable' });
      expect(await summary).toMatchObject({ ok: true, value: { cpuLoadPercent: null } });
      expect(vi.getTimerCount()).toBe(0);
      expect(await reader.topProcesses('cpu', 3)).toEqual({ ok: false, code: 'unavailable' });
      expect(reader.diskUsage()).toEqual({ ok: false, code: 'unavailable' });
    } finally {
      vi.useRealTimers();
    }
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
      value: {
        by: 'cpu',
        rows: [{ name: 'ok.exe', cpuPercent: 0, privateMb: 1 }],
        seen: 4,
        skipped: 3,
        truncated: false,
      },
    });
  });

  it('accepts real FILETIME start stamps (beyond the safe-integer range) and compares them', async () => {
    const stamp = 134_000_000_000_000_000; // ≈ 2025 in 100-ns ticks since 1601
    const { reader } = makeReader([
      { pid: 30, name: 'real.exe', before: usage(0, MIB, stamp), after: usage(16_000_000, MIB, stamp) },
      { pid: 31, name: 'reused.exe', before: usage(0, MIB, stamp), after: usage(0, MIB, stamp + 1e6) },
    ]);
    expect(await reader.topProcesses('cpu', 10)).toEqual({
      ok: true,
      value: {
        by: 'cpu',
        rows: [{ name: 'real.exe', cpuPercent: 10, privateMb: 1 }],
        seen: 2,
        skipped: 1,
        truncated: false,
      },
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
      // Only default-ignorable characters (Mongolian vowel separator, variation selector, Hangul filler, ZWJ): empty.
      proc(25, '\u180e\ufe0f\u115f\u200d', 0, 0, MIB),
      // A lone surrogate becomes U+FFFD (well-formed text only).
      proc(26, 'lone\ud800.exe', 0, 0, 0),
    ]);
    const result = await reader.topProcesses('cpu', 10);
    if (!result.ok) throw new Error('expected rows');
    expect(result.value.seen).toBe(10);
    expect(result.value.rows).toHaveLength(2);
    const [row, lone] = result.value.rows;
    expect(row?.name.startsWith('evilgnp.exeaaa')).toBe(true);
    expect(row?.name).toHaveLength(PROCESS_NAME_MAX);
    expect(lone?.name).toBe('lone\ufffd.exe');
    expect(result.value.skipped).toBe(8);
  });

  it('CPU % is clamped to 0…100', async () => {
    const { reader } = makeReader([proc(5, 'hog.exe', 0, 500_000_000, MIB)]);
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
  });

  it('reads at most PROCESS_SCAN_MAX snapshot entries and flags a longer list as truncated', async () => {
    const many = Array.from({ length: PROCESS_SCAN_MAX + 5 }, (_, i) => proc(i + 1, `p${String(i)}.exe`, 0, 0, MIB));
    const { reader, fake } = makeReader(many);
    const result = await reader.topProcesses('cpu', 1);
    expect(result).toMatchObject({ ok: true, value: { seen: PROCESS_SCAN_MAX, skipped: 0, truncated: true } });
    // One more than the cap is asked for: that is how a longer list is told from one of exactly the cap.
    expect(fake.state.listMax).toEqual([PROCESS_SCAN_MAX + 1]);
    expect(fake.state.usageCalls).toBe(PROCESS_SCAN_MAX * 2);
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
      value: { by: 'cpu', rows: [], seen: 4, skipped: 4, truncated: false },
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
