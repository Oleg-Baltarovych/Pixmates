// Win32 `SystemBinding` over koffi FFI (ADR 016). Only kernel32 calls, loaded by bare name — a KnownDLL, already
// mapped into every process, so `LoadLibraryW` returns that module and never searches a directory (ADR 014 m1).
// Read-only queries: processes are opened with `PROCESS_QUERY_LIMITED_INFORMATION` alone (no VM read, no terminate),
// and every handle is closed in a `finally`. No titles, no command lines, no paths: the Toolhelp entry gives the exe
// name, which is all that leaves this file. Win32 `BOOL` is a 32-bit int (any non-zero = success): it is declared
// `int` and compared `!== 0`, never as a C `bool` (one byte, which would misread a non-zero whose low byte is 0).
// `bindKernel32` holds the logic over plain functions so the handle discipline is tested with a fake;
// `createWin32SystemBinding` loads koffi on the first call only.
import { loadKoffi } from './koffi.ts';
import type {
  CpuTimes,
  DiskSpace,
  MemoryStatus,
  PowerStatus,
  ProcessEntry,
  ProcessUsage,
  SystemBinding,
} from './system.ts';

/**
 * A kernel object handle as koffi returns an `intptr` (0 or `INVALID_HANDLE_VALUE` on failure): a Number, or a BigInt
 * when it does not fit one. Passed back to kernel32 as it came.
 */
export type Handle = number | bigint;
/** Win32 `BOOL`: 0 = failure, any other value = success. */
export type Bool = number;
/** A 64-bit out value: koffi gives a Number, or a BigInt when it does not fit. */
export type Out64 = [number | bigint];

/** `MEMORYSTATUSEX` (`dwLength` in, the rest out). */
export interface MemoryStatusEx {
  dwLength: number;
  ullTotalPhys?: number | bigint;
  ullAvailPhys?: number | bigint;
}

/** `SYSTEM_POWER_STATUS`. */
export interface SystemPowerStatus {
  ACLineStatus?: number;
  BatteryFlag?: number;
  BatteryLifePercent?: number;
}

/** `PROCESSENTRY32W` (`dwSize` in, the rest out). */
export interface ProcessEntry32 {
  dwSize: number;
  th32ProcessID?: number;
  szExeFile?: string;
}

/** `PROCESS_MEMORY_COUNTERS_EX` (`cb` in, the rest out). */
export interface MemoryCounters {
  cb: number;
  PrivateUsage?: number | bigint;
}

/** The kernel32 functions the binding calls, each narrowed to its C prototype (koffi types them as `any`). */
export interface Kernel32Calls {
  GlobalMemoryStatusEx(status: MemoryStatusEx): Bool;
  GetSystemTimes(idle: Out64, kernel: Out64, user: Out64): Bool;
  GetSystemPowerStatus(status: SystemPowerStatus): Bool;
  CreateToolhelp32Snapshot(flags: number, pid: number): Handle;
  Process32FirstW(snapshot: Handle, entry: ProcessEntry32): Bool;
  Process32NextW(snapshot: Handle, entry: ProcessEntry32): Bool;
  OpenProcess(access: number, inherit: Bool, pid: number): Handle;
  GetProcessTimes(process: Handle, creation: Out64, exit: Out64, kernel: Out64, user: Out64): Bool;
  K32GetProcessMemoryInfo(process: Handle, counters: MemoryCounters, size: number): Bool;
  CloseHandle(handle: Handle): Bool;
  GetLogicalDrives(): number;
  GetDriveTypeW(root: string): number;
  GetDiskFreeSpaceExW(root: string, freeToCaller: Out64, total: Out64, totalFree: Out64): Bool;
}

/** `sizeof` of the structs whose size field must be set before the call. */
export interface StructSizes {
  readonly memoryStatus: number;
  readonly processEntry: number;
  readonly memoryCounters: number;
}

export const TH32CS_SNAPPROCESS = 0x0000_0002;
/** The only access right the binding asks for: times and memory counters, nothing else (ADR 016). */
export const PROCESS_QUERY_LIMITED_INFORMATION = 0x0000_1000;
const INVALID_HANDLE_VALUE = -1;
const FALSE = 0;
const DRIVE_FIXED = 3;
const DRIVE_LETTERS = 26;
const LETTER_A = 0x41;

/** A koffi 64-bit value as a Number; a BigInt beyond the safe range → NaN (the reader drops it). */
function num(value: number | bigint | undefined): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint' && value <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(value);
  return Number.NaN;
}

/**
 * A koffi unsigned 64-bit tick count as a Number, rounded when beyond the safe range (never NaN): a FILETIME since
 * 1601 (≈ 1.3e17 ticks, compared for equality: pid reuse) or the system times summed over all CPUs (long uptime × many
 * cores). The rounding is at most half the double's spacing — 8 ticks (0.8 µs) below 2^57 ≈ 1.4e17 — harmless for an
 * equality check and for deltas of millions of ticks.
 */
