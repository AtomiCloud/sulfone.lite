/**
 * The matrix scheduler: run every task within the given limits, and settle ALL of them
 * before reporting the first error — rethrowing early would let the caller delete the
 * sandboxes other tasks are still running in.
 */
export type PoolTask = {
  /** Lower stages start first; a later stage does not wait for an earlier one to finish. */
  stage?: number;
  /**
   * Expected duration, asked again every time a slot frees. Within a stage the longest
   * goes first, so no long task is left to run alone at the end; unknown counts as longest.
   */
  estimateMs?(): number | undefined;
  /** Memory the task is expected to need at its fullest, asked again every time a slot frees. */
  memoryMb?(): number;
  /** Must have the machine to itself: nothing runs next to it. */
  alone?: boolean;
  run(): Promise<void>;
};

export type PoolLimits = {
  /** Most tasks at once. */
  parallelism: number;
  /**
   * Most memory the running tasks may be expected to need together. A task that does not
   * fit waits and a smaller one may go before it; one that never fits runs alone.
   */
  memoryMb?: number;
};

export async function runPool(tasks: PoolTask[], limits: PoolLimits): Promise<void> {
  const queue = [...tasks];
  // A list, not the error itself: a falsy throw (`throw undefined`) is still a failure.
  const errors: unknown[] = [];
  const running = new Map<Promise<void>, PoolTask>();
  const slots = Math.max(1, Math.floor(limits.parallelism) || 1);
  const fits = (task: PoolTask): boolean => {
    if (running.size === 0) {
      return true;
    }
    if (task.alone || [...running.values()].some(each => each.alone)) {
      return false;
    }
    if (limits.memoryMb === undefined) {
      return true;
    }
    const needed = [task, ...running.values()].reduce((sum, each) => sum + (each.memoryMb?.() ?? 0), 0);
    return needed <= limits.memoryMb;
  };
  while (queue.length > 0 || running.size > 0) {
    while (running.size < slots) {
      const task = takeNext(queue, fits);
      if (!task) {
        break;
      }
      const done: Promise<void> = (async () => task.run())()
        .catch(error => {
          errors.push(error);
        })
        .finally(() => running.delete(done));
      running.set(done, task);
    }
    await Promise.race(running.keys());
  }
  if (errors.length > 0) {
    throw errors[0];
  }
}

/** The longest fitting task of the lowest stage; equals keep their given order. */
function takeNext(queue: PoolTask[], fits: (task: PoolTask) => boolean): PoolTask | undefined {
  let best: { index: number; stage: number; estimate: number } | undefined;
  for (const [index, task] of queue.entries()) {
    const candidate = { index, stage: task.stage ?? 0, estimate: task.estimateMs?.() ?? Number.POSITIVE_INFINITY };
    if (
      (!best ||
        candidate.stage < best.stage ||
        (candidate.stage === best.stage && candidate.estimate > best.estimate)) &&
      fits(task)
    ) {
      best = candidate;
    }
  }
  return best && queue.splice(best.index, 1)[0];
}
