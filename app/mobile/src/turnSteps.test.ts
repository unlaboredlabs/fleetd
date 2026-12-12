import { describe, expect, test } from "vitest";
import type { WorkStep } from "./desktop";
import type { Hub } from "./screens/manage/api";
import { readTurnSteps, TurnStepsReader, turnStepsOf, type TurnStepsView } from "./turnSteps";

const REF = { machineId: "devbox", projectId: "shop" } as const;
const T0 = Date.parse("2026-12-12T10:00:00.000Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();

const bash = (s: number, command: string, running = false): WorkStep =>
  ({ kind: "action", at: at(s), action: { kind: "command", summary: `npm run ${command}`, ...(running ? { status: "running" } : {}) } }) as unknown as WorkStep;

/** A read held until the test answers it, in the order asked. */
const held = () => {
  const out: { resolve: (r: Awaited<ReturnType<typeof readTurnSteps>>) => void; reject: (e: unknown) => void }[] = [];
  const read = () =>
    new Promise<Awaited<ReturnType<typeof readTurnSteps>>>((resolve, reject) => {
      out.push({ resolve, reject });
    });
  return { out, read };
};
const flush = () => new Promise((r) => setTimeout(r, 0));
const step = (text: string, s: number) => ({ text, at: T0 + s * 1000 });

describe("the lead's steps under its working line", () => {
  test("a read that fails says why instead of reading on for good, and Try again reads again", async () => {
    const { out, read } = held();
    const views: TurnStepsView[] = [];
    const r = new TurnStepsReader(read, (v) => views.push(v));
    r.want();
    out[0]!.resolve({ ok: false, error: { code: "timeout", message: "The workspace didn't answer agent_work within 30 s." } });
    await flush();
    expect(r.view).toEqual({ t: "failed", why: "Couldn’t read its steps: The workspace didn't answer agent_work within 30 s." });
    r.retry();
    expect(r.view).toEqual({ t: "reading" });
    expect(out).toHaveLength(2);
    out[1]!.resolve({ ok: true, steps: [step("Ran `ls`", 1)] });
    await flush();
    expect(r.view).toEqual({ t: "read", steps: [step("Ran `ls`", 1)] });
    expect(views.map((v) => v.t)).toEqual(["failed", "reading", "read"]);
  });

  test("a read that throws fails the same way", async () => {
    const { out, read } = held();
    const r = new TurnStepsReader(read, () => undefined);
    r.want();
    out[0]!.reject(new Error("socket closed"));
    await flush();
    expect(r.view).toEqual({ t: "failed", why: "Couldn’t read its steps: socket closed" });
  });

  test("steps that move on faster than a read still get an answer: asks meanwhile fold into one read after it", async () => {
    const { out, read } = held();
    const r = new TurnStepsReader(read, () => undefined);
    r.want();
    // Three steps while the first read is out: no read thrown away, one more after it.
    r.want();
    r.want();
    r.want();
    expect(out).toHaveLength(1);
    out[0]!.resolve({ ok: true, steps: [step("Ran `a`", 1)] });
    await flush();
    expect(r.view).toEqual({ t: "read", steps: [step("Ran `a`", 1)] });
    expect(out).toHaveLength(2);
    out[1]!.resolve({ ok: true, steps: [step("Ran `a`", 1), step("Ran `b`", 2)] });
    await flush();
    expect(out).toHaveLength(2);
    expect(r.view).toEqual({ t: "read", steps: [step("Ran `a`", 1), step("Ran `b`", 2)] });
  });

  test("a later read that fails keeps the steps already read, marked not current; nothing shows after the list closes", async () => {
    const { out, read } = held();
    const views: TurnStepsView[] = [];
    const r = new TurnStepsReader(read, (v) => views.push(v));
    r.want();
    out[0]!.resolve({ ok: true, steps: [step("Ran `a`", 1)] });
    await flush();
    r.want();
    out[1]!.resolve({ ok: false, error: { code: "disconnected", message: "The link dropped." } });
    await flush();
    expect(r.view).toEqual({ t: "read", steps: [step("Ran `a`", 1)], stale: "Couldn’t read its steps: The link dropped." });
    r.retry();
    expect(out).toHaveLength(3);
    out[2]!.resolve({ ok: true, steps: [step("Ran `a`", 1), step("Ran `b`", 2)] });
    await flush();
    expect(r.view).toEqual({ t: "read", steps: [step("Ran `a`", 1), step("Ran `b`", 2)] });
    r.want();
    r.stop();
    out[3]!.resolve({ ok: true, steps: [] });
    await flush();
    r.want();
    expect(out).toHaveLength(4);
    expect(views).toHaveLength(3);
  });

  test("readTurnSteps: a refusal comes back as one; a lead with no thread yet has no steps yet", async () => {
    const calls: string[] = [];
    const hub = (agents: unknown, work: unknown): Hub => ({
      call: ((tool: string) => {
        calls.push(tool);
        return Promise.resolve(tool === "agents_list" ? agents : work);
      }) as Hub["call"],
    });
    const refused = { ok: false, error: { code: "machine_offline", message: "hosted is offline." } };
    expect(await readTurnSteps(hub(refused, undefined), REF, undefined)).toEqual(refused);
    expect(await readTurnSteps(hub({ ok: true, output: { agents: [{ role: "agent" }] } }, undefined), REF, undefined)).toEqual({ ok: true, steps: [] });
    const lead = { ok: true, output: { agents: [{ role: "lead", threadRef: { machineId: "hosted", threadId: "lead-1" } }] } };
    const notFound = { ok: false, error: { code: "not_found", message: "No thread lead-1 on hosted." } };
    expect(await readTurnSteps(hub(lead, notFound), REF, undefined)).toEqual(notFound);
    calls.length = 0;
    const read = await readTurnSteps(hub(lead, { ok: true, output: { steps: [bash(-5, "old"), bash(1, "ls"), bash(2, "make", true)] } }), REF, T0);
    expect(calls).toEqual(["agents_list", "agent_work"]);
    expect(read.ok && read.steps.map((s) => s.at)).toEqual([T0 + 1000, T0 + 2000]);
  });

  test("turnStepsOf keeps the turn's actions, the running one last, the last few", () => {
    const steps = [bash(3, "make", true), ...Array.from({ length: 8 }, (_, i) => bash(i + 1, `step${String(i)}`))];
    const shown = turnStepsOf(steps, T0);
    expect(shown).toHaveLength(6);
    expect(shown[shown.length - 1]?.running).toBe(true);
  });
});
