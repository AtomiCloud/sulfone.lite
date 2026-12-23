/**
 * The matrix scheduler: run every task with at most `parallelism` at once, and settle
 * ALL of them before reporting the first error — rethrowing early would let the caller
 * delete the sandboxes other tasks are still running in.
 */
export type PoolTask = {
  /** Lower stages start first; a later stage does not wait for an earlier one to finish. */
  stage?: number;
  /**
   * Expected duration, asked again every time a slot frees. Within a stage the longest
   * goes first, so no long task is left to run alone at the end; unknown counts as longest.
   */
  estimateMs?(): number | undefined;
  /** Returning a pause gives the slot back: `run` is called again once `ready` says so. */
  run(): Promise<PoolPause | void>;
};

export type PoolPause = { ready(): Promise<boolean> };

const PAUSE_POLL_MS = 25;

export async function runPool(tasks: PoolTask[], parallelism: number): Promise<void> {
  const queue = [...tasks];
  const paused: Array<{ task: PoolTask; ready(): Promise<boolean> }> = [];
  // A list, not the error itself: a falsy throw (`throw undefined`) is still a failure.
  const errors: unknown[] = [];

  const takeReady = async (): Promise<PoolTask | undefined> => {
    for (const entry of [...paused]) {
      // A check that fails cannot say "wait" either: run the task, which reports what is wrong.
      const ready = await entry.ready().catch(() => true);
      if (ready && paused.includes(entry)) {
        paused.splice(paused.indexOf(entry), 1);
        return entry.task;
      }
    }
    return undefined;
  };
  const worker = async (): Promise<void> => {
    while (queue.length > 0 || paused.length > 0) {
      let task: PoolTask | undefined;
      try {
        task = (await takeReady()) ?? takeNext(queue);
        if (!task) {
          await Bun.sleep(PAUSE_POLL_MS);
          continue;
        }
        const pause = await task.run();
        if (pause) {
          paused.push({ task, ready: async () => pause.ready() });
        }
      } catch (error) {
        errors.push(error);
      }
    }
  };
  const workers = Math.max(1, Math.min(Math.floor(parallelism) || 1, tasks.length));
  await Promise.all(Array.from({ length: workers }, () => worker()));
  if (errors.length > 0) {
    throw errors[0];
  }
}

/** The longest task of the lowest stage; equals keep their given order. */
function takeNext(queue: PoolTask[]): PoolTask | undefined {
  let best: { index: number; stage: number; estimate: number } | undefined;
  for (const [index, task] of queue.entries()) {
    const candidate = { index, stage: task.stage ?? 0, estimate: task.estimateMs?.() ?? Number.POSITIVE_INFINITY };
    if (
      !best ||
      candidate.stage < best.stage ||
      (candidate.stage === best.stage && candidate.estimate > best.estimate)
    ) {
      best = candidate;
    }
  }
  return best && queue.splice(best.index, 1)[0];
}