function stamp(value: number | bigint | undefined): number {
  return typeof value === 'bigint' ? Number(value) : num(value);
}

const out = (): Out64 => [0];
const ok = (result: Bool): boolean => result !== FALSE;
const valid = (handle: Handle): boolean => {
  const value = Number(handle);
  return value !== 0 && value !== INVALID_HANDLE_VALUE;
};

/** The `SystemBinding` over kernel32 calls (real or fake). Every opened handle is closed before the method returns. */
export function bindKernel32(k: Kernel32Calls, sizes: StructSizes): SystemBinding {
  return {
    memory(): MemoryStatus | null {
      const status: MemoryStatusEx = { dwLength: sizes.memoryStatus };
      if (!ok(k.GlobalMemoryStatusEx(status))) return null;
      return { totalBytes: num(status.ullTotalPhys), availBytes: num(status.ullAvailPhys) };
    },
    cpuTimes(): CpuTimes | null {
      const [idle, kernel, user] = [out(), out(), out()];
      if (!ok(k.GetSystemTimes(idle, kernel, user))) return null;
      return { idle: stamp(idle[0]), kernel: stamp(kernel[0]), user: stamp(user[0]) };
    },
    power(): PowerStatus | null {
      const status: SystemPowerStatus = {};
      if (!ok(k.GetSystemPowerStatus(status))) return null;
      return {
        acLine: status.ACLineStatus ?? Number.NaN,
        batteryFlag: status.BatteryFlag ?? Number.NaN,
        batteryPercent: status.BatteryLifePercent ?? Number.NaN,
      };
    },
    processes(max): readonly ProcessEntry[] | null {
      const snapshot = k.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
      if (!valid(snapshot)) return null;
      try {
        const entry: ProcessEntry32 = { dwSize: sizes.processEntry };
        const list: ProcessEntry[] = [];
        for (
          let more = ok(k.Process32FirstW(snapshot, entry));
          more && list.length < max;
          more = ok(k.Process32NextW(snapshot, entry))
        ) {
          list.push({ pid: entry.th32ProcessID ?? Number.NaN, name: entry.szExeFile ?? '' });
        }
        return list;
      } finally {
        k.CloseHandle(snapshot);
      }
    },
    processUsage(pid): ProcessUsage | null {
      const process = k.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
      // Access denied (protected / elevated processes) or gone: the reader skips it.
      if (!valid(process)) return null;
      try {
        const [creation, exit, kernel, user] = [out(), out(), out(), out()];
        if (!ok(k.GetProcessTimes(process, creation, exit, kernel, user))) return null;
        const counters: MemoryCounters = { cb: sizes.memoryCounters };
        if (!ok(k.K32GetProcessMemoryInfo(process, counters, sizes.memoryCounters))) return null;
        return {
          started: stamp(creation[0]),
          cpuTime: num(kernel[0]) + num(user[0]),
          privateBytes: num(counters.PrivateUsage),
        };
      } finally {
        k.CloseHandle(process);
      }
    },
    fixedDrives(): readonly string[] {
      const mask = k.GetLogicalDrives();
      const letters: string[] = [];
      for (let i = 0; i < DRIVE_LETTERS; i++) {
        if ((mask & (1 << i)) === 0) continue;
        const letter = String.fromCharCode(LETTER_A + i);
        // Only local fixed disks: a network share can hang, removable media can be empty.
        if (k.GetDriveTypeW(`${letter}:\\`) === DRIVE_FIXED) letters.push(letter);
      }
      return letters;
    },
    diskSpace(letter): DiskSpace | null {
      const [freeToCaller, total, totalFree] = [out(), out(), out()];
      if (!ok(k.GetDiskFreeSpaceExW(`${letter}:\\`, freeToCaller, total, totalFree))) return null;
      // Free space this user can use (quotas included), as Explorer shows it.
      return { totalBytes: num(total[0]), freeBytes: num(freeToCaller[0]) };
    },
  };
}

let created: SystemBinding | undefined;

/** The process-wide binding, created on the first call; throws when koffi or a prototype cannot load. */
export function createWin32SystemBinding(): SystemBinding {
  created ??= load();
  return created;
}

