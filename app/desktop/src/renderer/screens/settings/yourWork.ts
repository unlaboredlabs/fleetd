// What this person's work runs on, read from the workspace for one sentence at the top of AI & models, and what the
// invite form says of who pays (the words and the rule: shared/team.ts).
import type { AiPicksGetOutput, ClaudeAccountsGetOutput, HubRole, KnownModelProvider, PersonModel } from "../../../shared/contracts";
import { invitePays, yourWork, type Paid, type PaidBy } from "../../../shared/team";
import { useData, useHub, useToolQuery } from "../../src/data/react";
import { usePeopleCount } from "../admin/role";
import { useNoMachine } from "./claudeParts";
import { useEndpoints, useServesEndpoints } from "./endpoints/data";
import { useLive } from "./hub";

const noInput = {};

type Me = ClaudeAccountsGetOutput["me"] | PersonModel;

/** A company as this person's work finds it. */
export const paidBy = (company: Paid, me: NonNullable<Me>, connected: boolean): PaidBy => ({
  company,
  connected,
  runsOn: me.runsOn,
  mayUseKey: me.mayUseHubApi,
  signedIn: me.subscription !== undefined,
});

/** What the bots run on: the Leads pick's company, or Auto's now. */
export function botsRunOn(picks: Pick<AiPicksGetOutput, "leads" | "autoLead" | "models">): Paid | "endpoint" | undefined {
  const model = "model" in picks.leads ? picks.leads.model : picks.autoLead?.model;
  const found = picks.models.find((m) => m.id === model);
  if (found === undefined) return undefined;
  if (found.connection !== undefined) return "endpoint";
  const { company } = found;
  return company === "claude" || company === "google" || company === "openai" || company === "xai" ? (company as Paid) : undefined;
}

const useProvider = (provider: KnownModelProvider, enabled: boolean) => useToolQuery("model_accounts_get", { provider }, { enabled }).data;

function useAccounts(enabled: boolean) {
  const claude = useToolQuery("claude_accounts_get", noInput, { enabled }).data;
  const google = useProvider("google", enabled);
  const openai = useProvider("openai", enabled);
  const xai = useProvider("xai", enabled);
  const { endpoints } = useEndpoints(useServesEndpoints());
  return { claude, google, openai, xai, endpoints: endpoints.filter((e) => e.models.some((m) => m.enabled)).map((e) => e.name) };
}

/** The page's sentence; undefined until all it is made from was read. */
export function useYourWork(): ReturnType<typeof yourWork> | undefined {
  const live = useLive();
  const accounts = useAccounts(live);
  const models = useToolQuery("ai_models_get", noInput, { enabled: live }).data;
  const picks = useToolQuery("ai_picks_get", noInput, { enabled: live }).data;
  const noMachine = useNoMachine();
  const cloud = useHub().cloud === true;
  const computers = useData((d) => Object.values(d.machines).some((m) => m.runner === true));
  const people = usePeopleCount();
  if (accounts.claude?.me === undefined || models === undefined || picks === undefined || people === undefined) return undefined;
  const connected = (company: Paid) => models.companies.some((c) => c.company === company && c.connected);
  const companies = (["claude", "google", "openai", "xai"] as const).flatMap((company) => {
    const me: Me = accounts[company]?.me;
    return me === undefined ? [] : [paidBy(company, me, connected(company))];
  });
  // A company still being read would leave the sentence short, then change it.
  if (companies.length < models.companies.length) return undefined;
  return yourWork({ companies, endpoints: accounts.endpoints, bots: botsRunOn(picks), noMachine, computers: cloud && computers, solo: people === 1 });
}

/** The invite form's word on who pays for the work of someone invited as `role`; undefined until read. */
export function useInvitePays(role: HubRole): string | undefined {
  const { claude, google, openai, xai, endpoints } = useAccounts(useLive());
  const cloud = useHub().cloud === true;
  if (claude === undefined) return undefined;
  const key = [claude, google, openai, xai].some((c) => c?.hubApi !== undefined);
  return invitePays(role, { key, endpoint: endpoints.length > 0, membersMay: claude.settings.membersUseHubApi, cloud });
}
