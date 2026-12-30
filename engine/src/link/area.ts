// The machine link, /node/link (the hub's hub/link): what the area serves. A team's machines link to the team's
// address as an unchanged node links to a hub: the socket is in ./socket.ts, a machine's rows in ./rows.ts, its
// enrollment and key in ./enrol.ts, and a command for a machine whose socket is on another instance in ./links.ts.
//
// Another area talks to a machine through `links(service)` (request, send) and reads it with `machineLink`; a
// machine's frames reach an area through the tags it declares (`Area.node`), in the order the machine sent them.
//
// The hub's link loop (heartbeats down, a machine silent for 45 s marked offline) is a timer per socket on the
// instance that holds it, and the `link.silence` job for a machine whose instance went away with its socket.
import quietMigration from "../../migrations/202612300500_link_quiet.sql" with { type: "text" };
import { addJob, type Area, type NodeHandler } from "../area.ts";
import { links } from "./links.ts";
import { SILENCE_JOB, silence } from "./rows.ts";
import { socket } from "./socket.ts";
import { each, everyBot, ITS_ASKER, keyless } from "../seeing.ts";

export { links } from "./links.ts";
export { createEnrollToken, nodeKey, removeMachine } from "./enrol.ts";
export { anotherMac, type MachineLink, machine, machineBoxKey, machineIds, machineLink } from "./rows.ts";

/** The socket takes these itself, before any area's handler: a hello is the handshake, the other two write the machine's rows. */
const taken: NodeHandler = () => {};

export const area: Area = {
  name: "link",
  migrations: [{ name: "202612300500_link_quiet", sql: quietMigration }],
  routes: keyless(everyBot("a computer is every bot's on it"), [{ method: "GET", path: "/node/link", auth: "team", socket }]),
  node: each(everyBot("a computer is every bot's on it"), { hello: taken, hb: taken, slept: taken }),
  sends: ["challenge", "welcome", "hb"],
  loops: ["link"],
  jobs: each(everyBot("a silent computer is every bot's on it"), {
    // One per machine that isn't offline, looking again when the silence could be over.
    [SILENCE_JOB]: async ({ tx, clock }, job) => {
      const { machineId } = job.data as { machineId: string };
      const again = await silence(tx, clock, machineId);
      if (again !== undefined) await addJob(tx, SILENCE_JOB, { machineId }, again);
    },
  }),
  peer: each(ITS_ASKER, {
    "/link/request": (request, service) => links(service).onRequest(request),
    "/link/bound-request": (request, service) => links(service).onRequest(request),
    "/link/bound-send": (request, service) => links(service).onSend(request),
    "/link/reply": (request, service) => links(service).onReply(request),
    "/link/send": (request, service) => links(service).onSend(request),
    "/link/replaced": (request, service) => links(service).onReplaced(request),
    "/link/removed": (request, service) => links(service).onRemoved(request),
  }),
  beat: (service) => links(service).beat(),
  drain: (service) => links(service).drain(),
};
