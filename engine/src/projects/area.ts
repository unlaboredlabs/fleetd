// Projects, repos and profiles (the hub's hub/projects, repos, project_lead, policy): what the area serves is
// adding, discovering and removing projects, their repos, a clone's progress and the `projects` loop, their settings,
// profiles and approvals, what a project paid with the card it pays with (./purchases.ts), and a lead's confirm step
// on a site (./confirm.ts).
//
// What it reaches in other areas goes through ./seams.ts: `area` runs on the service's own, and
// `projectsArea(seams)` takes others (the tests').
import m202612271256_projects_issues_since from "../../migrations/202612271256_projects_issues_since.sql" with { type: "text" };
import { type Area, outside } from "../area.ts";
import { ports as chatPorts } from "../chat/ports.ts";
import { executors } from "../tasks/executor/index.ts";
import { add } from "./add.ts";
import { INTRO_JOB, introJob } from "./intro.ts";
import { adminOnly } from "./admin_only.ts";
import { leadCalls, PROPOSAL_JOB, proposalJob, setupUndo } from "./calls.ts";
import { progress, renew, watch, WATCH_JOB } from "./clones.ts";
import { type Ctx, discover } from "./discover.ts";
import { avatarGet, avatarSet, iconSet } from "./look.ts";
import { CHECKER_LOOP, woken } from "./checker.ts";
import { CONFIRM_CALLS } from "./confirm.ts";
import { imageChanged, rebuild } from "./image.ts";
import { pass } from "./loops.ts";
import { approvals, approvalsSet, archive, projectFiles, signinsForget, siteRevoke, sites } from "./project_lead.ts";
import { builtinModels, models, modelsServed, profileCreate, profileDelete, profilesGuideSet, profilesList, profileUpdate } from "./profiles.ts";
import { servedModels } from "./models.ts";
import { aiModelAdd, aiModelRemove, aiModelSet, aiModelsGet } from "./ai_models.ts";
import { connectionTools } from "./connection_tools.ts";
import { noteStart } from "./tool_options_follow.ts";
import { toolOptionTools } from "./tool_options_tools.ts";
import { aiPicksGet, aiPicksSet } from "./picks.ts";
import { AI_CHIPS, checkChips, chipModels, presetAdd, presetDelete, presetRename, presetsGet } from "./presets.ts";
import { cardSet, purchaseCalls, purchases } from "./purchases.ts";
import { orderRefusal, orderVarSaved } from "./order_env.ts";
import { DELETE_JOB, deleteJob, leaveJob, remove } from "./remove.ts";
import * as repos from "./repos.ts";
import { envSet, settingsGet, settingsSet } from "./settings.ts";
import { aiSetupPreview, aiSetupSet, aiSetupsGet } from "./setups.ts";
import { ERASE_OBJECTS_JOB, type Seams, STAND_INS } from "./seams.ts";
import { LEAVE_JOB } from "./store.ts";
import { each, everyBot, labelled, REMOVED } from "../seeing.ts";

