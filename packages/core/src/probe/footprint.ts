import { existsSync, readdirSync, readFileSync } from 'node:fs';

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

const SAMPLE_MS = 200;
/** Sampling may take at most one part in this many of the engine's time. */
const SAMPLE_SHARE = 20;

/** Without this kernel interface children cannot be found cheaply; then nothing is claimed. */
const CAN_SAMPLE = existsSync(`/proc/${process.pid}/task/${process.pid}/children`);

/** A probe's process group: its runner leads it, and every command joins it. */
type Tracked = { members: Set<number>; memoryKb: number; processes: number };

const tracked = new Map<number, Tracked>();
let timer: ReturnType<typeof setTimeout> | undefined;

/** Follow a process group until the returned function is called with the CPU time it used. */
export function trackFootprint(leader: number): (cpuSeconds: number) => Footprint {
  const group: Tracked = { members: new Set([leader]), memoryKb: 0, processes: 0 };
  tracked.set(leader, group);
  schedule(SAMPLE_MS);
  return cpuSeconds => {
    tracked.delete(leader);
    return {
      cpuSeconds: Math.round(cpuSeconds * 100) / 100,
      ...(group.processes > 0
        ? { peakMemoryMb: Math.ceil(group.memoryKb / 1024), peakProcesses: group.processes }
        : {}),
    };
  };
}

/** One timer for all probes that run at the moment. */
function schedule(delayMs: number): void {
  if (!CAN_SAMPLE || timer !== undefined || tracked.size === 0) {
    return;
  }
  timer = setTimeout(() => {
    const startedAt = performance.now();
    for (const [leader, group] of tracked) {
      sample(leader, group);
    }
    timer = undefined;
    schedule(Math.max(SAMPLE_MS, (performance.now() - startedAt) * SAMPLE_SHARE));
  }, delayMs);
  timer.unref();
}

/** Known members stay followed when their parent exits first (a gate's background server). */
function sample(leader: number, group: Tracked): void {
  let memoryKb = 0;
  let processes = 0;
  // A Set visits what is added while it is walked.
  for (const pid of group.members) {
    const found = readProcess(pid);
    if (!found || (pid !== leader && found.group !== leader)) {
      group.members.delete(pid);
      continue;
    }
    memoryKb += found.memoryKb;
    processes += 1;
    try {
      for (const thread of readdirSync(`/proc/${pid}/task`)) {
        const children = readFileSync(`/proc/${pid}/task/${thread}/children`, 'utf8');
        for (const child of children.split(/\s+/).filter(Boolean)) {
          group.members.add(Number(child));
        }
      }
    } catch {
      // It ended between two reads.
    }
  }
  group.memoryKb = Math.max(group.memoryKb, memoryKb);
  group.processes = Math.max(group.processes, processes);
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
