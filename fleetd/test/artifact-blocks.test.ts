// A Markdown report's blocks (```chart, ```stats, ```heatmap, ```diagram, ```checks) on publish: a bad one is kept as
// written and comes back as a warning naming its line; publish_artifact's own examples all check.
import { expect, test } from "bun:test";
import { parseReportBlock, REPORT_BLOCK_KINDS, type ReportBlockKind } from "../../app/desktop/src/shared/reportBlocks/index.ts";
import tools from "../src/cli/agent_mcp/tools.json" with { type: "json" };
import { registerLeadCalls } from "../src/hub/artifacts/calls.ts";
import { leadBy, leadCalls } from "../src/hub/lead_calls/index.ts";
import { checkCall } from "../src/hub/lead_calls/policy.ts";
import type { CallerAgent, LeadCall } from "../src/hub/leads/seams.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";

const GOOD = '```chart\n{"chart":"bar","x":["Mon","Tue"],"series":[{"name":"PRs","values":[3,5]}]}\n```';
const BAD = '```heatmap\n{"rows":["Mon"],"columns":["00","12"],"values":[[3]]}\n```';

test("a report with a bad block is published as written, and the reply warns which block and why", async () => {
  const { hub, done } = testHub();
  registerLeadCalls(hub);
  const agent: CallerAgent = { kind: "task", taskId: "T1" };
  const publish = async (raw: Record<string, unknown>) => {
    const c = { op: "artifact_publish", ...raw } as LeadCall;
    checkCall(agent, c);
    return (await leadCalls(hub).handler(c.op)?.({ projectRef: PROJECT, by: leadBy(PROJECT), agent }, c)) as Record<string, any>;
  };
  try {
    const content = `# Week 49\n\n${GOOD}\n\nErrors by hour:\n\n${BAD}\n`;
    const got = await publish({ name: "week-49", title: "Week 49", content });
    expect(got.version).toBe(1);
    expect(got.warnings).toEqual(['The heatmap block at line 9 shows as a plain table: values row 1 ("Mon") has 1 values for 2 columns.']);
    expect(got.next).toContain("Fix that block and publish week-49 again");
    const kept = hub.db.conn.query("SELECT content FROM artifact_versions WHERE name = 'week-49'").get() as { content: string };
    expect(kept.content).toBe(content);

    // Every block checks: no warnings. HTML isn't read for blocks.
    expect((await publish({ name: "week-49", title: "Week 49", content: `# Week 49\n\n${GOOD}\n` })).warnings).toBeUndefined();
    expect((await publish({ name: "page", title: "Page", format: "html", content: `<pre>${BAD}</pre>` })).warnings).toBeUndefined();
  } finally {
    await done();
  }
});

test("every example publish_artifact's description teaches checks", () => {
  const said = tools.tools.find((t) => t.name === "publish_artifact")?.description ?? "";
  const seen: string[] = [];
  for (const kind of REPORT_BLOCK_KINDS) {
    const at = said.indexOf(`\`\`\`${kind} `);
    expect(at).toBeGreaterThan(-1);
    // The JSON runs from the bracket after the fence to the one that closes it.
    const start = at + kind.length + 4;
    let depth = 0;
    let end = start;
    for (; end < said.length; end++) {
      if (said[end] === "{" || said[end] === "[") depth++;
      if ((said[end] === "}" || said[end] === "]") && --depth === 0) break;
    }
    const got = parseReportBlock(kind as ReportBlockKind, said.slice(start, end + 1));
    expect(got.ok ? kind : `${kind}: ${got.note}`).toBe(kind);
    seen.push(kind);
  }
  expect(seen).toEqual([...REPORT_BLOCK_KINDS]);
});
