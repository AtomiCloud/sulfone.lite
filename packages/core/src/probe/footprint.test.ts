import { describe, expect, test } from 'bun:test';
import { totalmem } from 'node:os';
import { availableMemoryMb, FootprintMeter } from './footprint';

describe.if(process.platform === 'linux')('footprint', () => {
  test('counts the memory and processes of the whole tree, and its CPU time', async () => {
    const meter = new FootprintMeter();
    // A shell with two children, one of which holds about 60 MB of its own.
    const proc = Bun.spawn(['bash', '-c', 'sleep 1.2 & x=$(head -c 60000000 /dev/zero | tr "\\0" x); sleep 1; wait'], {
      stdout: 'ignore',
      detached: true,
    });
    const measured = meter.track(proc.pid);
    await proc.exited;
    const cpuSeconds = Number(proc.resourceUsage()?.cpuTime.total ?? 0) / 1e6;
    const footprint = measured(cpuSeconds);
    meter.stop();

    expect(footprint.peakProcesses).toBeGreaterThanOrEqual(3);
    expect(footprint.peakMemoryMb).toBeGreaterThanOrEqual(55);
    expect(footprint.cpuSeconds).toBeGreaterThan(0);
    // The total holds the engine itself on top of what it tracked.
    expect(meter.total().peakMemoryMb).toBeGreaterThan(footprint.peakMemoryMb as number);
  }, 20_000);

  test('a background process whose parent is gone still counts', async () => {
    const meter = new FootprintMeter();
    const proc = Bun.spawn(['bash', '-c', '(sleep 2 & sleep 0.5) & sleep 1.8'], { stdout: 'ignore', detached: true });
    const measured = meter.track(proc.pid);
    await Bun.sleep(1_300);
    const early = meter.total().peakProcesses;
    await proc.exited;
    meter.stop();

    // Engine, shell, its sleep, the subshell and that one's two sleeps.
    expect(early).toBeGreaterThanOrEqual(5);
    expect(measured(0).peakProcesses).toBeGreaterThanOrEqual(4);
  }, 20_000);

  test('available memory is a positive number below what the machine has', () => {
    const available = availableMemoryMb() as number;

    expect(available).toBeGreaterThan(0);
    expect(available * 1024 * 1024).toBeLessThanOrEqual(totalmem());
  });
});
