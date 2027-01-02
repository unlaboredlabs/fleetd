// A statement on rows that each belong to a bot says which bot it is about, runs for every bot, or is marked as what its
// asker sees (./bot_queries.ts says why). The harness's watch fails a test that runs one which does none of it; this test
// reads src/ for those no test runs, and keeps the list of them.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { expect, test } from "bun:test";
import { connect } from "../src/db.ts";
import { forEveryBot } from "../src/hidden.ts";
import { projectsOf } from "../src/tasks/executor/store.ts";
import { byPerson, bySystem, viewing } from "../src/viewer.ts";
import { ENGINE, marked, type Place, placeAt, unnamedAsked } from "./bot_queries.ts";
import { unnamed } from "./bot_statement.ts";
import { queries } from "./bot_queries_scan.ts";
import { database, team } from "./harness.ts";

/**
 * The functions whose statements say none of it in a way this test can read, by why that is right: the file in src/, and
 * its functions as `placeAt` names them. An entry says so here alone: a statement of theirs that runs for a person, a bot
 * or a connector still fails the test it runs in. Before adding one, name the bot, use `forEveryBot` or mark it.
 */
const LISTED: Record<string, Record<string, string>> = {
  // Jobs, hooks, a computer's frames, routes without a key, tools labelled for every bot (src/seeing.ts), and what is
  // only called inside `forEveryBot`.
  "only the workspace's own work runs it, which sees every bot": {
    "app/channel.ts": "pageQuery",
    "artifacts/attachments.ts": "sweepJob sweepUnused",
    "artifacts/doc_find.ts": "GONE STALE",
    "artifacts/instructions_migration.ts": "deliver",
    "artifacts/refresh.ts": "projectsOf tick",
    "artifacts/tidy.ts": "bots refreshesDone wroteIn",
    "audit/prune.ts": "prune runPrune",
    "audit/record.ts": "forgetName",
    "automations/mail.ts": "match wakeMail",
    "automations/push.ts": "batchAfterCursor forgetPerson takePage",
    "browser/app.ts": "rtcReport",
    "browser/hosting.ts": "activeBrowserPolicies",
    "browser/jobs.ts": "JOBS",
    "browser/live.ts": "Live.beat Live.stepsReported",
    "browser/places.ts": "heldOn placeByRelay",
    "browser/screens.ts": "endIdle handBackIdle screensBusy serveWaits",
    "browser/signins.ts": "keepWithVault sealedRows",
    "browser/store.ts": "endOutlived prune tellNodes",
    "chat/find_moved.ts": "findMovedJob",
    "chat/follow.ts": "follow look sendHeld",
    "chat/messages.ts": "forgetStops handOn saidStop",
    "chat/requests.ts": "checkMachine closeEndedCommands closeEndedSignIns",
    "event_bots.ts": "aboutBots",
    "github/issue_rows.ts": "botFor get",
    "github/owned.ts": "ownersBot tellBots",
    "github/people.ts": "forgetPerson",
    "github/sessions.ts": "keptAll",
    "github/webhook.ts": "webhookRoute",
    "hosts/order_tokens.ts": "due forgetPerson holding keptAll",
    "hosts/rows.ts": "ticking",
    "hosts/webhook.ts": "act",
    "leads/back.ts": "onBack",
    "leads/calls.ts": "attribute",
    "leads/failover.ts": "leadsOn moveStranded",
    "leads/follow.ts": "follow look waiting",
    "leads/fresh.ts": "retrySwitches switchThem",
    "leads/lead_wakes.ts": "resumePayerWakes",
    "leads/ports.ts": "PROJECT_ROWS.on",
    "leads/prompts.ts": "Prompts.stale tellChanged",
    "leads/runs_on.ts": "botOfThread",
    "leads/steer.ts": "checkPendingAcks sweep",
    "machines/bring.ts": "onIt",
    "machines/forget.ts": "forget oneStatement",
    "machines/guests.ts": "guests guestsOn",
    "machines/mac_ended.ts": "drainMacEnds eligible",
    "machines/move.ts": "moveBots",
    "machines/places.ts": "prune prunePlaces",
    "machines/remove.ts": "machineRemove",
    "machines/roles.ts": "allRunners liveCounts liveOn machineRoles projectsShown",
    "mcp_servers/jobs.ts": "startJobs",
    "mcp_servers/store.ts": "bots every forgets perBot",
    "orders/follow_up.ts": "followUpPage",
    "people/store.ts": "anonymise",
    "personal/store.ts": "forgetPerson prune",
    "projects/capacity.ts": "replacement",
    "projects/erase.ts": "addedErased erase finishPending spansGone tellErased",
    "projects/erased.ts": "eraseObjects",
    "projects/intro.ts": "introsWaiting",
    "projects/loops.ts": "dropClosed pass",
    "projects/picks.ts": "losePicks",
    "projects/profiles.ts": "following",
    "projects/remove.ts": "leaveJob lockDeletes resumeDeletes",
    "projects/settings.ts": "settle",
    "projects/store.ts": "followRename projectForget repos.withKey",
    "share_links/serve.ts": "endEnded",
    "status/metrics/git_read.ts": "mergedBySha readRepo",
    "status/metrics/github_read.ts": "changeOf owner",
    "status/metrics/pipeline_store.ts": "firstSplit foldSome",
    "status/metrics/project.ts": "knownSince trainOwner",
    "status/metrics/reviews.ts": "backfill foldEscapes prune",
    "status/metrics/store.ts": "forgetProject prune",
    "status/metrics/sweep.ts": "nextOrigin ownerOf sweepable",
    "status/time/hours.ts": "botHours maybeFoldDay",
    "status/time/ingest.ts": "workerHomes",
    "status/time/others.ts": "verdictsOf",
    "status/time/project.ts": "apply close closeLeftParks movedOn projectPage",
    "status/time/store.ts": "eventPage linkParents prune recount resetHours sweepLabels writeClosed",
    "status/time/upkeep.ts": "pruneOld",
    "status/usage/fold.ts": "dropMissingRuns keep pruneTokens",
    "status/usage/runs.ts": "markMissingCounters",
    "tasks/breaker.ts": "closeOn countDeath hold opened restore",
    "tasks/ci_wait.ts": "ciWaitsJob.async monitorDue",
    "tasks/executor/index.ts": "Executors.apply",
    "tasks/executor/store.ts": "caughtUp projectsOf resumeFrom threadsMarkStale",
    "tasks/follow.ts": "followJob providerAnswered turn",
    "tasks/github_reach.ts": "runningOn runsOn",
    "tasks/kept.ts": "prune",
    "tasks/message_wake.ts": "messageWakesJob.async",
    "tasks/outage/outage.ts": "marksMany outageFrom",
    "tasks/queue/queue.ts": "flush",
    "tasks/quiet_end.ts": "quietEndsJob",
    "tasks/retry.ts": "retryJob",
    "tasks/review_places.ts": "reviewPlaces",
    "tasks/signed_out.ts": "startWaiting",
    "tasks/slots.ts": "load observeMachine",
    "tasks/storage.ts": "releasable",
    "tasks/sweep/sweep.ts": "clear sessions sessionsPage tasksPage",
    "tasks/tasks.ts": "startUnread tasks",
    "tasks/usage/usage.ts": "emit pump replay",
    "tasks/watchdog/watchdog.ts": "runningPage watchdogJob.async",
    "tasks/work/follow.ts": "look",
    "tasks/work/landings.ts": "passJob startPass",
    "tasks/work/loop.ts": "workLoop",
    "tasks/work/store.ts": "boundOn due lockActive rootsIn rootsOn scopes scopesOn watchFailing",
    "tasks/worktrees.ts": "closedPage endedPage",
    "train/checkout.ts": "checkoutAt",
    "train/fix_orders.ts": "healFixOrders",
    "train/held.ts": "unlandedChanges",
    "train/main_ci.ts": "fixOrder fixOrderAt openFixOrders orderedAt record rerunning",
    "train/main_red.ts": "observeRed",
    "train/merge.ts": "finishMerged",
    "train/outside.ts": "outsidePass readBases",
    "train/pushes.ts": "pushed",
    "train/ready.ts": "writersOf",
    "train/records.ts": "rebindTrain revertsWaiting toFront",
    "train/red_fix.ts": "redFixes",
    "train/regen.ts": "away back",
    "train/review_read.ts": "latest",
    "train/scheduled.ts": "scheduledFixOrder",
    "train/screens.ts": "owner",
    "train/spans.ts": "checkSpans",
    "train/watch.ts": "baseOfWatch basePrTarget endWatch watches",
    "train/watched.ts": "endWatching",
    "transfer/export.ts": "pageQuery recordingsOf smallRows writeExport",
    "transfer/import.ts": "HOLDS_SQL copyTable countersOf emptyUndone followFromHead importTeam loadHistory numberedPast placePassed relabel undoMove",
    "transfer/private.ts": "leftOutLines",
    "transfer/recordings.ts": "wanted",
    "vault/carried.ts": "forgetCarried plan",
    "vault/deliver.ts": "machineGone reconcileAll rows takenBack tellMachines world",
    "vault/loops.ts": "dropClosed follow look sweepOnce",
    "vault/ports.ts": "projectIds",
    "vault/store.ts": "rewrapAll",
  },
  "it names its bot, by a piece handed in or a key read from the bot's own row just before": {
    "browser/store.ts": "endLeadBrowsers",
    "chat/task_target.ts": "location",
    "projects/calls.ts": "answer",
    "projects/store.ts": "repoRows",
    "status/time/store.ts": "readQuery write",
    "tasks/calls/list.ts": "taskList",
    "tasks/calls/question.ts": "answered",
    "tasks/queue/queue.ts": "removeWrites",
    "train/council.ts": "verdictRows",
    "train/records.ts": "currentWriter",
    "vault/store.ts": "select",
  },
  "its table, which this test can't read, has no bot's rows: the workspace's model accounts, and the file a move brings": {
    "transfer/import.ts": "batchesOf",
    "vault/account_stop.ts": "merge",
  },
  "a repo it doesn't find only gets a token of its own, as any repo no bot has": {
    "hosts/tokens.ts": "known",
  },
};

