import { describe, expect, it } from "vitest";
import type { ClaudeRunsOn } from "./contracts";
import { brokenWay, invitePays, keyRemoved, yourWork, type Paid, type PaidBy, type YourWork } from "./team";
import { everyoneIn } from "./pairing";

const ME: ClaudeRunsOn = { kind: "account", account: { kind: "person", personId: "p_max" } };
const KEY: ClaudeRunsOn = { kind: "account", account: { kind: "hub" } };
const MACHINE: ClaudeRunsOn = { kind: "machine_login" };
const REFUSED: ClaudeRunsOn = { kind: "refused", message: "Not connected.", fix: "Sign in." };

/** A member with no way in on `company`, unless told otherwise. */
const on = (company: Paid, runsOn: ClaudeRunsOn = REFUSED, more: Partial<PaidBy> = {}): PaidBy => ({ company, connected: runsOn.kind !== "refused", runsOn, mayUseKey: false, signedIn: false, ...more });
const work = (companies: PaidBy[], more: Partial<YourWork> = {}): YourWork => ({ companies, endpoints: [], bots: companies[0]?.company, noMachine: false, computers: false, solo: false, ...more });

describe("what a person's work runs on", () => {
  it("is the workspace's key for a member who may use it, and nothing waits on the companies nobody connected", () => {
    expect(yourWork(work([on("claude", KEY, { mayUseKey: true }), on("google"), on("openai")]))).toEqual({
      text: "Your work runs on the workspace's Claude API key, so the workspace pays for it.",
      waits: false,
    });
  });

  it("is their own sign-in first, then the key", () => {
    expect(yourWork(work([on("claude", ME, { signedIn: true, mayUseKey: true })])).text).toBe("Your work runs on your own Claude sign-in first, then the workspace's Claude API key.");
    expect(yourWork(work([on("claude", ME, { signedIn: true })])).text).toBe("Your work runs on your own Claude sign-in.");
    expect(yourWork(work([on("claude", ME, { signedIn: true }), on("openai", KEY, { mayUseKey: true })])).text).toBe("Your work runs on your own Claude sign-in and the workspace's OpenAI API key.");
  });

  it("is their own key, alone in the workspace", () => {
    expect(yourWork(work([on("claude", KEY, { mayUseKey: true })], { solo: true })).text).toBe("Your work runs on your Claude API key.");
  });

  it("names the plan and credits for fleetd's computers alone, never for a model", () => {
    expect(yourWork(work([on("claude", KEY, { mayUseKey: true })], { computers: true, noMachine: true })).text).toBe(
      "Your work runs on the workspace's Claude API key, and fleetd's computers on the workspace's plan and credits.",
    );
  });

  it("is an added endpoint, or a machine's own sign-in when it has one", () => {
    expect(yourWork(work([on("claude")], { endpoints: ["Workshop GPU"], bots: "endpoint" })).text).toBe("Your work runs on the workspace's Workshop GPU endpoint, so the workspace pays for it.");
    expect(yourWork(work([on("claude", MACHINE)])).text).toBe("Your work runs on each machine's own Claude sign-in.");
    // OpenAI has no machine sign-in: with no account there, it is nothing to run on.
    expect(yourWork(work([on("claude", ME, { signedIn: true }), on("openai", MACHINE)])).text).toBe("Your work runs on your own Claude sign-in.");
  });

  it("waits only when what the bots run on refuses them, or nothing is connected", () => {
    expect(yourWork(work([on("claude"), on("openai", KEY, { mayUseKey: true })]))).toEqual({ text: "Your work is waiting: sign in to Claude below.", waits: true });
    expect(yourWork(work([on("claude", REFUSED, { signedIn: true })]))).toEqual({ text: "Your work is waiting: see Claude below.", waits: true });
    expect(yourWork(work([on("claude", MACHINE)], { noMachine: true }))).toEqual({ text: "Your work is waiting: sign in or add an API key below.", waits: true });
  });

  it("warns on a row only for a way in that broke", () => {
    expect(brokenWay(on("google"))).toBe(false);
    expect(brokenWay(on("google", REFUSED, { signedIn: true }))).toBe(true);
    expect(brokenWay(on("google", REFUSED, { mayUseKey: true }))).toBe(true);
    expect(brokenWay(on("google", KEY, { mayUseKey: true }))).toBe(false);
  });
});

it("says what each person's work runs on once a key is removed", () => {
  expect(keyRemoved("claude", { noMachine: false, solo: false })).toBe(
    "Every machine deletes it. Each person's work on Claude then runs on their own Claude sign-in, and waits until they have one. Work nobody asked for runs on the owner's, or each machine's own.",
  );
  expect(keyRemoved("openai", { noMachine: true, solo: false })).toBe("Each person's work on OpenAI then runs on their own ChatGPT sign-in, and waits until they have one. Work nobody asked for runs on the owner's.");
  expect(keyRemoved("xai", { noMachine: true, solo: true })).toBe("Your work on Grok Build then runs on your own Grok sign-in, and waits until you have one.");
});

it("says who pays for someone invited", () => {
  const at = { key: true, endpoint: false, membersMay: true, cloud: false };
  expect(invitePays("member", at)).toBe("This workspace pays for their work, unless they sign in with their own plan.");
  expect(invitePays("member", { ...at, membersMay: false })).toBe("They sign in to a model with their own plan.");
  expect(invitePays("admin", { ...at, membersMay: false })).toBe("This workspace pays for their work, unless they sign in with their own plan.");
  expect(invitePays("member", { ...at, key: false, cloud: true })).toBe("This workspace pays for fleetd's computers; they sign in to a model with their own plan.");
});

it("names everyone only where there is more than one person, and never by an address", () => {
  expect(everyoneIn("Lantern Workshop", 3)).toBe("Everyone in Lantern Workshop");
  expect(everyoneIn("10.0.0.4", 3)).toBe("Everyone in this workspace");
  expect(everyoneIn("Lantern Workshop", 1)).toBeUndefined();
  expect(everyoneIn("Lantern Workshop", undefined)).toBeUndefined();
});
