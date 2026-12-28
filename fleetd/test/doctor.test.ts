// The doctor (crates/fleetd/src/hub/doctor/checks.rs tests, and the service's runs): each check's status, words and
// fix, then doctor_list and doctor_fix over a fresh hub whose probes, commands and sources are fakes.
import { afterEach, expect, test } from "bun:test";
import { registerAll } from "../src/hub/serve/areas.ts";
import { Registry } from "../src/hub/api/registry.ts";
import * as c from "../src/hub/doctor/checks.ts";
import { guides, read as readSteps } from "../src/hub/setup/index.ts";
import { doctor } from "../src/hub/doctor/index.ts";
import { saidOnce } from "../src/cli/setup/steps.ts";
import type { RunnerInfo } from "../src/shared/sessions.ts";
import { caller, testHub } from "./hub-helpers.ts";

test("plain HTTP is fine only on loopback and the tailnet", () => {
  for (const url of [
    "http://127.0.0.1:4790",
    "http://localhost:4790/",
    "http://[::1]:4790",
    "http://100.101.102.103:4790",
    "http://devbox.tail1234.ts.net:4790",
    "http://[fd7a:115c:a1e0::b430:f932]:4790",
  ]) {
    expect(c.sealedHttp(url), url).toBeDefined();
  }
  for (const url of ["http://192.168.8.227:4790", "http://100.128.0.1:4790", "http://devbox.example.com", "http://10.0.0.2:4790", "http://[fe80::1]:4790"]) {
    expect(c.sealedHttp(url), url).toBeUndefined();
  }
});

const runner = (version: string | undefined, login: RunnerInfo["login"], proxy?: string): RunnerInfo => ({
  runner: "claude",
  ...(version === undefined ? {} : { version }),
  supported: ">=2.1.300, <2.2.0",
  versionOk: true,
  login,
  conformanceOk: true,
  ...(proxy === undefined ? {} : { proxy }),
});

test("a machine whose node installs Claude Code itself isn't sent to its installer, before or after Claude is connected", () => {
  const { conformanceOk: _, ...none } = runner(undefined, "logged_out");
  const connect = { label: "Connect Claude in Settings › AI & models" };
  const [version, login] = c.runnerChecks("devbox", none);
  expect(version).toMatchObject({ status: "ok", message: "Claude Code isn't on devbox yet: fleetd installs it there once Claude is connected." });
  expect(login).toMatchObject({ status: "unknown", message: "devbox has no Claude login. Only Claude's models need one.", fix: connect });
  expect(c.runnerFix("devbox", none)).toMatchObject(connect);

  const [, connected] = c.runnerChecks("devbox", { ...none, installsOnUse: true });
  expect(connected).toMatchObject({ status: "unknown", message: "devbox has no Claude login of its own: agents there use a Claude account connected in fleetd." });
  expect(connected!.fix).toBeUndefined();
  // The account it holds may be one member's plan, which no one else's work runs on: the model step isn't done by it.
  const checks = [...c.modelChecks({ configured: true, owner: ["Owner"], machines: ["devbox"] }), ...c.runnerChecks("devbox", { ...none, installsOnUse: true })];
  expect(readSteps(guides("http://devbox:4790"), checks).find((step) => step.id === "claude")!.status).not.toBe("done");

  // One that can't says so, and is.
  const [stuck] = c.runnerChecks("devbox", { ...none, problem: "claude was not found on PATH" });
  expect(stuck).toMatchObject({ status: "fail", message: "claude is not installed on devbox, so agents can't start there." });
  expect(JSON.stringify(stuck!.fix)).toContain("install.sh");
});

test("a Claude Code that isn't there yet isn't one fleetd has yet to test", () => {
  const { conformanceOk: _, ...none } = runner(undefined, "logged_out");
  const ids = (info: RunnerInfo) => c.runnerChecks("devbox", info).map((check) => check.id);
  expect(ids(none)).toEqual(["devbox/claude_version", "devbox/claude_login"]);
  expect(ids({ ...none, version: "2.1.358" })).toContain("devbox/runner_conformance");
});

