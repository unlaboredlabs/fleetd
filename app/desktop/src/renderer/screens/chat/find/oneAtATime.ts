/**
 * A search asked on each key, one at a time: the first goes at once, and while it is on its way only the newest waits.
 * So a fast hub answers each key, a slow one the last, and nobody waits for a pause in the typing.
 */
export const oneAtATime = () => {
  let busy = false;
  let next: (() => Promise<void>) | undefined;
  const run = async (ask: () => Promise<void>): Promise<void> => {
    if (busy) {
      next = ask;
      return;
    }
    busy = true;
    try {
      await ask();
    } finally {
      busy = false;
      const then = next;
      next = undefined;
      if (then !== undefined) void run(then);
    }
  };
  return run;
};