export function projectsArea(seams: Seams): Area {
  const ctx = (call: { service: Ctx["service"]; team: string; clock: Ctx["clock"] }): Ctx => ({ service: call.service, team: call.team, clock: call.clock, seams });
  return {
    name: "projects",
    migrations: [{ name: "202612271256_projects_issues_since", sql: m202612271256_projects_issues_since }],
    abilities: [AI_CHIPS],
    // Only admins change a bot's safety settings or delete it, whichever area serves the tool (./admin_only.ts).
    guard: adminOnly,
    tools: labelled(REMOVED, ["ai_model_remove"], {
      project_discover: outside((call, input) => discover(ctx(call), call.caller, input)),
      project_add: outside((call, input) => add(ctx(call), call.caller, input)),
      project_remove: outside((call, input) => remove(ctx(call), call.caller, input)),
      project_repo_add: outside((call, input) => repos.add(ctx(call), call.caller, input)),
      project_repo_list: ({ tx, caller }, input) => repos.list(tx, caller, input),
      project_repo_remove: (call, input) => repos.remove(call.tx, ctx(call), call.caller, input),
      project_settings_get: outside((call, input) => settingsGet(ctx(call), call.caller, input)),
      project_settings_set: outside((call, input) => settingsSet(ctx(call), call.caller, input)),
      project_env_set: outside((call, input) => envSet(ctx(call), call.caller, input)),
      project_image_rebuild: outside((call, input) => rebuild(ctx(call), call.caller, input)),
      project_icon_set: iconSet,
      project_avatar_set: avatarSet,
      project_avatar_get: avatarGet,
      project_setup_undo: outside((call, input) => setupUndo(ctx(call), call.caller, input)),
      project_files: outside((call, input) => projectFiles(ctx(call), call.caller, input)),
      project_archive: outside((call, input) => archive(ctx(call), call.caller, input)),
      project_sites: sites,
      project_site_revoke: siteRevoke,
      project_purchases: purchases,
      project_card_set: cardSet,
      project_approvals: approvals,
      project_approvals_set: approvalsSet,
      project_signins_forget: outside((call, input) => signinsForget(ctx(call), call.caller, input)),
      // The models they offer may be asked of a machine: read before their transaction.
      profiles_list: outside(async (call, input) => {
        const [listed, others] = await modelsServed(seams, call.service, call.team);
        const served = listed[1] === "api" ? { ...others, claude: new Set(listed[0].map((m) => m.id)) } : others;
        return await call.service.db.transaction(call.team, (tx) => profilesList({ ...call, tx }, listed, input, served));
      }),
      profile_create: outside(async (call, input) => {
        const listed = await models(seams, call.service, call.team);
        return await call.service.db.transaction(call.team, (tx) => profileCreate({ ...call, tx }, listed, input));
      }),
      profile_update: outside(async (call, input) => {
        const listed = input.model === undefined ? builtinModels() : await models(seams, call.service, call.team);
        return await call.service.db.transaction(call.team, (tx) => profileUpdate({ ...call, tx }, listed, input));
      }),
      profile_delete: (call, input) => profileDelete(call, input),
      profiles_guide_set: (call) => profilesGuideSet(call),
      // Reads that only show the lists answer with the last one at once: a machine's list that comes after tells the
      // apps to read again (./models.ts). What picks or starts a model waits for it, and a pick waits until the key's
      // list is in, so none the key doesn't serve is saved unchecked.
      ai_picks_get: outside(async (call, input) => {
        const served = await servedModels(call.service, call.team, { waitMs: 0 });
        return await call.service.db.transaction(call.team, (tx) => aiPicksGet({ ...call, tx }, input, served));
      }),
      ai_picks_set: outside(async (call, input) => {
        const served = await servedModels(call.service, call.team, { checked: true });
        return await call.service.db.transaction(call.team, (tx) => aiPicksSet({ ...call, tx }, input, served));
      }),
      // The recommended setups (./setups.ts), read and changed as the picks are.
      ai_setups_get: outside(async (call) => {
        const served = await servedModels(call.service, call.team, { waitMs: 0 });
        return await call.service.db.transaction(call.team, (tx) => aiSetupsGet({ ...call, tx }, served));
      }),
      ai_setup_preview: outside(async (call, input) => {
        const served = await servedModels(call.service, call.team, { checked: true });
        return await call.service.db.transaction(call.team, (tx) => aiSetupPreview({ ...call, tx }, input, served));
      }),
      ai_setup_set: outside(async (call, input) => {
        const served = await servedModels(call.service, call.team, { checked: true });
        return await call.service.db.transaction(call.team, (tx) => aiSetupSet({ ...call, tx }, input, served));
      }),
      ai_chip_catalog: outside(async (call) => {
        const served = await servedModels(call.service, call.team, { checked: true });
        return call.service.db.transaction(call.team, (tx) => chipModels({ ...call, tx }, served));
      }),
      ai_presets_get: presetsGet,
      ai_preset_add: outside(async (call, input) => {
        const served = await servedModels(call.service, call.team, { checked: true });
        return call.service.db.transaction(call.team, (tx) => presetAdd({ ...call, tx }, input, served));
      }),
      ai_preset_rename: presetRename,
      ai_preset_delete: presetDelete,
      // Settings › AI's models (./ai_models.ts): each company's live list is asked of a machine before the transaction.
      ai_models_get: outside(async (call) => {
        const served = await servedModels(call.service, call.team, { waitMs: 0 });
        return await call.service.db.transaction(call.team, (tx) => aiModelsGet({ ...call, tx }, served));
      }),
      ai_model_set: outside(async (call, input) => {
        const served = await servedModels(call.service, call.team);
        return await call.service.db.transaction(call.team, (tx) => aiModelSet({ ...call, tx }, input, served));
      }),
      // Its test call runs with no transaction open.
      ai_model_add: outside(async (call, input) => aiModelAdd(call, input, await servedModels(call.service, call.team))),
      ai_model_remove: outside(async (call, input) => {
        const served = await servedModels(call.service, call.team);
        return await call.service.db.transaction(call.team, (tx) => aiModelRemove({ ...call, tx }, input, served));
      }),
      ...connectionTools,
      ...toolOptionTools,
    }),
    node: each(everyBot("a clone is known by its id, before its bot is there"), { clone_progress: progress }),
    jobs: each(everyBot("a bot being added isn't there yet, and one deleted goes from everything that kept its name"), {
      [WATCH_JOB]: watch,
      [PROPOSAL_JOB]: proposalJob(seams),
      [INTRO_JOB]: introJob,
      // A bot's delete after its answer: its node takes it out, then the hub erases it (./remove.ts).
      [DELETE_JOB]: deleteJob(seams),
      // An erased bot is taken off the other computers it worked on (./remove.ts).
      [LEAVE_JOB]: leaveJob(seams),
      // What an erase leaves to other areas (./erased.ts), loaded when they run: it reaches areas that load this one.
      [ERASE_OBJECTS_JOB]: async (run, job) => (await import("./erased.ts")).eraseObjects(run, job),
    }),
    loops: ["projects", CHECKER_LOOP, "connections", "tool_options"],
    beat: renew,
    // Chat asks for an order's variables through its seam: it doesn't import this area, which reaches it back.
    start(service) {
      chatPorts(service).orderVars = { refusal: orderRefusal, saved: orderVarSaved };
      chatPorts(service).prepareChipCheck = async (team, chips) => {
        const served = await servedModels(service, team, { checked: true });
        return (tx) => checkChips(tx, chips, served);
      };
      // A node's word that a checkout's computer image changed reaches the apps of every bot holding it.
      executors(service).sinks.image = (tx, machineId, projectId) => imageChanged(tx, service.clock, machineId, projectId);
      executors(service).sinks.toolOptions = (tx, team, thread, start) => noteStart({ service, team }, tx, thread, start);
    },
    events: (service, team, types) => {
      woken(service, team);
      if (team === undefined) return;
      if (types !== undefined) {
        let relevant = false;
        for (const t of types) {
          if (
            t === "project.removed" ||
            t === "workstream.done" ||
            t === "workstream.cancelled" ||
            t === "workstream.updated" ||
            t === "workstream.state" ||
            t.startsWith("machine.")
          ) {
            relevant = true;
            break;
          }
        }
        if (!relevant) return;
      }
      void pass(service, seams, team);
    },
  };
}

export const area: Area = projectsArea(STAND_INS);

/** The lead's setup calls and confirm step, and its node's purchase calls, for the leads area's dispatch (src/leads/calls.ts `OPS`). */
export const LEAD_CALLS = { ...leadCalls(STAND_INS), ...purchaseCalls(STAND_INS), ...CONFIRM_CALLS };
