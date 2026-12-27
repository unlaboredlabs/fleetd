// `fleetd login` and `fleetd logout` (the hub's hub/login): the command line signs in once in the browser and
// gets a device key of the person who allowed it, which their Devices list shows and signs out like any other.
// What the command line calls is ./http.ts; the approve page, on the web app's host, is ./approve.ts; the sign-ins
// themselves are ./logins.ts.
import type { Area, Service } from "../area.ts";
import { WEB_HOST } from "../web/origin.ts";
import { approveAnswer, approvePage } from "./approve.ts";
import { APPROVE_PATH, approveOnTeam, loginPoll, loginStart, logout } from "./http.ts";
import { prune } from "./logins.ts";

/** How often an instance drops the sign-ins long run out. */
const PRUNE_EVERY_MS = 10 * 60_000;
let pruned = 0;

export const area: Area = {
  name: "login",
  routes: [
    // On a team's address: the team is the address's; the secrets are the credential.
    { method: "POST", path: "/login/start", auth: "team", handle: loginStart },
    { method: "POST", path: "/login/poll", auth: "team", handle: loginPoll },
    { method: "ANY", path: APPROVE_PATH, auth: "team", handle: approveOnTeam },
    { method: "POST", path: "/logout", auth: "key", handle: logout },
    // On the web app's host: `fleetd login` with no address, and the approve page.
    { host: WEB_HOST, method: "POST", path: "/login/start", auth: "none", handle: loginStart },
    { host: WEB_HOST, method: "POST", path: "/login/poll", auth: "none", handle: loginPoll },
    // One route a path: the page on GET, its form's answer on POST.
    { host: WEB_HOST, method: "ANY", path: APPROVE_PATH, auth: "none", handle: (asked, service) => (asked.request.method === "POST" ? approveAnswer(asked, service) : approvePage(asked, service)) },
  ],
  async beat(service: Service) {
    const now = service.clock.now();
    if (now - pruned < PRUNE_EVERY_MS) return;
    pruned = now;
    await prune(service.db, now);
  },
};
