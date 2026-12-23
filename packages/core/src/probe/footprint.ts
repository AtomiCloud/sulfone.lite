import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * What a check costs the machine besides time.
 *
 * CPU comes from the kernel's accounting of the probe's process and everything it
 * waited for. Memory and process count are SAMPLED from `/proc` while the probe runs,
 * so they are lower bounds, and Linux only. None of it sees work a command hands to a
 * daemon (`nix-daemon`, `dockerd`).
 */
export type Footprint = {
  cpuSeconds: number;
  /**
   * Peak anonymous memory (heap and stack) of the whole process tree, added up per process:
   * pages a fork still shares count for each, files and shared memory for none.
   */
  peakMemoryMb?: number;
  /** Most processes alive at one moment, the probe's own runner included. */
  peakProcesses?: number;
};

type Usage = { memoryKb: number; processes: number };

/** A probe's process group: its runner leads it, and every command joins it. */
type Tracked = { peak: Usage; members: Set<number> };

const SAMPLE_MS = 200;
/** Sampling may take at most one part in this many of the engine's time. */
const SAMPLE_SHARE = 20;

/** Without this kernel interface children cannot be found cheaply; then nothing is claimed. */
const CAN_SAMPLE = existsSync(`/proc/${process.pid}/task/${process.pid}/children`);

/** Samples every probe of one matrix on one timer. */
export class FootprintMeter {
  private readonly tracked = new Map<number, Tracked>();
  private readonly cpuAtStart = process.cpuUsage();
  private cpuSeconds = 0;
  private readonly peak: Usage = { memoryKb: 0, processes: 0 };
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    this.schedule(SAMPLE_MS);
  }

  /** Follow a process group until the returned function is called with the CPU time it used. */
  track(leader: number): (cpuSeconds: number) => Footprint {
    const tracked: Tracked = { peak: { memoryKb: 0, processes: 0 }, members: new Set([leader]) };
    this.tracked.set(leader, tracked);
    return cpuSeconds => {
      this.tracked.delete(leader);
      this.cpuSeconds += cpuSeconds;
      return describe(cpuSeconds, tracked.peak);
    };
  }

  /** Every probe so far plus the engine's own process, memory at its fullest moment. Not setup commands. */
  total(): Footprint {
    const { user, system } = process.cpuUsage(this.cpuAtStart);
    return describe(this.cpuSeconds + (user + system) / 1e6, this.peak);
  }

  stop(): void {
    clearTimeout(this.timer);
  }

  private schedule(delayMs: number): void {
    if (CAN_SAMPLE) {
      this.timer = setTimeout(() => {
        const startedAt = performance.now();
        this.sample();
        this.schedule(Math.max(SAMPLE_MS, (performance.now() - startedAt) * SAMPLE_SHARE));
      }, delayMs);
      this.timer.unref();
    }
  }

  private sample(): void {
    const now: Usage = { memoryKb: readProcess(process.pid)?.memoryKb ?? 0, processes: 1 };
    for (const [leader, { peak, members }] of this.tracked) {
      const usage = readGroup(leader, members);
      raise(peak, usage);
      now.memoryKb += usage.memoryKb;
      now.processes += usage.processes;
    }
    raise(this.peak, now);
  }
}

function raise(peak: Usage, now: Usage): void {
  peak.memoryKb = Math.max(peak.memoryKb, now.memoryKb);
  peak.processes = Math.max(peak.processes, now.processes);
}

function describe(cpuSeconds: number, usage: Usage): Footprint {
  return {
    cpuSeconds: Math.round(cpuSeconds * 100) / 100,
    ...(usage.processes > 0 ? { peakMemoryMb: Math.ceil(usage.memoryKb / 1024), peakProcesses: usage.processes } : {}),
  };
}

/** Known members stay followed when their parent exits first (a gate's background server). */
function readGroup(leader: number, members: Set<number>): Usage {
  const usage: Usage = { memoryKb: 0, processes: 0 };
  // A Set visits what is added while it is walked.
  for (const pid of members) {
    const found = readProcess(pid);
    if (!found || (pid !== leader && found.group !== leader)) {
      members.delete(pid);
      continue;
    }
    usage.memoryKb += found.memoryKb;
    usage.processes += 1;
    try {
      for (const thread of readdirSync(`/proc/${pid}/task`)) {
        for (const child of numbers(readFileSync(`/proc/${pid}/task/${thread}/children`, 'utf8'))) {
          members.add(child);
        }
      }
    } catch {
      // It ended between two reads.
    }
  }
  return usage;
}

function numbers(text: string): number[] {
  return text.split(/\s+/).filter(Boolean).map(Number);
}

function readProcess(pid: number): { memoryKb: number; group: number } | undefined {
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    return {
      memoryKb: Number(/^RssAnon:\s+(\d+) kB/m.exec(status)?.[1] ?? 0),
      group: Number(/^NSpgid:\s+(\d+)/m.exec(status)?.[1]),
    };
  } catch {
    return undefined;
  }
}

/**
 * Memory this process may still use: what the machine has available, or less when a
 * container limits it. Undefined where that cannot be told.
 */
export function availableMemoryMb(): number | undefined {
  try {
    const machine = /^MemAvailable:\s+(\d+) kB/m.exec(readFileSync('/proc/meminfo', 'utf8'))?.[1];
    if (machine === undefined) {
      return undefined;
    }
    return Math.floor(Math.min(Number(machine) * 1024, containerMemoryLeft()) / 1024 / 1024);
  } catch {
    return undefined;
  }
}

/** The tightest cgroup limit above this process, less what is in use and not just cache. */
function containerMemoryLeft(): number {
  const groups = readFileSync('/proc/self/cgroup', 'utf8');
  const v2 = /^0::(.*)$/m.exec(groups)?.[1];
  const v1 = /^\d+:(?:[^:]*,)?memory(?:,[^:]*)?:(.*)$/m.exec(groups)?.[1];
  return Math.min(
    memoryLeftIn('/sys/fs/cgroup', v2, ['memory.max', 'memory.current', 'inactive_file']),
    memoryLeftIn('/sys/fs/cgroup/memory', v1, [
      'memory.limit_in_bytes',
      'memory.usage_in_bytes',
      'total_inactive_file',
    ]),
  );
}

/** Inside a container `own` may be the host's path; its limit then sits at the mount's root, which is read too. */
function memoryLeftIn(
  root: string,
  own: string | undefined,
  [limitFile, usageFile, cacheField]: [string, string, string],
): number {
  let left = Number.POSITIVE_INFINITY;
  if (own === undefined) {
    return left;
  }
  for (let path = own; ; path = dirname(path)) {
    try {
      const read = (file: string) => readFileSync(join(root, path, file), 'utf8').trim();
      const limit = Number(read(limitFile)); // NaN for "max".
      if (Number.isFinite(limit)) {
        const cache = new RegExp(`^${cacheField} (\\d+)$`, 'm').exec(read('memory.stat'))?.[1];
        left = Math.min(left, limit - Number(read(usageFile)) + Number(cache ?? 0));
      }
    } catch {
      // No limit at this level (the real root has no such file).
    }
    if (path === '/' || path === '.') {
      return Math.max(0, left);
    }
  }
}
