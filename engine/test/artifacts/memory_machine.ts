// What the memory refresh's and import's tests share: a person with a device key, and a machine of the team that
// links as fleetd's fake node does (../tasks/machine.ts), can hold a session to its allowed tools, starts each
// session it is asked for, and ends it or answers it as the test says. A command it is asked to run (`cmd_check`, the
// work scanner's git) ends as the stand-in's own answer says: git in a checkout with no `origin`. No `claude` runs.
import { createHash, randomBytes } from "node:crypto";
import type { SessionCall, SessionLaunch, SessionSummary } from "fleetd/shared/sessions";
import { CAP_ALLOWED_ONLY, CAP_SKILLS } from "fleetd/shared/node_link";
import { LAUNCH, TICK } from "../../src/artifacts/refresh.ts";
import { TIDY_LAUNCH } from "../../src/artifacts/tidy.ts";
import type { Instance } from "../../src/instance.ts";
import { START_WAITING_JOB } from "../../src/leads/follow.ts";
import { STOP, stopsSettled } from "../../src/tasks/follow.ts";
import type { TestDb } from "../harness.ts";
import type { TestTeam } from "../link/fixtures.ts";
import { type Answer, AT, completed, type Machine, online, project, running, session, snapshot } from "../tasks/machine.ts";

/** The projects on the machine: p1 (Shop) and p2 (Blog). */
const PROJECTS = [project, { ...project, projectId: "p2", title: "Blog", workspaceRoot: "/home/dev/blog" }];

/** The memory jobs these tests wait on: the refresh's pass and launch, a tidy's launch, and the stop of a session. */
const MEMORY_JOBS = [TICK, LAUNCH, TIDY_LAUNCH, STOP].join(",");

/**
 * The jobs loop's rounds on `via` until none of the memory jobs is due and unclaimed, and the stops they asked the
 * machine for. One round needn't take them all: an instance runs at most two outside jobs of a team at once, and a
 * linked machine's team has others due (its sweep, its watchdog), so a launch may wait for the next round, as it does
 * a second later on a running service. Not the leads' start of a machine's waiting orders: these tests launch only memory's.
 */
export async function work(db: TestDb, via: Instance): Promise<void> {
  for (let round = 0; round < 20; round++) {
    await db.admin`delete from jobs where kind = ${START_WAITING_JOB}`;
    await via.jobs();
    await stopsSettled(via.service);
    const left = await db.admin`
      select 1 from jobs where kind = any (string_to_array(${MEMORY_JOBS}, ',')) and due_at <= now() and (leased_until is null or leased_until < now()) limit 1`;
    if (left.length === 0) return;
  }
  throw new Error(`a memory job was still due after 20 rounds on ${via.service.instance.name}`);
}

/** A person of the team and a device key of theirs, as the hub keeps them. */
export async function personKey(db: TestDb, teamId: string, personId: string, name: string, role: string): Promise<string> {
  const secret = `fld_${randomBytes(16).toString("hex")}`;
  const hash = createHash("sha256").update(secret).digest("hex");
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${teamId}, ${personId}, ${name}, ${role}, 0)`;
  await db.admin`insert into agent_keys (team_id, key_id, hash, prefix, name, grants, created_ms, kind, person_id)
    values (${teamId}, ${`K-${personId}`}, ${hash}, ${secret.slice(0, 8)}, ${`${name}'s desk`}, ${JSON.stringify([{ role: "admin", machines: "*" }])}, 0, 'human', ${personId})`;
  return secret;
}

export type Node = {
  m: Machine;
  /** The refresh and import launches it was asked for, in order. */
  launches(): (SessionLaunch & { op: "launch" })[];
  /** The sessions it was asked to stop. */
  stops(): string[];
  /** Says on its stream that the session's run completed (or failed). */
  end(sessionId: string, runId: string, how?: "completed" | "failed"): void;
};

type Options = {
  /** A launch's answer: started, unless this says otherwise. */
  launch?: (call: SessionLaunch) => Answer | "started";
  /** The session's last assistant message, as `follow` reads it; with it, a launched session completes at once. */
  reply?: string;
  /** Its checkout's files, by path: its repo's skills for `skills_list`, and what `read_file` reads. */
  files?: Record<string, string>;
  capabilities?: string[];
};

/** Links the team's `devbox` to the n-th instance. */
export async function node(t: TestTeam, n: number, options: Options = {}): Promise<Node> {
  let seq = 1;
  const said = (m: Machine, summary: SessionSummary) => m.say(++seq, { type: "session_updated", ...summary });
  const answer = (call: SessionCall, m: Machine): Answer => {
    if (call.op === "subscribe") return snapshot(1, [], PROJECTS)(call, m);
    // As fleetd's node answers them: an interrupt (the watchdog's, of a run quiet past its hour) is done at once.
    if (call.op === "stop" || call.op === "release" || call.op === "interrupt") return { kind: "done" };
    // Asked of a node that says `repos`, as the suite's does: its projects' folders hold no repo.
    if (call.op === "repo_inspect") return { kind: "repo_facts", exists: true, isGit: false };
    if (call.op === "skills_list") {
      const skills = Object.keys(options.files ?? {}).map((path) => ({ name: path.split("/")[2] ?? path, origin: "repo_claude", description: "", path }));
      return { kind: "skills", skills } as Answer;
    }
    if (call.op === "read_file") {
      const contents = options.files?.[call.path];
      return (contents === undefined ? { kind: "file" } : { kind: "file", contents }) as Answer;
    }
    if (call.op === "follow") {
      return {
        kind: "snapshot",
        summary: completed(call.sessionId, "r1"),
        messages: options.reply === undefined ? [] : [{ id: "a1", runId: "r1", role: "assistant", text: options.reply, createdAt: AT }],
        items: [],
        runs: [],
        truncated: false,
      } as Answer;
    }
    if (call.op !== "launch") return undefined;
    const how = options.launch?.(call) ?? "started";
    if (how !== "started") return how;
    said(m, running(call.sessionId, call.runId));
    if (options.reply !== undefined) said(m, { ...completed(call.sessionId, call.runId), latestAssistantTail: options.reply });
    return { kind: "launched", summary: running(call.sessionId, call.runId) };
  };
  const m = await online(t, n, answer, { capabilities: options.capabilities ?? [CAP_ALLOWED_ONLY, CAP_SKILLS] });
  return {
    m,
    launches: () => m.calls.filter((call) => call.op === "launch" && call.title?.startsWith("fleetd memory")) as (SessionLaunch & { op: "launch" })[],
    stops: () => m.calls.flatMap((call) => (call.op === "stop" ? [call.sessionId] : [])),
    end: (sessionId, runId, how = "completed") =>
      said(
        m,
        how === "completed"
          ? completed(sessionId, runId)
          : session(sessionId, { status: "failed", latestRun: { id: runId, status: "failed", ordinal: 1, endedAt: AT, end: "exited" }, updatedAt: AT }),
      ),
  };
}
