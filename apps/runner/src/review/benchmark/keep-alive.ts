/**
 * Holds the process open while `work` runs. A review's own time limit is an unref'd timer, so in the benchmark command
 * (no server connection, no other handle) a review that is still waiting would let Node exit with no result and no
 * error. The interval is referenced and cleared when the work settles, whatever the outcome.
 */
export async function whileAlive<T>(work: () => Promise<T>): Promise<T> {
  const hold = setInterval(() => undefined, 60_000);
  try {
    return await work();
  } finally {
    clearInterval(hold);
  }
}
