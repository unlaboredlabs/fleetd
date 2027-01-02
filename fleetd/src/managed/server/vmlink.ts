// A machine's own stream to the service. For each machine that is ready the server dials one more WebSocket out, with
// its own sign-in, to the link's address with the machine's workspace, part and number behind it, and joins it byte
// for byte to a port inside the machine. So the guest needs no secret and no way in over its network, and the server
// vouches for which machine it is.
//
// It is carried blind: what passes is never read, kept or logged here, and this end adds no byte of its own. Each end
// is held back by the other: the service's bytes are taken only as fast as the machine takes them, and the machine's
// only as fast as the service does, so a slow machine slows itself alone and nothing piles up here.
//
// A link is given up too once something waits for a machine which takes nothing and says nothing for SILENT_MS: its
// machine's end is stuck, and only a new one gets it going. Any one piece taken or said counts as life.
//
// Cut, or closed by either end: both halves are dropped and made again, at once and then with the link's waits, for
// as long as the machine is there. What wasn't confirmed is sent again by the two ends themselves. A dial answered
// with 401, or closed with 4401, says this machine isn't the part's newest any more: nothing is dialed after it,
// unless the server's own sign-in was replaced meanwhile, which that answer says nothing of.
import type { Vm } from "../../shared/managed/server.ts";
import { dial, type Dial, keptLink, type Open, seconds } from "./link.ts";
import type { Stream, Vms } from "../vm/hypervisor.ts";

/** With this much on its way to an end that doesn't take it, the other end is held back. */
const HOLD_AT = 256 << 10;
const LOOK_MS = 5;

/** Joins what `to` names to what `connect` gives, until `end`. */
export function vmLink(on: Pick<Dial, "to" | "log"> & Partial<Pick<Dial, "refused">> & { connect(over: AbortSignal): Promise<Stream> }, silentMs?: number): { end(): void } {
  type Joined = { link: Open; stream?: Stream; over: boolean; connecting: AbortController; toMachine: number; movedAt: number; last: Promise<void>; tookAt?: number; saidAt?: number };
  let now: Joined | undefined;
  const drop = (joined: Joined, code: number, why: string) => {
    if (joined.over) return;
    joined.over = true;
    joined.connecting.abort();
    joined.stream?.close();
    joined.link.close(code, why);
  };
  return dial({
    to: on.to,
    log: on.log,
    opened(link) {
      const joined: Joined = { link, over: false, connecting: new AbortController(), toMachine: 0, movedAt: Date.now(), last: Promise.resolve() };
      now = joined;
      // Nothing more of the service's is read before there is a machine to give it to. What came with the link's
      // opening is here already: it waits for the machine like all that follows, in order.
      link.hold();
      const ready = on.connect(joined.connecting.signal);
      joined.last = ready.then(
        (stream) => {
          if (joined.over) return stream.close();
          joined.stream = stream;
          joined.movedAt = Date.now();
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
              joined.saidAt = joined.movedAt = Date.now();
              link.send(chunk);
              while (!joined.over && link.waiting() > HOLD_AT) await Bun.sleep(LOOK_MS);
            }
          } catch {
            // Over, like an end.
          }
          drop(joined, 1000, "the machine's end is over");
        },
        (e) => {
          if (joined.over) return;
          on.log(`the machine doesn't take the stream: ${e instanceof Error ? e.message : String(e)}`);
          drop(joined, 1011, "the machine doesn't take the stream");
        },
      );
    },
    message(data, binary) {
      const joined = now;
      if (!joined || joined.over) return;
      if (!binary) return drop(joined, 1003, "a text from the service");
      const { link } = joined;
      if (!joined.toMachine && joined.stream) joined.movedAt = Date.now();
      joined.toMachine += data.length;
      if (joined.toMachine > HOLD_AT) link.hold();
      // In the order they came, one after the other.
      joined.last = joined.last
        .then(() => (joined.over ? undefined : joined.stream?.write(data)))
        .then(
          () => {
            if (joined.over) return;
            joined.toMachine -= data.length;
            joined.tookAt = joined.movedAt = Date.now();
            if (joined.toMachine <= HOLD_AT) link.go();
          },
          () => drop(joined, 1000, "the machine's end is over"),
        );
    },
    closed() {
      if (now) drop(now, 1000, "");
      now = undefined;
    },
    stuckAt: () => (now && (!now.stream || now.toMachine) ? now.movedAt : undefined),
    state() {
      const when = (at?: number) => (at === undefined ? "never" : `${seconds(at)} ago`);
      const { toMachine = 0, tookAt, saidAt, link } = now ?? {};
      return {
        silent: "the machine took and said nothing",
        now: `for the machine ${toMachine} bytes, taken ${when(tookAt)}; for the service ${link?.waiting() ?? 0} bytes, said ${when(saidAt)}`,
      };
    },
    refused: on.refused ?? (() => true),
  }, silentMs);
}

/** For the server of the link kept at `path`: `(machine, its name) => end`, to the port its program takes the stream on. */
export function vmLinks(path: string, vms: Pick<Vms, "connect">, port: number, log: (line: string) => void, silentMs?: number): (vm: Vm, name: string) => () => void {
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
      connect: (over) => vms.connect(name, port, over),
      log: (line) => log(`${where}: ${line}`),
    }, silentMs).end;
  };
}
