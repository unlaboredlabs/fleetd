// Attachments, artifacts, skills and memory (the hub's hub/artifacts, skills, memory, and hub/intake's attachment
// tools, which the contracts file under orders): what the area serves. The bytes are in the object store
// (./objects.ts), which other areas use too; a typed address is fetched through ./fetch.ts. The memory loop (the hub's
// memory/loops.ts) is the lead's memory calls (./memory_calls.ts, which the leads area dispatches) and the nightly
// refresh (./refresh.ts) with each person's own memory's tidy (./tidy.ts); an import's model turn is ./import.ts and
// ./turn.ts.
import { type Area, failure, outside, perInstance } from "../area.ts";
import { artifactGet, artifactsList } from "./artifacts.ts";
import { check, claim, copyFor, dropRows, get, link, part, put, refs, remove, show, SWEEP_JOB, sweepJob } from "./attachments.ts";
import { ports as chatPorts } from "../chat/ports.ts";
import { executors } from "../tasks/executor/index.ts";
import { DOC_FIND_JOB, docFindJob } from "./doc_find.ts";
import { workspaceFind } from "./find.ts";
import { memoryImport } from "./import.ts";
import { memoryGet, memoryHoldAnswer, memorySet, memoryUndo } from "./memory.ts";
import { movesJob, OBJECTS_JOB, openStore, serveStored } from "./objects.ts";
import { ensureTick, memoryRefreshRun, REFRESH_JOBS } from "./refresh.ts";
import { repoSkills } from "./repo_skills.ts";
import { skillDelete, skillGet, skillInstall, skillOff, skillRan, skillRevert, skillSet, skillsList, skillUpdate } from "./skills.ts";
import { TIDY_JOBS } from "./tidy.ts";
import { stopTurns, wakeTurns } from "./turn.ts";
import { each, everyBot, keyless } from "../seeing.ts";

/** The teams whose refresh pass this instance has made sure of: a droppable cache. */
const ensured = perInstance(() => new Set<string>());

export const area: Area = {
  name: "artifacts",
  tools: {
    // They wait on the object store, which they do with no transaction held (./objects.ts).
    attachment_part: outside((call, input) => part(call, input)),
    attachment_put: outside((call, input) => put(call, input)),
    attachment_get: outside((call, input) => get(call, input)),
    attachment_link: outside((call, input) => link(call, input)),
    attachment_remove: (call, input) => remove(call, input),
    artifacts_list: (call, input) => artifactsList(call, input),
    artifact_get: outside((call, input) => artifactGet(call, input)),
    workspace_find: (call, input) => workspaceFind(call, input),
    // They ask the project's machine for its repo's skills with no transaction held.
    skills_list: outside((call, input) => skillsList(call, input, repoSkills(call.service))),
    skill_get: outside((call, input) => skillGet(call, input, repoSkills(call.service))),
    skill_set: (call, input) => skillSet(call, input),
    skill_delete: (call, input) => skillDelete(call, input),
    skill_revert: (call, input) => skillRevert(call, input),
    skill_off: (call, input) => skillOff(call, input),
    // They fetch a source, which may take a while: no transaction is held meanwhile.
    skill_install: outside((call, input) => skillInstall(call, input)),
    skill_update: outside((call, input) => skillUpdate(call, input)),
    memory_get: (call, input) => memoryGet(call, input),
    memory_set: (call, input) => memorySet(call, input),
    // Undo all keeps what it undid before a change it can't, and answers that change's refusal after the commit.
    memory_undo: outside((call, input) => memoryUndo(call, input)),
    memory_hold_answer: (call, input) => memoryHoldAnswer(call, input),
    // The turn waits on a machine, with no transaction held.
    memory_import: outside((call, input) => memoryImport(call, input)),
    memory_refresh_run: (call, input) => memoryRefreshRun(call, input),
  },
  jobs: {
    ...each(everyBot("kept files, their upkeep and the words they are found by are every bot's"), { [SWEEP_JOB]: sweepJob, [OBJECTS_JOB]: movesJob, [DOC_FIND_JOB]: docFindJob }),
    ...REFRESH_JOBS,
    ...TIDY_JOBS,
  },
  // A stored object by its address, which is the way in: a folder's store alone gives one out, a bucket's are the bucket's own.
  routes: keyless(everyBot("the address is a pass for one file, handed to who was let see it"), [{ method: "ANY", path: "/files/{token}", auth: "team", handle: serveStored }]),
  // The hub's intake loop is its sweep of unfinished uploads, every 10 minutes; its memory loop the refresh's pass.
  loops: ["intake", "memory"],
  events(service, team) {
    wakeTurns(service, team);
    if (team === undefined || ensured(service).has(team)) return;
    ensured(service).add(team);
    void service.db.transaction(team, (tx) => ensureTick(tx)).catch((error) => {
      ensured(service).delete(team);
      console.error(`memory refresh: its pass not added: ${failure(error)}`);
    });
  },
  // Chat checks, shows and claims a message's files here from the instance's start.
  start(service) {
    openStore(service);
    chatPorts(service).attachments = { check, refs, claim, copyFor, dropRows, show };
    // Every Skill call a lead or agent finishes counts as its bot's last use of it (the hub's leads/loops.ts).
    executors(service).sinks.skill = (team, thread, skill) =>
      void service.db.transaction(team, (tx) => skillRan(tx, thread, skill, service.clock.now())).catch((error: unknown) => console.warn(`skills: a use not kept: ${failure(error)}`));
  },
  drain: (service) => stopTurns(service),
};
