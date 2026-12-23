import { describe, expect, test } from 'bun:test';
import { runPool } from './pool';

describe('runPool', () => {
  test('starts the longest task of the lowest stage first, unknown durations before known ones', async () => {
    const order: string[] = [];
    const task = (name: string, stage: number, estimate?: number) => ({
      stage,
      estimateMs: () => estimate,
      run: async () => {
        order.push(name);
      },
    });

    await runPool([task('late', 1, 99), task('short', 0, 1), task('long', 0, 9), task('unknown', 0)], {
      parallelism: 1,
    });

    expect(order).toEqual(['unknown', 'long', 'short', 'late']);
  });

  test('tasks that would not fit in memory together wait, smaller ones go first, and a huge one runs alone', async () => {
    let now = 0;
    let peak = 0;
    const order: number[] = [];
    const task = (memoryMb: number) => ({
      memoryMb: () => memoryMb,
      run: async () => {
        order.push(memoryMb);
        now += memoryMb;
        peak = Math.max(peak, now === 500 ? 0 : now);
        await Bun.sleep(20);
        now -= memoryMb;
      },
    });

    await runPool([task(60), task(500), task(50), task(30)], { parallelism: 4, memoryMb: 100 });

    expect(peak).toBeLessThanOrEqual(100);
    expect(order.slice(0, 2)).toEqual([60, 30]);
    expect(order).toHaveLength(4);
  });

  test('settles every task before it reports the first failure', async () => {
    let finished = false;
    const tasks = [
      { run: () => Promise.reject(new Error('first')) },
      {
        run: async () => {
          await Bun.sleep(30);
          finished = true;
        },
      },
    ];

    expect(runPool(tasks, { parallelism: 2 })).rejects.toThrow('first');
    await runPool(tasks, { parallelism: 2 }).catch(() => undefined);
    expect(finished).toBe(true);
  });
});