function load(): SystemBinding {
  const koffi = loadKoffi();
  const kernel32 = koffi.load('kernel32.dll');
  // Struct names are process-wide in koffi; `Pm` prefixes keep them clear of other bindings' types.
  const MEMORYSTATUSEX = koffi.struct('PmMEMORYSTATUSEX', {
    dwLength: 'uint32',
    dwMemoryLoad: 'uint32',
    ullTotalPhys: 'uint64',
    ullAvailPhys: 'uint64',
    ullTotalPageFile: 'uint64',
    ullAvailPageFile: 'uint64',
    ullTotalVirtual: 'uint64',
    ullAvailVirtual: 'uint64',
    ullAvailExtendedVirtual: 'uint64',
  });
  koffi.struct('PmSYSTEM_POWER_STATUS', {
    ACLineStatus: 'uint8',
    BatteryFlag: 'uint8',
    BatteryLifePercent: 'uint8',
    SystemStatusFlag: 'uint8',
    BatteryLifeTime: 'uint32',
    BatteryFullLifeTime: 'uint32',
  });
  const PROCESSENTRY32W = koffi.struct('PmPROCESSENTRY32W', {
    dwSize: 'uint32',
    cntUsage: 'uint32',
    th32ProcessID: 'uint32',
    th32DefaultHeapID: 'uintptr',
    th32ModuleID: 'uint32',
    cntThreads: 'uint32',
    th32ParentProcessID: 'uint32',
    pcPriClassBase: 'long',
    dwFlags: 'uint32',
    // MAX_PATH UTF-16 units, decoded to a JS string by koffi (char16 arrays default to strings).
    szExeFile: koffi.array('char16_t', 260, 'String'),
  });
  const PROCESS_MEMORY_COUNTERS_EX = koffi.struct('PmPROCESS_MEMORY_COUNTERS_EX', {
    cb: 'uint32',
    PageFaultCount: 'uint32',
    PeakWorkingSetSize: 'size_t',
    WorkingSetSize: 'size_t',
    QuotaPeakPagedPoolUsage: 'size_t',
    QuotaPagedPoolUsage: 'size_t',
    QuotaPeakNonPagedPoolUsage: 'size_t',
    QuotaNonPagedPoolUsage: 'size_t',
    PagefileUsage: 'size_t',
    PeakPagefileUsage: 'size_t',
    PrivateUsage: 'size_t',
  });
  // koffi types every function as `(...args: any[]) => any`; each is narrowed here to its C prototype.
  const calls: Kernel32Calls = {
    GlobalMemoryStatusEx: kernel32.func(
      'int __stdcall GlobalMemoryStatusEx(_Inout_ PmMEMORYSTATUSEX *status)',
    ) as Kernel32Calls['GlobalMemoryStatusEx'],
    GetSystemTimes: kernel32.func(
      'int __stdcall GetSystemTimes(_Out_ uint64 *idle, _Out_ uint64 *kernel, _Out_ uint64 *user)',
    ) as Kernel32Calls['GetSystemTimes'],
    GetSystemPowerStatus: kernel32.func(
      'int __stdcall GetSystemPowerStatus(_Out_ PmSYSTEM_POWER_STATUS *status)',
    ) as Kernel32Calls['GetSystemPowerStatus'],
    CreateToolhelp32Snapshot: kernel32.func(
      'intptr __stdcall CreateToolhelp32Snapshot(uint32 flags, uint32 pid)',
    ) as Kernel32Calls['CreateToolhelp32Snapshot'],
    Process32FirstW: kernel32.func(
      'int __stdcall Process32FirstW(intptr snapshot, _Inout_ PmPROCESSENTRY32W *entry)',
    ) as Kernel32Calls['Process32FirstW'],
    Process32NextW: kernel32.func(
      'int __stdcall Process32NextW(intptr snapshot, _Inout_ PmPROCESSENTRY32W *entry)',
    ) as Kernel32Calls['Process32NextW'],
    OpenProcess: kernel32.func(
      'intptr __stdcall OpenProcess(uint32 access, int inherit, uint32 pid)',
    ) as Kernel32Calls['OpenProcess'],
    GetProcessTimes: kernel32.func(
      'int __stdcall GetProcessTimes(intptr process, _Out_ uint64 *creation, _Out_ uint64 *exit, _Out_ uint64 *kernel, _Out_ uint64 *user)',
    ) as Kernel32Calls['GetProcessTimes'],
    K32GetProcessMemoryInfo: kernel32.func(
      'int __stdcall K32GetProcessMemoryInfo(intptr process, _Inout_ PmPROCESS_MEMORY_COUNTERS_EX *counters, uint32 size)',
    ) as Kernel32Calls['K32GetProcessMemoryInfo'],
    CloseHandle: kernel32.func('int __stdcall CloseHandle(intptr handle)') as Kernel32Calls['CloseHandle'],
    GetLogicalDrives: kernel32.func('uint32 __stdcall GetLogicalDrives()') as Kernel32Calls['GetLogicalDrives'],
    GetDriveTypeW: kernel32.func(
      'uint32 __stdcall GetDriveTypeW(const char16_t *root)',
    ) as Kernel32Calls['GetDriveTypeW'],
    GetDiskFreeSpaceExW: kernel32.func(
      'int __stdcall GetDiskFreeSpaceExW(const char16_t *root, _Out_ uint64 *freeToCaller, _Out_ uint64 *total, _Out_ uint64 *totalFree)',
    ) as Kernel32Calls['GetDiskFreeSpaceExW'],
  };
  return bindKernel32(calls, {
    memoryStatus: koffi.sizeof(MEMORYSTATUSEX),
    processEntry: koffi.sizeof(PROCESSENTRY32W),
    memoryCounters: koffi.sizeof(PROCESS_MEMORY_COUNTERS_EX),
  });
}