test("fleetd doctor says once that no model is connected, not as a fault of the computer too", () => {
  const machines = { id: "machines", status: "look", said: "devbox isn't fully working: claude is not logged in on this machine." };
  const offline = { ...machines, said: "devbox is offline (last seen today)." };
  const model = { id: "claude", status: "todo", said: "The workspace has no Claude API key." };
  expect(saidOnce([machines, model])).toEqual([model]);
  expect(saidOnce([offline, model])).toEqual([offline, model]);
  // With a model connected it is said nowhere else.
  expect(saidOnce([machines, { ...model, status: "done" }])).toHaveLength(2);
});

// The service over a fresh hub: its probes, commands and sources faked.

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
});

function doctorHub() {
  const t = testHub(Date.parse("2026-11-08T10:00:00Z"));
  cleanup = t.done;
  const d = doctor(t.hub);
  const machines: c.MachineView[] = [
    { machineId: "devbox", status: "online", lastSeenAt: "2026-11-08T09:59:00.000Z" },
    { machineId: "lab-b", status: "offline", lastSeenAt: "2026-11-08T08:00:00.000Z" },
  ];
  let probes = 0;
  d.health = async () => ({ ok: true });
  d.runCmd = async () => ({ ran: true, exitCode: 0, stdout: "", stderr: "Logged in to github.com account ada (keyring)" });
  Object.assign(d.sources, {
    machines: () => machines,
    runnerInfo: async () => runner("2.1.358 (Claude Code)", "logged_in"),
    probe: async () => {
      probes++;
      return { ok: true, probe: { gitEmail: "ada@devbox.example" } };
    },
    load: () => ({ cpus: 4, load1: 0.5, disk: { freeBytes: 100e9, totalBytes: 500e9, minFreeBytes: 20e9 } }),
    claudeSetup: () => undefined,
  });
  const registry = new Registry();
  registerAll(registry);
  const call = async (name: string, input: unknown, who = caller("admin")) => {
    const out = await registry.call(t.hub, who, name, input);
    if ("output" in out) return out.output;
    throw out.error.kind === "tool" ? out.error.error : new Error(out.error.kind);
  };
  return { ...t, d, machines, call, probes: () => probes };
}

test("a folder only a person can delete is a warning with the command that does", () => {
  const disk = { freeBytes: 100e9, totalBytes: 500e9, minFreeBytes: 20e9 };
  expect(c.diskSpace("devbox", false, disk, undefined).status).toBe("ok");
  const check = c.diskSpace("devbox", false, { ...disk, undeletable: ["/home/ada/.fleetd/node/.fleetd-trash-1"] }, undefined);
  expect(check.status).toBe("warn");
  expect(check.message).toContain("can't delete it: it holds another user's files");
  expect(JSON.stringify(check.fix)).toContain("rm -rf '/home/ada/.fleetd/node/.fleetd-trash-1'");
});

test("a machine's recovery pause names the agents that opened it, or no number when they aren't known", () => {
  const said = (openedBy: string[]) => c.recoveryBreaker("devbox", { openedBy, waiting: ["T4"], until: "10:42 UTC" }).message;
  const end = " 1 waits: T4. Restarts begin again at 10:42 UTC if no other agent stops there, or once one there finishes.";
  expect(said(["T1", "T2", "T3"])).toBe(`Restarting stopped agents is paused on devbox: 3 agents stopped unexpectedly there within 10 min (T1, T2, T3).${end}`);
  expect(said([])).toBe(`Restarting stopped agents is paused on devbox: agents kept stopping unexpectedly there.${end}`);
});

test("doctor_fix answers with the command a person runs, and only for admins or a person's device", async () => {
  const { call } = doctorHub();
  await expect(call("doctor_fix", { checkId: "lab-b/online" }, caller("operate"))).rejects.toMatchObject({ code: "forbidden" });
  await expect(call("doctor_fix", { checkId: "devbox/online" }, caller("operate", true))).rejects.toMatchObject({
    message: "devbox/online has nothing to fix (ok).",
  });
  await expect(call("doctor_fix", { checkId: "nope/online" })).rejects.toMatchObject({
    message: "No machine nope.",
    fix: "Call doctor_list for the current checks.",
  });
  await expect(call("doctor_fix", { checkId: "hub/nothing" })).rejects.toMatchObject({ message: "No doctor check hub/nothing." });
});

