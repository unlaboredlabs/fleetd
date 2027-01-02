// No model connected for fleetd's computers (the hub's leads/placement.ts `leadBlocker` "model"): a lead placed there
// would start with no login at all, as fleetd's computers have none of their own, so it doesn't start. Its bot is blocked "Connect a model to start" (src/status/rows.ts, with Connect beside it), a message waits
// saying so (src/chat/flow.ts), and it goes in by itself once a model is connected (./signed_in.ts `modelConnected`).
import { CONNECT_MODEL, NO_MODEL_ON, noModelOnSaid } from "fleetd/hub/leads/placement";
import { companyOf, resolvePick } from "fleetd/shared/ai_models";
import { isConnectionModel } from "fleetd/shared/connections";
import { ToolError } from "fleetd/shared/errors";
import type { AiCompany, ProjectRef } from "fleetd/contracts";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { together, type Tx } from "../area.ts";
import { ownMachinesOnly } from "../machines/own.ts";
import { ownRunners } from "../machines/own_runners.ts";
import { AI_SETTINGS } from "../settings_path.ts";

export { CONNECT_MODEL };

/** What a message waiting for a model says (the hub's chat/flow.ts `noMachineWaiting`): Connect goes beside it. */
export const CONNECT_MODEL_WAITING = `${CONNECT_MODEL}. Sign in to one in ${AI_SETTINGS}; your message goes in by itself then.`;

/**
 * Whether no computer of the team's own takes bot `r`'s lead only for want of a model (the hub's leads/placement.ts
 * `leadBlocker` "model"): the team has connected none, and one that runs agents is linked with no login of its own
 * (src/link/rows.ts `verdictOf`). A bot kept to its own machine asks only about that one. A connected account that is
 * refused there is not this: connecting a model again wouldn't mend it. Asked once nothing else can take the lead.
 */
export async function ownNoModel(tx: Tx, r: ProjectRef): Promise<boolean> {
  const [own, home, rows] = await together(
    ownRunners(tx),
    ownMachinesOnly(tx, r),
    tx<{ machine_id: string }[]>`
      select machine_id from machine_links
      where connection_id is not null and runner ->> 'problem' is not null and runner ->> 'cause' = 'claude_login'
        and not exists (select 1 from claude_accounts) and not exists (select 1 from model_accounts)`,
  );
  return rows.some((row) => own.includes(row.machine_id) && (!home || row.machine_id === r.machineId));
}

/**
 * Whether no model reaches the lead of each of `refs` on fleetd's computers: the company of the model its Leads pick
 * runs on (the bot's, else the workspace's; Auto's among the companies connected) has no account the workspace's work
 * runs on there (its key, the owner's plan or sign-in). A lead on Claude with only Google connected is held, as one with
 * none is: claude would start there with no login. One set up but not on fleetd's computers yet is not this: its start
 * says that itself. No `refs`: the workspace's own Leads pick, for a bot that has none of its own.
 */
export async function hostedNoModelOf(tx: Tx, refs: readonly (ProjectRef | undefined)[], launchModel?: string, person?: string): Promise<boolean[]> {
  if (refs.length === 0) return [];
  // Read lazily: the vault's accounts load the link area, which loads the chat that reads this.
  const [{ settings, setup: claudeSetup, whoseForLead }, { setup: modelSetup }, { autoModelFor, isPinned, offering, pickLevelKey, picksByLevel }, { listPeople }] = await Promise.all([
    import("../vault/claude_accounts.ts"),
    import("../vault/model_accounts.ts"),
    import("../projects/picks.ts"),
    import("../people/store.ts"),
  ]);
  let resolved: AiCompany[];
  if (launchModel !== undefined) {
    const company = companyOf(launchModel);
    resolved = refs.map(() => company);
  } else {
    const [offered, byLevel] = await together(offering(tx), picksByLevel(tx));
    const ws = byLevel.get(pickLevelKey()) ?? {};
    const { companies, refused, on } = offered;
    resolved = refs.map((r) => {
      const bot = r === undefined ? undefined : byLevel.get(pickLevelKey(r));
      const pick = resolvePick(bot?.leads, ws.leads);
      return companyOf(isPinned(pick) ? pick.model : autoModelFor(companies, refused, undefined, on).model);
    });
  }
  // A model of an endpoint the team added runs on its key, no company's account.
  const added = (company: AiCompany) => company.startsWith("@");
  const needed = [...new Set(resolved)].filter((c) => !added(c));
  const shared = needed.length > 1 ? await together(listPeople(tx, false), settings(tx)).then(([people, set]) => ({ people, settings: set })) : undefined;
  const loaded = await together(
    ...needed.map((company) => (company === "claude" ? claudeSetup(tx, shared) : modelSetup(tx, company, shared))),
  );
  const setupOf = new Map(needed.map((c, i) => [c, loaded[i]!]));
  const whose = whoseForLead(person);
  return resolved.map((company) => {
    if (added(company)) return false;
    const setup = setupOf.get(company)!;
    return company === "xai" ? setup.runsOn(whose).kind !== "account" : setup.runsOn(whose, RUNNER_ID).kind === "machine_login";
  });
}