const at = (comments: string): Place => ({ file: "src/a.ts", name: "a", comments });

test("every statement in src/ on rows that each belong to a bot names it, runs for every bot, is marked, or is listed here", async () => {
  const listed = new Map<string, string>(Object.entries(LISTED).flatMap(([why, files]) => Object.entries(files).flatMap(([file, names]) => names.split(" ").map((name) => [`src/${file} ${name}`, why] as const))));
  const open = new Map<string, string>();
  for (const { file, line, texts, everyBot } of await queries()) {
    if (everyBot) continue;
    const place = placeAt(file, line);
    const text = texts.find((one) => unnamed(one).length > 0 && !marked(place, one));
    if (text !== undefined) open.set(`${file} ${place.name}`, `${file}:${line} ${place.name}: ${text.replace(/\s+/g, " ").trim().slice(0, 160)}`);
  }
  // A reader that no longer finds the statements would find nothing wrong either.
  expect(open.size).toBeGreaterThan(20);
  // Missing: name the bot, run it in `forEveryBot` (src/hidden.ts), or mark it "only what the asker sees: <why>".
  expect([...open].filter(([key]) => !listed.has(key)).map(([, text]) => text)).toEqual([]);
  // Stale: take it out of the list.
  expect([...listed.keys()].filter((key) => !open.has(key))).toEqual([]);
}, 60_000);

