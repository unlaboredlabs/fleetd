// The serving process's last catch. Under Bun a rejection nobody handles (a detached promise, an async timer's
// callback that throws) ends the process with status 1, so one database blip on such a path would take the
// instances down in turn. Each site catches its own; this only keeps a missed one from ending the process. It logs
// what kind of error it was and its message, never the error itself: a Postgres error's detail can hold row values.
import { failure } from "./log.ts";

export function keepUp(): void {
  process.on("unhandledRejection", (error: unknown) => {
    console.error(`unhandled rejection: ${failure(error)}`);
  });
}
