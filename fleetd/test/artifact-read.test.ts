// `artifact_read`:
// a task reads back a report another task published in its project, newest or one version; a task of another project
// can't, and a report past the cap comes cut, with a note saying so.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { handle, type LeadDeps } from "../src/cli/agent_mcp/index.ts";
import { registerLeadCalls } from "../src/hub/artifacts/calls.ts";
import { ARTIFACT_READ_CAP } from "../src/hub/artifacts/index.ts";
import { leadBy, leadCalls } from "../src/hub/lead_calls/index.ts";
import { checkCall } from "../src/hub/lead_calls/policy.ts";
import type { CallerAgent, LeadCall } from "../src/hub/leads/seams.ts";
import type { ProjectRef } from "../src/shared/contracts.ts";
import { artifactPage } from "../src/shared/artifact_page.ts";
import { ToolError } from "../src/shared/errors.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";

const REPORT = "# Sweep\n\nThree crates are behind:\n\n- tokio 1.40\n- axum 0.7\n- serde 1.0.200\n";

test("ranges stop on UTF-8 boundaries and never return a stuck cursor", () => {
  expect(artifactPage("a🐝", { length: 4 })).toEqual({ content: "a", offset: 0, total: 5, next: 1, truncated: true });
  expect(artifactPage("a🐝", { offset: 1 })).toEqual({ content: "🐝", offset: 1, total: 5, next: null });
  expect(() => artifactPage("a🐝", { offset: 2 })).toThrow("character boundary");
  expect(() => artifactPage("a🐝", { offset: 1, length: 2 })).toThrow("cannot fit");
  expect(() => artifactPage("a🐝", { offset: 0, save: true })).toThrow("without offset");
});

test("agent-mcp returns an intact 16,866-byte report and reads larger reports by byte cursor or local file", async () => {
  const { hub, home, done } = testHub();
  try {
    registerLeadCalls(hub);
    const caller = { projectRef: PROJECT, by: leadBy(PROJECT), agent: { kind: "lead" } as const };
    const deps: LeadDeps = {
      pwd: home,
      cwd: home,
      tmp: home,
      sock: "unused",
      thread: "lead",
      send: async (_, frame) => {
        const call = frame.call as LeadCall;
        return { result: await leadCalls(hub).handler(call.op)!(caller, call) };
      },
    };
    const read = async (options: Record<string, unknown>) => {
      const params = { name: "artifact_read", arguments: { name: "probe", ...options } };
      const out = await handle("worker", { jsonrpc: "2.0", id: 1, method: "tools/call", params }, deps) as { result: { content: { text: string }[]; isError: boolean } };
      expect(out.result.isError).toBe(false);
      return JSON.parse(out.result.content[0]!.text);
    };
    const probe = "a".repeat(8430) + "middle" + "b".repeat(8430);
    const source = "🐝café\r\n".repeat(10000);
    for (const content of [probe, source]) {
      await leadCalls(hub).handler("artifact_publish")!(caller, { op: "artifact_publish", name: "probe", title: "Probe", content } as LeadCall);
    }
    expect((await read({ version: 1 })).content).toBe(probe);
    let assembled = "";
    for (let offset = 0; ; ) {
      const page = await read({ version: 2, offset, length: 4096 });
      expect(page.total).toBe(Buffer.byteLength(source));
      expect(page.offset).toBe(offset);
      assembled += page.content;
      if (page.next === null) break;
      expect(page.next).toBeGreaterThan(offset);
      offset = page.next;
    }
    expect(assembled).toBe(source);
    const saved = await read({ save: true });
    expect(saved.content).toBeUndefined();
    expect(readFileSync(saved.path, "utf8")).toBe(source);
  } finally {
    done();
  }
});

