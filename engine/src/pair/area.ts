// Pairing a person's device (the hub's hub/pair): one-time codes and invites, POST /pair with its limiter, and Pair
// a phone. The agents' Mac's six-digit codes and POST /pair/mac enrol a machine: they are the machines area's.
import type { Area, Service } from "../area.ts";
import { pair, pairLook } from "./http.ts";
import { PRUNE_JOB, runPrune } from "./prune.ts";
import { pairCodeCreate } from "./tools.ts";

/** What the workspace is called: its title, else its address's name. */
async function called(service: Service, id: string, hubUrl: string): Promise<string> {
  const [team] = await service.db.sql<{ title: string | null; name: string }[]>`select title, name from teams where team_id = ${id}`;
  return team?.title ?? team?.name ?? (new URL(hubUrl).hostname.split(".")[0] as string);
}

export const area: Area = {
  name: "pair",
  jobs: { [PRUNE_JOB]: (run) => runPrune(run) },
  // The hub's sweep of spent codes.
  loops: ["pair"],
  tools: {
    pair_code_create: async ({ tx, caller, clock, team, service }, input) => await pairCodeCreate(tx, caller, input, clock, { hubUrl: await service.hubUrl(team) }),
  },
  routes: [
    {
      method: "POST",
      path: "/pair",
      // No key: the code is the credential, looked up in the team of the address.
      auth: "team",
      async handle(asked, service) {
        const hubUrl = await service.hubUrl(asked.team);
        const hubName = await called(service, asked.team, hubUrl);
        return await pair(service.db, asked.request, {
          team: asked.team,
          hubUrl,
          hubName,
          address: asked.remote,
          now: service.clock.now(),
        });
      },
    },
    {
      method: "POST",
      path: "/pair/look",
      auth: "team",
      async handle(asked, service) {
        const hubName = await called(service, asked.team, await service.hubUrl(asked.team));
        return await pairLook(service.db, asked.request, { team: asked.team, hubName, address: asked.remote, now: service.clock.now() });
      },
    },
  ],
};