test("a statement names its bot by a value for it, or by the id of one row; through another table only when that one is named", () => {
  for (const names of [
    "select 1 from tasks where machine_id = ${} and project_id = ${}",
    "select data from tasks where task_id in (select unnest(${}::text[]))",
    "select data from tasks where task_id = ${}",
    "select t.data from workstreams w join tasks t on t.workstream_id = w.workstream_id where w.workstream_id = ${}",
    "insert into tasks (machine_id, project_id) values (${}, ${})",
    "select 1 from people where name = ${}",
    "with x as (select task_id from changes where change_id = ${}) select 1 from tasks t join x on x.task_id = t.task_id",
    "with x as materialized (select * from tasks) select 1 from x where x.project_id = ${}",
    "select 1 from tasks t where (t.machine_id, t.project_id) in (select machine_id, project_id from leads where thread_id = ${})",
    "select 1 from tasks t left join changes c on c.task_id = t.task_id where t.task_id = any(${})",
    "select case when a then b end, (select max(seq) from events where thread_id = t.thread_id) from threads t where thread_id = $1",
    "with recursive c as (select task_id, data from tasks where task_id = ${} union all select t.task_id, t.data from tasks t join c on t.data ->> 'helperOf' = c.task_id) select * from c",
  ]) expect([names, unnamed(names)]).toEqual([names, []]);
  for (const [says, table] of [
    ["select count(*) from tasks where state = 'running'", "tasks"],
    ["select 1 from tasks where machine_id = ${}", "tasks"],
    ["delete from trains", "trains"],
    ["update leads set switch_to = ${} where profile_launched = ${}", "leads"],
    ["select t.data from workstreams w join tasks t on t.workstream_id = w.workstream_id where w.state = ${}", "workstreams"],
    ["select t.data from workstreams w, tasks t where w.workstream_id = ${}", "tasks"],
    // An id that several bots' rows share, a value that is set, and one that is only shown.
    ["update personal_computer_runs set stopped = true where computer_id = ${}", "personal_computer_runs"],
    ["select count(*) as n from screen_waits where runner_id = ${}", "screen_waits"],
    ["update projects set project_id = ${}", "projects"],
    ["select project_id = ${} as mine from tasks", "tasks"],
    // One that holds for another part of the statement, or only for some rows.
    ["select data from tasks where task_id = ${} union all select data from tasks", "tasks"],
    ["update machine_links set events_seq = (select coalesce(max(seq), 0) from events) where link_id = ${}", "events"],
    ["select 1 from tasks where task_id = ${} or state = 'x'", "tasks"],
    // A table that can't be read here, which may be any.
    ["select repo from ${} order by repo", "${}"],
    ["select 1 from people p, ${} x where p.name = ${}", "${}"],
    ["update ${} set data = ${}", "${}"],
    ["select 1 from tasks t left join changes c on c.task_id = t.task_id and c.change_id = ${}", "tasks"],
    ["select 1 from tasks t where not exists (select 1 from changes c where c.task_id = t.task_id and c.change_id = ${})", "tasks"],
  ] as const) expect([says, unnamed(says)]).toEqual([says, expect.arrayContaining([table])]);
});

