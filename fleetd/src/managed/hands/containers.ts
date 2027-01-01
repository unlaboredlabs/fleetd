// A container isn't in the cgroup of the command that started it: Docker's service makes it, under a small process that
// lives exactly as long as the container does. So those processes say what a command left running in containers, a
// database say, without a question to Docker, which may hang or not be there.
import { readdirSync, readFileSync } from "node:fs";

/** Docker's such process, and Podman's. */
export const CONTAINERS = ["containerd-shim", "conmon"];

/** `began`: since the computer's start, in hundredths of a second. With it a process number is never another's. */
export type Container = { pid: string; began: number };

/** The time now, as `began` has it. */
export const uptime = (): number => Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]!.replace(".", ""));

/** When such a process began, if it is one and still there. */
function beganAt(pid: string, names: readonly string[]): number | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const end = stat.lastIndexOf(")");
    const name = stat.slice(stat.indexOf("(") + 1, end);
    return names.some((one) => name.startsWith(one)) ? Number(stat.slice(end + 2).split(" ")[19]) : undefined;
  } catch {
    return undefined;
  }
}

/** The containers that run and began since `since`. */
export const containersSince = (since: number, names: readonly string[]): Container[] =>
  readdirSync("/proc").flatMap((pid) => {
    const began = /^\d+$/.test(pid) ? beganAt(pid, names) : undefined;
    return began !== undefined && began >= since ? [{ pid, began }] : [];
  });

export const stillRuns = ({ pid, began }: Container, names: readonly string[]): boolean => beganAt(pid, names) === began;
