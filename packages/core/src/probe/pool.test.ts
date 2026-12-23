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

    await runPool([task('late', 1, 99), task('short', 0, 1), task('long', 0, 9), task('unknown', 0)], 1);

    expect(order).toEqual(['unknown', 'long', 'short', 'late']);
  });

  test('a paused task gives its slot to others and runs again when ready', async () => {
    const order: string[] = [];
    let done = false;
    let paused = false;

    await runPool(
      [
        {
          run: async () => {
            order.push('waiter');
            if (!paused) {
              paused = true;
              return { ready: async () => done };
            }
            return undefined;
          },
        },
        {
          run: async () => {
            order.push('worker');
            done = true;
          },
        },
      ],
      1,
    );

    expect(order).toEqual(['waiter', 'worker', 'waiter']);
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

    expect(runPool(tasks, 2)).rejects.toThrow('first');
    await runPool(tasks, 2).catch(() => undefined);
    expect(finished).toBe(true);
  });
});
