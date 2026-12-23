import { describe, expect, test } from 'bun:test';
import { trackFootprint } from './footprint';

describe.if(process.platform === 'linux')('footprint', () => {
  test('counts the memory and processes of the whole tree, and its CPU time', async () => {
    // A shell with two children, one of which holds about 60 MB of its own.
    const proc = Bun.spawn(['bash', '-c', 'sleep 1.2 & x=$(head -c 60000000 /dev/zero | tr "\\0" x); sleep 1; wait'], {
      stdout: 'ignore',
      detached: true,
    });
    const measured = trackFootprint(proc.pid);
    await proc.exited;
    const footprint = measured(Number(proc.resourceUsage()?.cpuTime.total ?? 0) / 1e6);

    expect(footprint.peakProcesses).toBeGreaterThanOrEqual(3);
    expect(footprint.peakMemoryMb).toBeGreaterThanOrEqual(55);
    expect(footprint.cpuSeconds).toBeGreaterThan(0);
  }, 20_000);

  test('a background process whose parent is gone still counts, a neighbour does not', async () => {
    const spawn = (script: string) => Bun.spawn(['bash', '-c', script], { stdout: 'ignore', detached: true });
    const proc = spawn('(sleep 2 & sleep 0.5) & sleep 1.8');
    const neighbour = spawn('sleep 1.5');
    const measured = trackFootprint(proc.pid);
    const measuredNeighbour = trackFootprint(neighbour.pid);
    await Promise.all([proc.exited, neighbour.exited]);

    // The shell, its sleep, the subshell and that one's two sleeps.
    expect(measured(0).peakProcesses).toBeGreaterThanOrEqual(4);
    expect(measuredNeighbour(0).peakProcesses).toBeLessThanOrEqual(2);
  }, 20_000);
});