test("a statement whose table can't be read here is found too, unless it names its bot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tables-"));
  try {
    const lines = [
      'const tableOf = (tx, access) => tx(access === "read" ? "order_read_tokens" : "order_tokens");',
      "const all = (tx, access) => tx`select person_id from ${tableOf(tx, access)}`;",
      "const ofOrder = (tx, access, order) => tx`select person_id from ${tableOf(tx, access)} where workstream_id = ${order}`;",
      "const sources = (tx, table) => { const source = tx(table); return tx`select repo from ${source}`; };",
      "const cleared = (tx, table) => tx`update ${tx(table)} set blocked = 0`;",
    ];
    writeFileSync(join(dir, "a.ts"), lines.join("\n"));
    expect((await queries([relative(ENGINE, join(dir, "a.ts"))])).map(({ line, texts }) => [line, texts])).toEqual([
      [2, ["select person_id from ${}"]],
      [4, ["select repo from ${}"]],
      [5, ["update ${} set blocked = 0"]],
    ]);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("a mark needs its reason, covers a count only where it says so, and never a write", () => {
  const [read, count, write] = ["select data from tasks", "select count(*) from tasks", "update tasks set data = ${}"];
  const all = (comment: string) => [read, count, write].map((text) => marked(at(comment), text));
  expect(all("// Only what the asker sees: their own board.")).toEqual([true, false, false]);
  expect(all("// Only what the asker sees, counts too: their own board.")).toEqual([true, true, false]);
  expect(all("// Only what the asker sees")).toEqual([false, false, false]);
  expect(all("// Their own board.")).toEqual([false, false, false]);
  expect(marked(at("// Only what the asker sees: their own board."), "delete from ${}")).toBe(false);
});

test("a mark covers its own function or member alone: not the one before it, nor a whole file, object or class", async () => {
  const MARK = "only what the asker sees: their own board.";
  const dir = mkdtempSync(join(tmpdir(), "marks-"));
  try {
    const lines = [
      `// This file reads ${MARK}`, "", "const first = () => {", "  ask();", "};", "",
      `/** Reads ${MARK} */`, "const second = () => {", "  ask();", "};", "",
      `/** Each reads ${MARK} */`, "export const tools = {", "  one() {", "    ask();", "  },", `  // Reads ${MARK}`, "  two() {", "    ask();", "  },", "  three() {", `    // Reads ${MARK}`, "    ask();", "  },", "};", "",
      `// Each reads ${MARK}`, "export class Board {", "  own() {", "    ask();", "  }", "}",
    ];
    writeFileSync(join(dir, "a.ts"), lines.join("\n"));
    const asks = lines.flatMap((line, i) => line.trim() === "ask();" ? [placeAt(relative(ENGINE, join(dir, "a.ts")), i + 1)] : []);
    expect(asks.map((place) => [place.name, marked(place, "select data from tasks")])).toEqual([["first", false], ["second", true], ["tools.one", false], ["tools.two", true], ["tools.three", true], ["Board.own", false]]);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("a test that asks about no bot for a person fails with the statement and its place; for the workspace it may", async () => {
  const db = await database();
  const service = connect(db.pooledUrl, { max: 2, prepare: true });
  try {
    const t = await team(db, "watched");
    await viewing(byPerson("p_adaadaada"), () => service.transaction(t, (tx) => projectsOf(tx, "m1")));
    const said = unnamedAsked();
    expect(said).toContain("src/tasks/executor/store.ts");
    expect(said).toContain("forEveryBot");
    // Said once: the next test starts with none.
    expect(unnamedAsked()).toBeUndefined();
    await viewing(bySystem("every bot's"), () => service.transaction(t, (tx) => projectsOf(tx, "m1")));
    await viewing(byPerson("p_adaadaada"), () => service.transaction(t, (tx) => forEveryBot(tx, "every bot's", () => projectsOf(tx, "m1"))));
    expect(unnamedAsked()).toBeUndefined();
  } finally {
    await service.close();
    await db.drop();
  }
}, 60_000);
