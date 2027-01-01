// `fleetd-server`, the program on each server that runs workspaces' machines for the service:
//
//   fleetd-server join   what the service runs once a server is up, and again for a new secret. It reads the link's
//                        one line from its standard input (./link.ts), keeps it, makes sure the program runs and
//                        returns at once: 0 when it took the line, 2 when it couldn't read it.
//   fleetd-server keep   what `join` leaves behind: it runs the program, and again whenever it ends. One per server.
//   fleetd-server run    the program itself. One per server.
//
// Everything it keeps is in three places: /run/fleetd-server (the link and ./kept.ts, in memory, root's alone),
// /var/lib/fleetd-server (the pinned files and the parts' disks) and /var/log/fleetd-server.log.
import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { tryLock } from "../../node/flock.ts";
import { clock, disks, room } from "./host.ts";
import { FIRST_STAY_MS } from "../../shared/managed/server.ts";
import { keepLink, keptStay, readLine, serverLink } from "./link.ts";
import type { Nets } from "./net.ts";
import { type Options, Server, TICK_MS } from "./server.ts";
import { vmLinks } from "./vmlink.ts";
import type { Vms } from "../vm/hypervisor.ts";

/** What differs between a server and a test. */
export type Parts = {
  /** What starts this program again: the binary, or Bun and its entry. */
  self: string[];
  /** Everything is under it: "/" on a server. */
  root: string;
  /** The user every machine runs as, made when it isn't there. None: the caller's own. */
  user?: () => { uid: number; gid: number };
  vms(dir: string, user?: { uid: number; gid: number }): Vms;
  nets(user?: { uid: number; gid: number }): Nets;
  /** The port inside a machine that takes the service's stream. */
  port: number;
  /** `missing` hears why a file didn't come, each time one is asked for again. */
  files(dir: string, missing: (why: string) => void): Options["files"];
  powerOff(): void;
};

const AGAIN_MS = 1_000;

export async function cli(argv: string[], parts: Parts): Promise<number> {
  const home = join(parts.root, "run/fleetd-server");
  const log = (line: string) => console.error(`${new Date().toISOString()} ${line}`);
  /** True when this process is now the only one that holds `name`, for as long as it lives. */
  const only = (name: string): boolean => {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    return tryLock(openSync(join(home, name), "a", 0o600));
  };

  switch (argv[0]) {
    case "join": {
      try {
        keepLink(join(home, "link"), readLine(await Bun.stdin.text()), clock().now());
      } catch (e) {
        console.error(`fleetd-server join: ${(e as Error).message}`);
        return 2;
      }
      mkdirSync(join(parts.root, "var/log"), { recursive: true });
      const out = openSync(join(parts.root, "var/log/fleetd-server.log"), "a", 0o600);
      // In a session of its own, so it outlives the command that brought the line. One that finds another keeping exits.
      Bun.spawn([...parts.self, "keep"], { stdin: "ignore", stdout: out, stderr: out, detached: true }).unref();
      closeSync(out);
      return 0;
    }
    case "keep": {
      if (!only("keeper")) return 0;
      for (;;) {
        const code = await Bun.spawn([...parts.self, "run"], { stdin: "ignore", stdout: "inherit", stderr: "inherit" }).exited;
        if (code !== 0) log(`the program ended with ${code}: starting it again`);
        await Bun.sleep(AGAIN_MS);
      }
    }
    case "run": {
      // Another one still runs, left by a keeper that died: this one's keeper tries again until it is gone.
      if (!only("program")) return 0;
      const data = join(parts.root, "var/lib/fleetd-server");
      mkdirSync(join(data, "files"), { recursive: true, mode: 0o755 });
      const user = parts.user?.();
      const link = join(home, "link");
      let off = false;
      const powerOff = (why: string) => {
        if (off) return;
        off = true;
        log(`switching the server off: ${why}`);
        parts.powerOff();
      };
      const vms = parts.vms(join(parts.root, "run/fleetd-vms"), user);
      const storage = disks(join(data, "disks"), user);
      log(`workspace disks: ${storage.sizeGb} GiB each`);
      const server = new Server({
        vms,
        clock: clock(),
        kept: join(home, "kept"),
        room: room(),
        files: parts.files(join(data, "files"), (why) => server.missing(why)),
        disks: storage,
        // A server begins with a time of its own, counted from its start; the line that joined it gives another, or none.
        stay: keptStay(link) === undefined ? FIRST_STAY_MS : keptStay(link)!,
        nets: parts.nets(user),
        linked: vmLinks(link, vms, parts.port, log),
        powerOff,
        log,
      });
      server.start();
      setInterval(() => server.tick(), TICK_MS);
      serverLink(link, {
        opened: (id, send) => {
          log("link: open");
          server.opened(id, send);
        },
        order: (message) => server.order(message),
        closed: () => {
          log("link: closed");
          server.closed();
        },
        // The permits go on counting until the power is gone.
        gone: () => powerOff("the service no longer knows this server"),
        log,
      });
      return new Promise<number>(() => {});
    }
    default:
      console.error("usage: fleetd-server join | keep | run");
      return 2;
  }
}
