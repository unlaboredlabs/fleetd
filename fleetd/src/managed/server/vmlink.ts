// A machine's own stream to the service. For each machine that is ready the server dials one more WebSocket out, with
// its own sign-in, to the link's address with the machine's workspace, part and number behind it, and joins it byte
// for byte to a port inside the machine. So the guest needs no secret and no way in over its network, and the server
// vouches for which machine it is.
//
// It is carried blind: what passes is never read, kept or logged here, and this end adds no byte of its own. Each end
// is held back by the other: the service's bytes are taken only as fast as the machine takes them, and the machine's
// only as fast as the service does, so a slow machine slows itself alone and nothing piles up here.
//
// Cut, or closed by either end: both halves are dropped and made again, at once and then with the link's waits, for
// as long as the machine is there. What wasn't confirmed is sent again by the two ends themselves. A dial answered
// with 401, or closed with 4401, says this machine isn't the part's newest any more: nothing is dialed after it,
// unless the server's own sign-in was replaced meanwhile, which that answer says nothing of.
import type { Vm } from "../../shared/managed/server.ts";
import { dial, type Dial, keptLink, type Open } from "./link.ts";
import type { Stream, Vms } from "../vm/hypervisor.ts";

/** With this much on its way to an end that doesn't take it, the other end is held back. */
const HOLD_AT = 256 << 10;
const LOOK_MS = 5;

/** Joins what `to` names to what `connect` gives, until `end`. */
export function vmLink(on: Pick<Dial, "to" | "log"> & Partial<Pick<Dial, "refused">> & { connect(): Promise<Stream> }): { end(): void } {
  type Joined = { link: Open; stream?: Stream; over: boolean; toMachine: number; last: Promise<void> };
  let now: Joined | undefined;
  const drop = (joined: Joined, code: number) => {
    if (joined.over) return;
    joined.over = true;
    joined.stream?.close();
    joined.link.close(code);
  };
  return dial({
    to: on.to,
    log: on.log,
    opened(link) {
      const joined: Joined = { link, over: false, toMachine: 0, last: Promise.resolve() };
      now = joined;
      // Nothing more of the service's is read before there is a machine to give it to. What came with the link's
      // opening is here already: it waits for the machine like all that follows, in order.
      link.hold();
      const ready = on.connect();
      joined.last = ready.then(
        (stream) => {
          if (joined.over) return stream.close();
          joined.stream = stream;
        },
        () => {},
      );
      ready.then(
        async (stream) => {
          if (joined.over) return;
          if (joined.toMachine <= HOLD_AT) link.go();
          try {
            for await (const chunk of stream) {
              if (joined.over) return;
              link.send(chunk);
              while (!joined.over && link.waiting() > HOLD_AT) await Bun.sleep(LOOK_MS);
            }
          } catch {
            // Over, like an end.
          }
          drop(joined, 1000);
        },
        (e) => {
          on.log(`the machine doesn't take the stream: ${e instanceof Error ? e.message : String(e)}`);
          drop(joined, 1011);
        },
      );
    },
    message(data, binary) {
      const joined = now;
      if (!joined || joined.over) return;
      if (!binary) return drop(joined, 1003);
      const { link } = joined;
      joined.toMachine += data.length;
      if (joined.toMachine > HOLD_AT) link.hold();
      // In the order they came, one after the other.
      joined.last = joined.last
        .then(() => (joined.over ? undefined : joined.stream?.write(data)))
        .then(
          () => {
            joined.toMachine -= data.length;
            if (joined.toMachine <= HOLD_AT && joined.stream && !joined.over) link.go();
          },
          () => drop(joined, 1000),
        );
    },
    closed() {
      if (now) drop(now, 1000);
      now = undefined;
    },
    refused: on.refused ?? (() => true),
  });
}

/** For the server of the link kept at `path`: `(machine, its name) => end`, to the port its program takes the stream on. */
export function vmLinks(path: string, vms: Pick<Vms, "connect">, port: number, log: (line: string) => void): (vm: Vm, name: string) => () => void {
  return (vm, name) => {
    const where = `${vm.workspace}/${vm.part}/${vm.number}`;
    let dialed: string | undefined;
    return vmLink({
      to() {
        const kept = keptLink(path);
        dialed = kept?.raw;
        return kept && { url: `${kept.link.url.replace(/\/$/, "")}/vm/${where}`, bearer: `${kept.link.server}.${kept.link.secret}` };
      },
      // As for the server's own link: a refusal of a sign-in that was replaced meanwhile says nothing of the new one.
      refused: () => keptLink(path)?.raw === dialed,
      connect: () => vms.connect(name, port),
      log: (line) => log(`${where}: ${line}`),
    }).end;
  };
}
