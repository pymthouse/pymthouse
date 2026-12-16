/**
 * Runs tasks one at a time, in the order they were added. Each settings
 * response describes the whole app, so overlapping requests could otherwise
 * finish out of order and show a state the server has already left.
 */
export function createSerialQueue() {
  let last: Promise<unknown> = Promise.resolve();
  return function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = last.then(task);
    // A failed task reaches its own caller; it must not block the next one.
    last = result.catch(() => undefined);
    return result;
  };
}
