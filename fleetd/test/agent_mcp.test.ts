import { describe, expect, test } from "bun:test";
import { browserResult } from "../src/cli/agent_mcp/results.ts";
import { callOf, handle, type LeadDeps } from "../src/cli/agent_mcp/index.ts";
import { decodeInput, decodeLeadCall } from "../src/hub/api/decode.ts";
import { readVerdict } from "../src/hub/reviews/verdict_input.ts";
import { connectionModelName } from "../src/shared/connections.ts";

const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (why) {
    return String(why);
  }
  throw new Error("expected a refusal");
};

describe("agent-mcp", () => {
  test("a reviewer can send every resolution the report tool offers through the hub", () => {
    const report = (status: string) => ({
      summary: "Checked the earlier finding and the updated implementation.",
      findings: [],
      resolved: [{ id: "M1", status, why: "The issue is outside this change." }],
    });
    for (const status of ["fixed", "open", "note"]) {
      const input = report(status);
      const call = decodeLeadCall(callOf("worker", "report", input));
      expect(readVerdict(call as Record<string, unknown>)).toMatchObject(input);
    }
    expect(() => decodeLeadCall({ op: "review_verdict", ...report("unknown") })).toThrow("unknown variant");
  });

  test("only a lead waiting for the person gets a card reminder", () => {
    const heard = (op: string, role: "lead" | "worker", requestId?: string) =>
      browserResult({ result: { op, requestId, message: "OK" } }, role).content[0]?.text;
    expect(heard("request_sign_in", "lead", "Q1")).toContain("[reply:card]");
    expect(heard("request_takeover", "lead")).toContain("[reply:card]");
    expect(heard("request_sign_in", "lead")).toBe("OK"); // Filled from the vault.
    expect(heard("request_sign_in", "worker", "Q1")).toBe("OK");
  });

  test("fill_variable takes a name and a selector, not a value", () => {
    const args = { name: "API_KEY", target: "#key" };
    for (const role of ["lead", "worker"] as const) {
      const call = callOf(role, "fill_variable", args);
      expect(call).toEqual({ op: "fill_variable", ...args });
      const frame = { id: "fill", cwd: "/work", call };
      expect(decodeLeadCall({ op: "session_route", frame })).toMatchObject({ frame });
      expect(refusal(() => callOf(role, "fill_variable", { ...args, value: "canary" }))).toContain("unknown field");
      expect(refusal(() => callOf(role, "fill_variable", { ...args, submit: true }))).toContain("unknown field");
    }
  });

  test("session_start asks for a clean browser, and a signed-in one from an older machine is ended, never handed over", async () => {
    const args = { purpose: "a second person", clean: true };
    for (const role of ["lead", "worker"] as const) {
      const frame = { id: "start", cwd: "/work", call: callOf(role, "session_start", args) };
      expect(frame.call).toEqual({ op: "session_start", ...args });
      expect(decodeLeadCall({ op: "session_route", frame })).toMatchObject({ frame });
      expect(refusal(() => callOf(role, "session_start", { ...args, clean: "yes" }))).toContain("boolean");
    }
    const start = async (input: Record<string, unknown>, result: Record<string, unknown>) => {
      const ops: unknown[] = [];
      const deps = {
        pwd: "/work", sock: "/nowhere.sock", thread: "t", cwd: "/work", tmp: "/tmp",
        send: async (_socket: string, frame: Record<string, unknown>) => {
          ops.push((frame.call as { op: string }).op);
          return { result: { op: "session_start", sessionId: "B1", startMs: 5, ...result } };
        },
      } as unknown as LeadDeps;
      const out = (await handle("worker", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "session_start", arguments: input } }, deps)) as { result: { isError: boolean } };
      return { ops, failed: out.result.isError };
    };
    expect(await start(args, { clean: true })).toEqual({ ops: ["session_start"], failed: false });
    expect(await start(args, {})).toEqual({ ops: ["session_start", "session_end"], failed: true });
    expect(await start({ purpose: "a visit" }, {})).toEqual({ ops: ["session_start"], failed: false });
  });

  test("an endpoint's longest model ID survives both reviewer selection paths", () => {
    const model = connectionModelName("0nyel08c", "Maker/[A]@v:2~+=#._-".padEnd(200, "x"));
    const pick = { model, reasoning: "high" };
    expect(decodeInput("ai_picks_set", { part: "agents", pick })).toMatchObject({ pick });
    const chips = [{ model }];
    expect(decodeInput("chat_send", { projectRef: { machineId: "devbox", projectId: "shop" }, clientRequestId: "a", text: "Check", chips })).toMatchObject({ chips });
    const reviewers = [{ model, effort: "high" }];
    const spawn = { workstreamId: "W1", title: "Check the browser", prompt: "Run the benchmark" };
    expect(decodeLeadCall(callOf("lead", "spawn_agent", { ...spawn, model, reviewers }))).toMatchObject({ model, reviewers });
    const plan = { repo: "acme/shop", number: 7, request: "a", action: "plan", headSha: "a".repeat(40) };
    expect(decodeLeadCall(callOf("lead", "review_plan", { ...plan, reviewers }))).toMatchObject({ reviewers });
    const verdict = decodeLeadCall({ op: "review_verdict", model, summary: "Checked", findings: [] });
    expect(readVerdict(verdict as Record<string, unknown>).model).toBe(model);
    for (const bad of [model + "x", "@short/model", "@0nyel08c/", "@0nyel08c/has spaces"]) {
      expect(() => decodeLeadCall(callOf("lead", "spawn_agent", { ...spawn, model: bad }))).toThrow();
    }
  });

  test("an old two-part spawn cannot start a writer with half the brief", () => {
    const input = { workstreamId: "W1", title: "Client", prompt: "Build client", paths: ["client/**"] };
    const call = callOf("lead", "spawn_agent", input);
    const split = JSON.stringify({ partner: { title: "Server", prompt: "Build server", paths: ["server/**"] } });
    expect(() => decodeLeadCall({ ...call, split })).toThrow("both parts");
    expect(decodeLeadCall(call)).toMatchObject(input);
  });

  test("spawn_agent passes the lead's placement through the tool and hub", () => {
    const input = { workstreamId: "W1", title: "Test a device", prompt: "Check the camera" };
    for (const placement of ["hosted", "own"]) {
      expect(decodeLeadCall(callOf("lead", "spawn_agent", { ...input, placement }))).toMatchObject({ ...input, placement });
    }
    expect(() => callOf("lead", "spawn_agent", { ...input, placement: "any" })).toThrow();
  });

  test("spawn_agent accepts only full as a computer request and leaves placement alone", () => {
    const input = { workstreamId: "W1", title: "Test Docker", prompt: "Run Docker" };
    const call = callOf("lead", "spawn_agent", input);
    expect(decodeLeadCall(call)).not.toHaveProperty("computer");
    const full = decodeLeadCall(callOf("lead", "spawn_agent", { ...input, computer: "full" }));
    expect(full).toMatchObject({ computer: "full" });
    expect(full).not.toHaveProperty("placement");
    expect(() => callOf("lead", "spawn_agent", { ...input, computer: "light" })).toThrow();
    expect(() => decodeLeadCall({ ...call, computer: "light" })).toThrow("unknown variant");
  });

  test("spawn_agent accepts just the three computer sizes without forcing placement", () => {
    const input = { workstreamId: "W1", title: "Check the browser", prompt: "Run the benchmark" };
    expect(callOf("lead", "spawn_agent", input)).not.toHaveProperty("size");
    for (const size of ["2/4", "4/8", "8/16"]) {
      const call = callOf("lead", "spawn_agent", { ...input, size });
      expect(call.size).toBe(size);
      expect(call).not.toHaveProperty("placement");
    }
    expect(refusal(() => callOf("lead", "spawn_agent", { ...input, size: "16/32" }))).toContain("8/16");
  });

  test("spawn_agent requests a fresh computer only on explicit true", () => {
    const input = { workstreamId: "W1", title: "Clean trial", prompt: "Run the trial" };
    expect(callOf("lead", "spawn_agent", input)).not.toHaveProperty("fresh");
    for (const fresh of [false, true]) expect(callOf("lead", "spawn_agent", { ...input, fresh }).fresh).toBe(fresh);
    expect(refusal(() => callOf("lead", "spawn_agent", { ...input, fresh: "true" }))).toContain("boolean");
  });

  test("a linked command is a separate, closed, lead-only operation", () => {
    const input = { argv: ["echo", "example"], class: "irreversible", reason: "Test", taskId: "T4", workstreamId: "W1" };
    expect(callOf("lead", "gated_task_run", input)).toEqual({ op: "gated_task_run", ...input });
    expect(refusal(() => callOf("worker", "gated_task_run", input))).toContain("No tool");
    expect(refusal(() => callOf("lead", "gated_task_run", { ...input, cwd: "/work" }))).toContain("unknown field");
  });

  test("the lead's train and review calls take a pull request of every git host", () => {
    const hosts = [["acme/shop", "github.com/acme/shop"], ["git.cafe/acme/shop", "git.cafe/acme/shop"], ["origin.cursor.com/acme/shop", "cursor.com/codebase/acme/shop"], ["origin.cursor.com/acme/shop", "cursor.com/origin/acme/shop"]] as const;
    for (const [repo, web] of hosts) {
      const prUrl = `https://${web}/pull/7`;
      const calls: [string, Record<string, unknown>][] = [
        ["review_plan", { repo, number: 7, request: "a", action: "plan", headSha: "a".repeat(40), reviewers: [{ model: "claude-haiku-5-5", effort: "low" }], reason: "The first plan stands." }],
        ["review_choose", { repo, number: 7, choice: "round" }],
        ["change_enqueue", { prUrl, after: [`https://${web}/pull/6`] }],
        ["checklist", { items: [{ text: "Merge the median", link: { pr: prUrl } }] }],
      ];
      for (const [tool, input] of calls) expect(decodeLeadCall(callOf("lead", tool, input)), `${tool} on ${repo}`).toMatchObject(input);
    }
    expect(refusal(() => callOf("lead", "review_plan", { repo: "example.com/acme/shop", number: 7, request: "a", action: "plan", headSha: "a".repeat(40), reviewers: [{ model: "claude-haiku-5-5", effort: "low" }], reason: "x" }))).toContain("expected owner/repo");
    expect(refusal(() => callOf("lead", "change_enqueue", { prUrl: "https://example.com/acme/shop/pull/7" }))).toContain("expected a PR URL");
  });
});

test("a call with its fields on the wrong level is told which level", () => {
  const brief = { goal: "A page", why: "They asked", pointers: ["index.html"], constraints: ["None"], doneWhen: ["It shows"] };
  const why = (args: unknown) => {
    try {
      callOf("lead", "brief", args);
    } catch (e) {
      return e;
    }
  };
  expect(why({ text: "A page", brief })).toBeUndefined();
  expect(why({ brief: { brief } })).toBe("Invalid arguments for brief: missing field `goal` in `brief`: it is one level too deep, inside `brief.brief`. Put the fields of `brief.brief` directly in `brief`.");
  expect(why({ input: { brief } })).toBe("Invalid arguments for brief: missing field `brief`: it is one level too deep, inside `input`. Put the fields of `input` directly in the arguments.");
  expect(why(brief)).toBe("Invalid arguments for brief: missing field `brief`: `constraints`, `doneWhen`, `goal`, `pointers`, `why` go inside it, one level deeper.");
  expect(why({ brief: { why: "They asked" } })).toBe("Invalid arguments for brief: missing field `goal` in `brief`.");
});
