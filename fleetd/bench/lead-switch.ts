// A lead's model switch, timed step by step: the hub's real tools, chat, queue and lead areas on a throwaway home, a
// real node session service with the real session host, and the link between them in memory. Only the provider is a
// stand-in (tests/lab/factory/fakeClaude.ts), which reports its model as Claude does: only once a turn starts.
// Prints one JSON line of milliseconds per switch. `bun bench/lead-switch.ts [rounds] [transcript MB]`: the second is
// the size of the old lead's conversation file.
import { closeSync, mkdirSync, openSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { Registry } from "../src/hub/api/registry.ts";
import { mirror, send } from "../src/hub/chat/flow.ts";
import { chat } from "../src/hub/chat/index.ts";
import { executors } from "../src/hub/executor/index.ts";
import { leads } from "../src/hub/leads/index.ts";
import { start } from "../src/hub/leads/loops.ts";
import { link } from "../src/hub/link/server.ts";
import { switches } from "../src/hub/projects/models.ts";
import { picks, view } from "../src/hub/projects/picks.ts";
import { writeQueue } from "../src/hub/queue/index.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { sessionFile } from "../src/node/runner/claude.ts";
import { SessionService } from "../src/node/sessions/index.ts";
import { CAP_CONFIRM_START, CAP_LAUNCH_AHEAD, CAP_PROFILE_NAMES } from "../src/shared/node_link.ts";
import { caller, testHub } from "../test/hub-helpers.ts";
import { gitRepo, hubCalls, sessionConfig, until } from "../test/node/session-kit.ts";

const rounds = Number(process.argv[2] ?? 3);
const megabytes = Number(process.argv[3] ?? 0);
const r = { machineId: "devbox", projectId: "shop" };
const owner = caller("admin", true, { personId: "p_ada", name: "Ada" });
const FROM = "claude-opus-5-5";
const TO = "claude-sonnet-5-5";

/** A conversation file of about `mb` MB, in lines the size of a tool's output. */
function transcript(file: string, mb: number) {
  mkdirSync(dirname(file), { recursive: true });
  const line = `${JSON.stringify({ type: "user", message: { role: "user", content: "an example line of a build log. ".repeat(2048) } })}\n`;
  const fd = openSync(file, "a");
  for (let left = mb * 1e6; left > 0; left -= line.length) writeSync(fd, line);
  closeSync(fd);
}

async function round(busy: boolean): Promise<Record<string, number>> {
  const t = testHub(Date.now());
  const { hub, home } = t;
  const ex = executors(hub);
  const repo = join(home, "repo");
  gitRepo(repo);
  const bin = join(home, "stand-in");
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dir, "../../tests/lab/factory/fakeClaude.ts")}' "$@"\n`, { mode: 0o755 });
  const node = await SessionService.start(sessionConfig(home, {
    baseEnv: { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin", ANTHROPIC_API_KEY: "stand-in" },
    claudeBin: bin,
    fleetd: [process.execPath, join(import.meta.dir, "../src/main.ts")],
  }));
  try {
    const { ok } = hubCalls(() => node);
    const { machineId, projectId } = r;
    await ok("project_upsert", { projectId, title: "Shop", workspaceRoot: repo });
    hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p_ada', 'Ada', 'owner', 0)");
    const at = new Date(t.clock.now()).toISOString();
    store(hub).machineUpsert({ machineId, name: machineId, nodeVersion: "1", status: "online", lastSeenAt: at });
    (link(hub) as unknown as { capabilities: Map<string, Set<string>> }).capabilities.set(machineId, new Set([CAP_PROFILE_NAMES, CAP_LAUNCH_AHEAD, CAP_CONFIRM_START]));
    const old = crypto.randomUUID();
    await ok("launch", { sessionId: old, projectId, role: "lead", profile: "claude", model: FROM, effort: "high", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "hello", runId: "first" });
    await until("the old lead's first turn", () => node.store.runs(old).find((run) => run.status === "completed"));
    const row = node.store.session(old)!;
    if (megabytes) transcript(sessionFile(row.local.configDir, row.local.cwd, old)!, megabytes);

    node.attach((f) => {
      if (f.t === "machine_event" || f.t === "thread_event") ex.handleFrame(machineId, f as Parameters<typeof ex.handleFrame>[1]);
    });
    // Each call's start and answer, by operation: the switch's own steps on the computer.
    const calls: { op: string; from: number; to: number }[] = [];
    ex.attach(machineId, {
      linkId: 1,
      send: (f) => {
        const call = { op: f.call.op, from: performance.now(), to: Number.NaN };
        calls.push(call);
        void node.handle(f).then((out) => {
          call.to = performance.now();
          ex.handleFrame(machineId, { t: "session_reply", ...out });
        });
      },
    });
    await ex.awaitLive(machineId);
    ex.setRunnerReady(machineId, true);
    await until("the old session in the hub", () => ex.tracked({ machineId, threadId: old })?.summary);
    const area = leads(hub);
    area.records.leadPut({ projectRef: r, threadId: old, startedAt: at, sessionGeneration: 1 });
    area.records.leadProfilePut(r, old, "claude", JSON.stringify({ model: FROM, effort: "high", fast: false }));
    picks(hub).set(r, "leads", { model: FROM, reasoning: "high" });
    start(hub);
    const tools = new Registry();
    registerAll(tools);
    switches(hub).set(TO, true);
    if (busy) {
      await send(hub, owner, { projectRef: r, clientRequestId: "long", text: "please check the build\nlab-run: sleep 10" });
      await until("the long turn's command", () => node.store.session(old)?.summary.status === "running" && ex.tracked({ machineId, threadId: old })?.activeRunId);
      await Bun.sleep(1_000);
    }

    const zero = performance.now();
    const since = () => performance.now() - zero;
    const saved = await tools.call(hub, owner, "ai_picks_set", { ...r, part: "leads", pick: { model: TO, reasoning: "high" } });
    if (saved.error) throw new Error(saved.error.message);
    const times: Record<string, number> = { saved: since() };
    const newLead = () => {
      const error = area.switchError(r);
      if (error) throw new Error(error);
      const lead = area.get(r);
      return lead && lead.threadId !== old ? lead.threadId : undefined;
    };
    const watch = async (what: string, fn: () => unknown) => {
      for (const end = Date.now() + 120_000; !fn(); await Bun.sleep(2)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      return since();
    };
    times.newLead = await watch("the new lead", newLead);
    times.rowShowsNewModel = await watch("the new model in the row", () => view(hub, r).leadRunning?.model === TO);
    const threadId = newLead()!;
    if (busy) {
      times.answer = await watch("the carried question's answer", () => node.store.runs(threadId).some((run) => run.status === "completed"));
    } else {
      // What a person's next message waits for after the row shows the new model.
      const asked = since();
      const before = node.store.runs(threadId).length;
      await send(hub, owner, { projectRef: r, clientRequestId: "next", text: "and now?" });
      times.nextReply = (await watch("the next reply", () => {
        const runs = node.store.runs(threadId);
        return runs.length > before && runs.at(-1)!.status === "completed";
      })) - asked;
    }
    await mirror(hub, r, { machineId, threadId });
    await watch("the old lead's stop", () => calls.some((c) => c.op === "stop" && !Number.isNaN(c.to)));
    for (const op of ["stop", "launch"]) {
      const call = calls.find((c) => c.op === op && c.from >= zero);
      if (!call) continue;
      times[`${op}From`] = call.from - zero;
      times[`${op}Ms`] = call.to - call.from;
    }
    times.turns = node.store.runs(threadId).length;
    times.replies = chat(hub).sinceHuman(r).length;
    return Object.fromEntries(Object.entries(times).map(([k, v]) => [k, Math.round(v)]));
  } finally {
    writeQueue(hub).stop();
    hub.shutdown.abort();
    ex.detach(r.machineId);
    await node.stopAll();
    t.done();
  }
}

for (const busy of [false, true]) {
  for (let i = 0; i < rounds; i++) console.log(JSON.stringify({ bot: busy ? "busy" : "idle", transcriptMb: megabytes, ...(await round(busy)) }));
}
process.exit(0);
