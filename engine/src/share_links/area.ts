// Share links (the hub's hub/share_links): a port on one of the workspace's machines, or on an agent's computer on
// fleetd's computers, opened at `https://<name>.<preview domain>` for the workspace's signed-in members alone. The
// registry and its audit lines are ./rows.ts and ./tools.ts, the preview host's gate and the web app's way in
// ./gate.ts, the streams to a port ./dial.ts, the limits and the operator's switch ./limits.ts.
import type { LeadCall, LeadCaller } from "fleetd/hub/lead_calls/types";
import { type Area, outside, type Service } from "../area.ts";
import { boxPeer, dialSocket, joinPeer, refusedPeer } from "./dial.ts";
import { gate, routes as gateRoutes } from "./gate.ts";
import { previews } from "./limits.ts";
import { endEnded, servePeer } from "./serve.ts";
import { list, openLink, renew, revoke, settingsSet, sharePort, sharePortCall } from "./tools.ts";
import { each, everyBot, ITS_ASKER, keyless } from "../seeing.ts";

export const area: Area = {
  name: "share_links",
  tools: {
    share_port: ({ service, tx, team, caller }, input) => sharePort(service, tx, team, caller, input),
    share_links_list: ({ service, tx, caller }) => list(service, tx, caller),
    share_link_renew: ({ service, tx, caller }, input) => renew(service, tx, caller, input),
    share_link_revoke: ({ service, tx, team, caller }, input) => revoke(service, tx, team, caller, input),
    share_link_open: outside(({ service, team, caller }, input) => openLink(service, team, caller, input)),
    share_links_settings_set: ({ service, tx, team, caller }, input) => settingsSet(service, tx, team, caller, input),
  },
  routes: keyless(everyBot("a link is found by its own name, and its gate asks who may open it"), [...gateRoutes, { method: "GET", path: "/preview/{token}", auth: "team", socket: dialSocket }]),
  peer: each(ITS_ASKER, { "/share_links/join": joinPeer, "/share_links/box": boxPeer, "/share_links/refused": refusedPeer, "/share_links/serve": servePeer }),
  sends: ["preview_dial", "share_kept"],
  loops: ["share_links"],
  // An order closed or an agent stopped: its agents' links end (./serve.ts).
  events(service, team, types) {
    if (team === undefined) return;
    if (types !== undefined && !types.has("task.cancelled") && !types.has("workstream.done") && !types.has("workstream.state")) return;
    void endEnded(service, team);
  },
  async beat(service) {
    await previews(service).reload();
    await gate(service).beat();
  },
};

/** The agents' `share_port`, a lead call (src/leads/calls.ts). */
export const LEAD_CALLS = { share_port: (service: Service, team: string, caller: LeadCaller, call: LeadCall) => sharePortCall(service, team, caller, call as Record<string, unknown>) };
