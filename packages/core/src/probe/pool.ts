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
  run(): Promise<void>;
};

export async function runPool(tasks: PoolTask[], parallelism: number): Promise<void> {
  const queue = [...tasks];
  // A list, not the error itself: a falsy throw (`throw undefined`) is still a failure.
  const errors: unknown[] = [];
  const worker = async (): Promise<void> => {
    for (let task = takeNext(queue); task; task = takeNext(queue)) {
      try {
        await task.run();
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
