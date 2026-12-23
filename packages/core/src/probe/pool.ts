/**
 * The matrix scheduler: run every task with at most `parallelism` at once, and settle
 * ALL of them before reporting the first error — rethrowing early would let the caller
 * delete the sandboxes other tasks are still running in.
 */
export type PoolTask = {
  run(): Promise<void>;
};

export async function runPool(tasks: PoolTask[], parallelism: number): Promise<void> {
  const queue = [...tasks];
  // A list, not the error itself: a falsy throw (`throw undefined`) is still a failure.
  const errors: unknown[] = [];
  const worker = async (): Promise<void> => {
    for (let task = queue.shift(); task; task = queue.shift()) {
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