/** `hostedNoModelOf` for one bot's lead (none: a bot with no Leads pick of its own). */
export const hostedNoModel = async (tx: Tx, r?: ProjectRef, launchModel?: string, person?: string): Promise<boolean> => (await hostedNoModelOf(tx, [r], launchModel, person))[0]!;

/** What a message says while an endpoint is added and none of its models is on (the hub's chat/flow.ts `go`). */
export const switchOnWaiting = (): string => `${noModelOnSaid()} Your message goes in by itself then.`;

/**
 * Whether nothing runs the lead of each of `refs` only because no model is switched on (the hub's projects/picks.ts
 * `noModelOn`): endpoints are added with none of their models on, and no company is connected, neither the team's nor a
 * machine's own Claude login. Said in place of "Connect a model", as one is connected. A pick of an endpoint's model,
 * and a lead already running on one, run on after it is switched off. On any machine: Auto names a Claude model there, which can't start.
 * Only what the asker sees: the answer is for the bots handed in, which the asker named.
 */
export async function noModelOnOf(tx: Tx, refs: readonly (ProjectRef | undefined)[], launchModel?: string): Promise<boolean[]> {
  const none = refs.map(() => false);
  if (refs.length === 0 || isConnectionModel(launchModel)) return none;
  const [off] = await tx`select 1 from ai_connections where not exists (select 1 from ai_connection_models where enabled = 1) limit 1`;
  if (!off) return none;
  const { connectedCompanies, isPinned, pickLevelKey, picksByLevel } = await import("../projects/picks.ts");
  if ((await connectedCompanies(tx)).length > 0) return none;
  if (launchModel !== undefined) return refs.map(() => true);
  const [byLevel, running] = await together(picksByLevel(tx), tx<{ m: string; p: string; model: string }[]>`
    select machine_id as m, project_id as p, profile_launched::jsonb ->> 'model' as model from leads where profile_launched::jsonb ->> 'model' is not null`);
  const onEndpoint = new Set(running.filter((l) => isConnectionModel(l.model)).map((l) => `${l.m}/${l.p}`));
  const ws = byLevel.get(pickLevelKey()) ?? {};
  return refs.map((r) => {
    if (r !== undefined && onEndpoint.has(`${r.machineId}/${r.projectId}`)) return false;
    const pick = resolvePick(r === undefined ? undefined : byLevel.get(pickLevelKey(r))?.leads, ws.leads);
    return !(isPinned(pick) && isConnectionModel(pick.model));
  });
}

/** `noModelOnOf` for one bot's lead. */
export const noModelOn = async (tx: Tx, r?: ProjectRef, launchModel?: string): Promise<boolean> => (await noModelOnOf(tx, [r], launchModel))[0]!;

/** …and the refusal that holds its start, as `connectModel`'s does. */
export const switchOnModel = (): ToolError =>
  new ToolError("machine_offline", `${NO_MODEL_ON}.`, `Switch one on in ${AI_SETTINGS}; the lead starts and your message goes in by itself then.`);

/** Whether a refusal is `switchOnModel`'s. */
export const isSwitchOnModel = (error: { message: string } | undefined): boolean => error?.message.startsWith(NO_MODEL_ON) === true;

/** The refusal that holds a lead's start while no model is connected (the hub's leads/index.ts `noLeadMachine`): the
 * code of a machine that isn't there, so the message waits without a line of its own, as for an offline machine. */
export const connectModel = (): ToolError =>
  new ToolError("machine_offline", `${CONNECT_MODEL}.`, `Sign in to a model in ${AI_SETTINGS}; the lead starts and your message goes in by itself then.`);

/** Whether a refusal is `connectModel`'s. */
export const isConnectModel = (error: { message: string } | undefined): boolean => error?.message.startsWith(CONNECT_MODEL) === true;
