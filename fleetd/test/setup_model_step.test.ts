// The Model step (setup's "claude"): any one company connected completes it. Claude's own ways keep their order (the
// first set up is the one that runs), and a working OpenAI or Google makes the step done whatever Claude's say.
import { expect, test } from "bun:test";
import { guides, read } from "../src/hub/setup/index.ts";
import { modelChecks, type ClaudeSetupView } from "../src/hub/doctor/checks.ts";

const AT = "2026-12-11T10:00:00.000Z";
const on = [{ machineId: "devbox", fingerprint: "ab12cd34" }];

const model = (view: Partial<ClaudeSetupView>) => {
  const setup: ClaudeSetupView = {
    configured: false,
    owner: ["Dev"],
    machines: ["devbox"],
    models: [
      { id: "openai", title: "OpenAI", keysAt: "OpenAI's platform" },
      { id: "google", title: "Google", keysAt: "Google AI Studio" },
    ],
    ...view,
  };
  const step = read(guides("http://devbox:4790"), modelChecks(setup)).find((s) => s.id === "claude");
  if (step === undefined) throw new Error("no model step");
  return step;
};

test("the Model step is to do with no model connected", () => {
  expect(model({})).toMatchObject({ title: "Connect a model", status: "todo" });
});

test("the owner's ChatGPT sign-in alone completes the Model step", () => {
  const step = model({ models: [{ id: "openai", title: "OpenAI", keysAt: "OpenAI's platform", owner: ["Dev", { connectedAt: AT, plan: "ChatGPT Pro", sealedOn: on }] }] });
  expect(step).toMatchObject({ status: "done", way: "the owner's ChatGPT sign-in", said: "Dev's OpenAI sign-in works (ChatGPT Pro)." });
});

test("a working OpenAI key completes the Model step though Claude's key fails its Test", () => {
  const failing = { updatedAt: AT, sealedOn: on, lastTest: { at: AT, machineId: "devbox", ok: false, error: "invalid x-api-key" } };
  expect(model({ configured: true, hubApi: failing })).toMatchObject({ status: "look", failing: true });
  const step = model({
    configured: true,
    hubApi: failing,
    models: [{ id: "openai", title: "OpenAI", keysAt: "OpenAI's platform", key: { updatedAt: AT, sealedOn: on, lastTest: { at: AT, machineId: "devbox", ok: true } } }],
  });
  expect(step).toMatchObject({ status: "done", way: "the workspace's OpenAI key" });
});

test("an OpenAI key OpenAI refused wants a look on the Model step, in OpenAI's words", () => {
  const step = model({
    models: [
      {
        id: "openai",
        title: "OpenAI",
        keysAt: "OpenAI's platform",
        key: { updatedAt: AT, sealedOn: on, lastTest: { at: AT, machineId: "devbox", ok: false, error: "OpenAI says this account is out of credit." } },
      },
    ],
  });
  expect(step).toMatchObject({ status: "look", failing: true });
  expect(step.said).toContain("OpenAI says this account is out of credit");
});
