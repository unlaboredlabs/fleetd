// Personal computers ("Let bots use this computer") on fleetd cloud: dedicated `/personal/link` WebSocket,
// human-only management tools, multi-instance command/file routing, and `personal_computer` lead calls.
import { PC_LINK_PATH } from "fleetd/shared/personal_computer_link";
import type { Area } from "../area.ts";
import { personalLinks } from "./links.ts";
import { socket } from "./socket.ts";
import { PRUNE_JOB, prune } from "./store.ts";
import {
  personalComputerDisable,
  personalComputerEnable,
  personalComputerList,
  personalComputerStop,
} from "./tools.ts";
import { each, everyBot, ITS_ASKER, keyless } from "../seeing.ts";

export { LEAD_CALLS } from "./call.ts";
export { notifyPresenceChanged, personalLinks } from "./links.ts";
export { forgetPerson, hasPersonalComputers, pcDigestLineForPerson } from "./store.ts";

export const area: Area = {
  name: "personal",
  tools: {
    personal_computer_list: personalComputerList,
    personal_computer_enable: personalComputerEnable,
    personal_computer_disable: personalComputerDisable,
    personal_computer_stop: personalComputerStop,
  },
  routes: keyless(everyBot("a person's own computers are no bot's"), [{ method: "GET", path: PC_LINK_PATH, auth: "team", socket }]),
  loops: ["personal_computers"],
  jobs: each(everyBot("a person's own computers are no bot's"), { [PRUNE_JOB]: prune }),
  peer: each(ITS_ASKER, {
    "/personal/request": (request, service) => personalLinks(service).onRequest(request),
    "/personal/reply": (request, service) => personalLinks(service).onReply(request),
    "/personal/replaced": (request, service) => personalLinks(service).onReplaced(request),
    "/personal/revoked": (request, service) => personalLinks(service).onRevoked(request),
  }),
  events: (service, team, types) => {
    if (types === undefined || types.has("people.changed") || types.has("personal_computer.changed")) {
      void personalLinks(service).recheck(team, { notifyAbsence: types === undefined || types.has("people.changed") });
    }
  },
  beat: (service) => personalLinks(service).beat(),
  drain: (service) => personalLinks(service).drain(),
};
