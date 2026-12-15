import { expect, test } from "vitest";
import { chatStarters } from "./chatView";
import { firstRunShown, firstRunSteps, nextStep, providersConnected } from "./firstRun";
import { chatsState } from "./lists";
import { initial } from "./store";

test("a bot's own initial commit isn't a connected repo", () => {
  expect(chatStarters([{}])).toEqual(chatStarters(undefined));
  expect(chatStarters([{}])[0]).toBe("Draft a launch checklist");
  expect(chatStarters([{}])).not.toContain("What failed in CI?");
  expect(chatStarters([{ repoKey: "org/notes" }])).toContain("What failed in CI?");
});

test("Chats gives a fresh cloud owner model setup, including after pairing by code", () => {
  const fresh = { ...initial({ phase: "live", hub: "https://example.org", protocol: 1, version: "0.1.0" }), projects: {} };
  const owner = chatsState({ ...fresh, admin: true, meRole: "owner", leftOut: ["hub_update_status"] }, false);
  expect(firstRunShown({ cloud: true }, owner)).toBe(true);
  expect(firstRunShown({}, owner)).toBe(true);
  expect(firstRunShown({ cloud: true, invited: true }, owner)).toBe(false);
  expect(firstRunShown({ cloud: true }, chatsState({ ...fresh, admin: false }, false))).toBe(false);
  const steps = firstRunSteps(null, providersConnected({}), false, [{ status: "online" }]);
  expect(nextStep(steps)).toBe("provider");
  expect(steps.filter((step) => !step.done).map((step) => step.title)).toEqual(["Connect a model", "Start a bot"]);
});
