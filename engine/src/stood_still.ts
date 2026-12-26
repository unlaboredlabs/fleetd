// An instance runs on one thread: while it computes something long, or its host gives it no time, every call it holds
// waits, and each names whatever it waited for then ("db", "node"). A line in the log says when that was, how long, and
// how much of it was the instance's own work (near all: something here ran too long; little: its host was busy).
const LOOK_MS = 100;
/** A look this late is said. */
export const STILL_MS = 400;

/** One look, `late` ms after it was due, `cpuMs` of the instance's own computing since the one before: its line, if any. */
export const stillLine = (late: number, cpuMs: number): string | undefined =>
  late < STILL_MS ? undefined : `stood still for ${Math.round(late)} ms, ${Math.round(cpuMs)} ms of computing in it`;

/** Looks until the process ends. */
export function watchStill(say: (line: string) => void = (line) => console.warn(line)): ReturnType<typeof setInterval> {
  let last = performance.now();
  let cpu = process.cpuUsage();
  const timer = setInterval(() => {
    const now = performance.now();
    const used = process.cpuUsage(cpu);
    const line = stillLine(now - last - LOOK_MS, (used.user + used.system) / 1000);
    if (line) say(line);
    last = now;
    cpu = process.cpuUsage();
  }, LOOK_MS);
  timer.unref?.();
  return timer;
}