test("an agent reads its bot's artifacts, whoever published them, and only those", async () => {
  const { hub, done } = testHub();
  const shop: ProjectRef = { machineId: PROJECT.machineId, projectId: "p2" };
  hub.db.conn
    .query("INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, data) VALUES (1, ?, ?, 'W1', 'done', ?)")
    .run(PROJECT.machineId, PROJECT.projectId, JSON.stringify({ title: "Sweep the dependencies" }));
  registerLeadCalls(hub);
  const call = async (r: ProjectRef, agent: CallerAgent, raw: Record<string, unknown>) => {
    const c = raw as LeadCall;
    checkCall(agent, c);
    return (await leadCalls(hub).handler(c.op)?.({ projectRef: r, by: leadBy(r), agent }, c)) as Record<string, any>;
  };
  const reads = (r: ProjectRef, agent: CallerAgent, input: Record<string, unknown>) =>
    call(r, agent, { op: "artifact_read", ...input });
  const refusal = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (error) {
      if (error instanceof ToolError) return error;
      throw error;
    }
    throw new Error("not refused");
  };

  const writer: CallerAgent = { kind: "task", taskId: "T1" };
  for (const content of [REPORT, "# Sweep\n\nAll current."]) {
    await call(PROJECT, writer, { op: "artifact_publish", name: "sweep-report", title: "Dependency sweep", content });
  }
  const reader: CallerAgent = { kind: "task", taskId: "T2" };
  const newest = await reads(PROJECT, reader, { name: "sweep-report" });
  expect(newest.content).toBe("# Sweep\n\nAll current.");
  expect([newest.artifact.version, newest.artifact.by]).toEqual([2, "Sweep the dependencies"]);
  expect(newest.versions).toEqual([2, 1]);
  expect(newest.truncated).toBeUndefined();
  const first = await reads(PROJECT, reader, { name: "sweep-report", version: 1 });
  expect(first.content).toBe(REPORT);
  // The lead reads it too.
  expect((await reads(PROJECT, { kind: "lead" }, { name: "sweep-report" })).artifact.version).toBe(2);

  // Another project's agent finds none, and is told what its own project has.
  await call(shop, { kind: "lead" }, { op: "artifact_publish", name: "shop-notes", title: "Notes", content: "shop's" });
  const other = await refusal(reads(shop, reader, { name: "sweep-report" }));
  expect(other.code).toBe("not_found");
  expect(other.message).toContain("No artifact sweep-report in this bot");
  expect(other.fix).toBe("This bot's newest artifacts: shop-notes.");
  expect((await refusal(reads(PROJECT, reader, { name: "sweep-report", version: 3 }))).code).toBe("not_found");

  // Past the cap: its head, and a last line saying where it was cut.
  await call(PROJECT, writer, { op: "artifact_publish", name: "big", title: "Big", content: "x".repeat(ARTIFACT_READ_CAP + 5000) });
  const big = await reads(PROJECT, reader, { name: "big" });
  expect(big.truncated).toBe(true);
  expect((big.content as string).startsWith("x".repeat(ARTIFACT_READ_CAP))).toBe(true);
  expect((big.content as string).endsWith("[cut at 64 KB of 69 KB]")).toBe(true);
  done();
});

test("a task's publish is refused while a newer version is there than the one it read, and goes through once it reads it", async () => {
  const { hub, done } = testHub();
  hub.db.conn
    .query("INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, data) VALUES (1, ?1, ?2, 'W1', 'running', ?3), (2, ?1, ?2, 'W1', 'running', ?4)")
    .run(PROJECT.machineId, PROJECT.projectId, JSON.stringify({ title: "Profile the hub" }), JSON.stringify({ title: "Profile the train" }));
  registerLeadCalls(hub);
  const call = async (agent: CallerAgent, raw: Record<string, unknown>) => {
    const c = raw as LeadCall;
    checkCall(agent, c);
    return (await leadCalls(hub).handler(c.op)?.({ projectRef: PROJECT, by: leadBy(PROJECT), agent }, c)) as Record<string, any>;
  };
  const publish = (agent: CallerAgent, content: string, name = "performance-sweep") =>
    call(agent, { op: "artifact_publish", name, title: "Performance sweep", content });
  const read = (agent: CallerAgent) => call(agent, { op: "artifact_read", name: "performance-sweep" });
  const a: CallerAgent = { kind: "task", taskId: "T1" };
  const b: CallerAgent = { kind: "task", taskId: "T2" };
  const lead: CallerAgent = { kind: "lead" };

  // The lead's first publish of a new name goes through.
  expect((await publish(lead, "# Sweep\n\n## Hub\n")).version).toBe(1);
  expect((await read(a)).artifact.version).toBe(1);
  expect((await read(b)).artifact.version).toBe(1);
  expect((await publish(a, "# Sweep\n\n## Hub\n\nA's findings\n")).version).toBe(2);

  // B built from version 1: refused, told version 2 is there, who published it, and what to do.
  let refused: ToolError | undefined;
  try {
    await publish(b, "# Sweep\n\n## Hub\n\nB's findings\n");
  } catch (error) {
    if (!(error instanceof ToolError)) throw error;
    refused = error;
  }
  expect(refused?.code).toBe("invalid");
  expect(refused?.message).toBe(
    "Not published: performance-sweep has version 2, by Profile the hub, which you haven't read (you last saw version 1). Publishing now would drop its sections.",
  );
  expect(refused?.fix).toBe("Read it with artifact_read (name performance-sweep), merge its sections into yours, and publish again.");
  expect((await read(lead)).versions).toEqual([2, 1]);

  // B reads version 2, merges, and publishes version 3; reading an older one after forgets nothing.
  expect((await read(b)).artifact.version).toBe(2);
  await call(b, { op: "artifact_read", name: "performance-sweep", version: 1 });
  expect((await publish(b, "# Sweep\n\n## Hub\n\nA's findings\n\nB's findings\n")).version).toBe(3);
  // A task publishes its own again, and one that never read an existing name is refused.
  expect((await publish(b, "# Sweep\n\nall of it\n")).version).toBe(4);
  const c: CallerAgent = { kind: "task", taskId: "T3" };
  await expect(publish(c, "# Sweep\n")).rejects.toThrow("has version 4, by Profile the train, which you haven't read.");
  // A task's first publish of a new name, and the lead's over a version it never read, go through.
  expect((await publish(c, "# Notes\n", "notes")).version).toBe(1);
  expect((await publish(lead, "# Sweep\n\nthe lead's\n")).version).toBe(5);
  done();
});
