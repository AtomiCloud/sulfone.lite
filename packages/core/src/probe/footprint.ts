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
  /** Peak private memory of the whole process tree; memory shared between processes or with the page cache is left out. */
  peakMemoryMb?: number;
  /** Most processes alive at one moment, the probe's own runner included. */
  peakProcesses?: number;
};

type Usage = { memoryKb: number; processes: number };

const SAMPLE_MS = 200;

/** Without this kernel interface children cannot be found cheaply; then nothing is claimed. */
const CAN_SAMPLE = existsSync(`/proc/${process.pid}/task/${process.pid}/children`);

/** Samples every probe of one matrix on one timer. */
export class FootprintMeter {
  private readonly tracked = new Map<number, Usage>();
  private readonly cpuAtStart = process.cpuUsage();
  private readonly timer = CAN_SAMPLE ? setInterval(() => this.sample(), SAMPLE_MS) : undefined;
  private cpuSeconds = 0;
  private readonly peak: Usage = { memoryKb: 0, processes: 0 };

  /** Follow a process tree until the returned function is called with the CPU time it used. */
  track(pid: number): (cpuSeconds: number) => Footprint {
    const usage: Usage = { memoryKb: 0, processes: 0 };
    this.tracked.set(pid, usage);
    return cpuSeconds => {
      this.tracked.delete(pid);
      this.cpuSeconds += cpuSeconds;
      return describe(cpuSeconds, usage);
    };
  }

  /** The whole matrix so far: every probe plus the engine itself, memory at its fullest moment. */
  total(): Footprint {
    const { user, system } = process.cpuUsage(this.cpuAtStart);
    return describe(this.cpuSeconds + (user + system) / 1e6, this.peak);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  private sample(): void {
    const now: Usage = { memoryKb: privateMemoryKb(process.pid), processes: 1 };
    for (const [pid, usage] of this.tracked) {
      const tree = readTree(pid);
      usage.memoryKb = Math.max(usage.memoryKb, tree.memoryKb);
      usage.processes = Math.max(usage.processes, tree.processes);
      now.memoryKb += tree.memoryKb;
      now.processes += tree.processes;
    }
    this.peak.memoryKb = Math.max(this.peak.memoryKb, now.memoryKb);
    this.peak.processes = Math.max(this.peak.processes, now.processes);
  }
}

function describe(cpuSeconds: number, usage: Usage): Footprint {
  return {
    cpuSeconds: Math.round(cpuSeconds * 100) / 100,
    ...(usage.processes > 0 ? { peakMemoryMb: Math.ceil(usage.memoryKb / 1024), peakProcesses: usage.processes } : {}),
  };
}

function readTree(root: number): Usage {
  const tree: Usage = { memoryKb: 0, processes: 0 };
  const pending = [root];
  for (let pid = pending.pop(); pid !== undefined; pid = pending.pop()) {
    const memoryKb = privateMemoryKb(pid);
    if (memoryKb > 0) {
      tree.memoryKb += memoryKb;
      tree.processes += 1;
    }
    try {
      for (const thread of readdirSync(`/proc/${pid}/task`)) {
        pending.push(...numbers(readFileSync(`/proc/${pid}/task/${thread}/children`, 'utf8')));
      }
    } catch {
      // It ended between two reads.
    }
  }
  return tree;
}

function numbers(text: string): number[] {
  return text.split(/\s+/).filter(Boolean).map(Number);
}

function privateMemoryKb(pid: number): number {
  try {
    return Number(/^RssAnon:\s+(\d+) kB/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0);
  } catch {
    return 0;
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

/** The tightest cgroup v2 limit above this process, less what is in use and not just cache. */
function containerMemoryLeft(root = '/sys/fs/cgroup'): number {
  let left = Number.POSITIVE_INFINITY;
  const own = /^0::(.*)$/m.exec(readFileSync('/proc/self/cgroup', 'utf8'))?.[1] ?? '/';
  for (let path = own; ; path = dirname(path)) {
    try {
      const limit = readFileSync(join(root, path, 'memory.max'), 'utf8').trim();
      if (limit !== 'max') {
        const used = Number(readFileSync(join(root, path, 'memory.current'), 'utf8'));
        const cache = /^inactive_file (\d+)$/m.exec(readFileSync(join(root, path, 'memory.stat'), 'utf8'))?.[1];
        left = Math.min(left, Number(limit) - used + Number(cache ?? 0));
      }
    } catch {
      // No limit at this level (the root has no such file).
    }
    if (path === '/' || path === '.') {
      return Math.max(0, left);
    }
  }
}
