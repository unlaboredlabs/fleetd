// Get started's model: which step is open and how many are left, for both paths; GitHub's way back; a last push and a
// teammate's bot in words; a machine whose claude is logged out.
import { describe, expect, it } from "vitest";
import type { Profile } from "../../../shared/contracts";
import {
  botOf,
  claudeLoggedOut,
  claudeStepOf,
  currentStep,
  defaultProvider,
  goesHome,
  profilePlan,
  runsOnOf,
  startingDefault,
  STARTING_NOTE,
  dollars,
  googleStepOf,
  lineWithIdentity,
  githubReturnOf,
  modelDone,
  modelWhat,
  planLine,
  projectLine,
  pushedWords,
  runReady,
  stepDone,
  stepsLeft,
  stepsOf,
  withoutGithubReturn,
} from "./model";
import { SAMPLES } from "./samples";

const NOW = Date.parse("2026-11-18T12:00:00Z");
const UTC = "UTC";


/** A profile as profiles_list answers it: Claude at high, set when the workspace began, unless said. */
const profile = (p: Partial<Profile> & Pick<Profile, "id" | "name">): Profile => ({
  default: false,
  effort: "high",
  fast: false,
  model: "claude-opus-5-5",
  note: "",
  updatedAt: "2026-11-18T00:00:00.000Z",
  ...p,
});

describe("steps", () => {
  it("are the same three on every path: a repo, a model, Start", () => {
    expect(stepsOf(SAMPLES.repo)).toEqual(["repo", "model", "start"]);
    expect(stepsOf(SAMPLES["start-own"])).toEqual(["repo", "model", "start"]);
    expect(stepsOf(SAMPLES["self-repo"])).toEqual(["repo", "model", "start"]);
    expect(stepsOf(SAMPLES.teammate)).toEqual(["project", "github"]);
  });

  it("opens the first step not done", () => {
    expect(currentStep(SAMPLES.repo)).toBe("repo");
    expect(currentStep(SAMPLES["repo-declined"])).toBe("repo");
    expect(currentStep(SAMPLES["repo-pick"])).toBe("repo");
    expect(currentStep(SAMPLES.model)).toBe("model");
    expect(currentStep(SAMPLES["model-claude-refused"])).toBe("model");
    expect(currentStep(SAMPLES["model-claude-login"])).toBe("model");
    expect(currentStep(SAMPLES["self-model-google"])).toBe("model");
    // Connected, but opened again with Change: open until a provider is used.
    expect(currentStep(SAMPLES["self-model-connected"])).toBe("model");
    // On the cloud, the sign-in left until after the checkout: Start is open meanwhile.
    expect(currentStep(SAMPLES["start-model-later"])).toBe("start");
    expect(stepDone(SAMPLES["start-model-later"], "model")).toBe(false);
    expect(currentStep(SAMPLES.start)).toBe("start");
    expect(currentStep(SAMPLES["start-without-repo"])).toBe("start");
    expect(currentStep(SAMPLES["start-paid"])).toBe("start");
    expect(currentStep(SAMPLES.teammate)).toBe("project");
  });

  it("counts what is left: three for a new workspace, none once its bot is made", () => {
    expect(stepsLeft(SAMPLES.repo)).toBe(3);
    expect(stepsLeft(SAMPLES.model)).toBe(2);
    expect(stepsLeft(SAMPLES["start-model-later"])).toBe(2);
    expect(stepsLeft(SAMPLES.start)).toBe(1);
    expect(stepsLeft({ ...SAMPLES.start, start: { at: "made", name: "notes-api" } })).toBe(0);
    expect(stepsLeft(SAMPLES.teammate)).toBe(1);
    expect(stepsLeft(SAMPLES["teammate-open"])).toBe(0);
    expect(stepsLeft({ ...SAMPLES.teammate, github: { at: "requested" } })).toBe(0);
  });

  it("goes home once an owner's steps are done, unless Settings' Setup guide opened it again", () => {
    const done = { ...SAMPLES.start, start: { at: "made", name: "notes-api" } } as const;
    expect(goesHome(done, false)).toBe(true);
    expect(goesHome(done, true)).toBe(false);
    expect(goesHome(SAMPLES.start, false)).toBe(false);
    expect(goesHome(SAMPLES["teammate-open"], false)).toBe(false);
    expect(goesHome(null, false)).toBe(false);
  });

  it("starts only where agents can run: fleetd's computers bought, or a computer of their own joined", () => {
    expect(runReady(SAMPLES.start.run)).toBe(false);
    expect(runReady(SAMPLES["start-paid-already"].run)).toBe(true);
    expect(runReady(SAMPLES["start-own"].run)).toBe(false);
    expect(runReady(SAMPLES["start-own-ready"].run)).toBe(true);
    expect(runReady(SAMPLES["start-own-offline"].run)).toBe(false);
  });

  it("thinks while something is checked, works while the bot is made", () => {
    expect(botOf(SAMPLES["model-claude-testing"])).toBe("thinking");
    expect(botOf(SAMPLES["model-google-testing"])).toBe("thinking");
    expect(botOf(SAMPLES["repo-waiting"])).toBe("thinking");
    expect(botOf(SAMPLES["start-paid"])).toBe("thinking");
    expect(botOf(SAMPLES["start-checkout"])).toBe("thinking");
    expect(botOf(SAMPLES["start-adding"])).toBe("working");
    expect(botOf(SAMPLES.start)).toBe("done");
    expect(botOf(SAMPLES.repo)).toBe("idle");
  });

  it("says a plan as its price and the computer time it includes", () => {
    expect(planLine(SAMPLES.start.run.plans[0])).toBe("$20 a month · $30 of computer time");
    expect(dollars(1250)).toBe("$12.50");
  });
});

describe("GitHub's way back", () => {
  it("reads what the trip ended on, and why when it failed", () => {
    expect(githubReturnOf("")).toBeNull();
    expect(githubReturnOf("?github=installed")).toEqual({ at: "installed" });
    expect(githubReturnOf("?github=requested")).toEqual({ at: "requested" });
    expect(githubReturnOf("?github=failed&why=The%20install%20was%20cancelled.")).toEqual({ at: "failed", why: "The install was cancelled." });
    expect(githubReturnOf("?github=failed")).toEqual({
      at: "failed",
      why: "GitHub didn't finish connecting.",
    });
    expect(githubReturnOf("?github=elsewhere")).toBeNull();
  });

  it("never says an address: only the words around it", () => {
    const why = (text: string) => githubReturnOf(`?github=failed&why=${encodeURIComponent(text)}`);
    expect(why("GitHub refused (https://docs.github.com/rest). Install again in a while.")).toEqual({ at: "failed", why: "GitHub refused. Install again in a while." });
    expect(why("https://github.com/x")).toEqual({ at: "failed", why: "GitHub didn't finish connecting." });
  });

  it("leaves the rest of the address as it was", () => {
    expect(withoutGithubReturn("?github=failed&why=x")).toBe("");
    expect(withoutGithubReturn("?a=1&github=installed")).toBe("?a=1");
  });
});

describe("words", () => {
  it("says a last push as a day: today, yesterday, this week, this year, then a month and year", () => {
    expect(pushedWords("2026-11-18T08:00:00Z", NOW, UTC)).toBe("Today");
    expect(pushedWords("2026-11-17T08:00:00Z", NOW, UTC)).toBe("Yesterday");
    expect(pushedWords("2026-11-14T08:00:00Z", NOW, UTC)).toBe("Saturday");
    expect(pushedWords("2026-11-09T08:00:00Z", NOW, UTC)).toBe("Nov 9");
    expect(pushedWords("2025-12-02T08:00:00Z", NOW, UTC)).toBe("Dec 2025");
    expect(pushedWords("not a time", NOW, UTC)).toBe("");
  });

  it("says a teammate's bot as its agents at work, else when it was last busy", () => {
    expect(projectLine(3, true, "2026-11-18T08:00:00Z", NOW, UTC)).toBe("3 agents at work");
    expect(projectLine(1, true, "2026-11-18T08:00:00Z", NOW, UTC)).toBe("1 agent at work");
    expect(projectLine(0, true, "2026-11-18T08:00:00Z", NOW, UTC)).toBe("At work");
    expect(projectLine(0, false, "2026-11-18T08:00:00Z", NOW, UTC)).toBe("Quiet today");
    expect(projectLine(0, false, "2026-11-16T08:00:00Z", NOW, UTC)).toBe("Quiet since Monday");
  });

  it("knows a machine whose claude isn't logged in by the hub's words, not any degraded one", () => {
    expect(
      claudeLoggedOut({
        status: "degraded",
        degradedReason: "claude is not logged in. Fix: run `claude` on this machine and log in",
      }),
    ).toBe(true);
    expect(
      claudeLoggedOut({
        status: "degraded",
        degradedReason: "Claude Code is not logged in on this machine",
      }),
    ).toBe(true);
    expect(
      claudeLoggedOut({
        status: "degraded",
        degradedReason: "the node refused the read request",
      }),
    ).toBe(false);
    expect(claudeLoggedOut({ status: "online" })).toBe(false);
  });
});

describe("the Claude step", () => {
  const facts = { hubKey: false, leadsRunOn: "machine_login", ready: null, hosted: true, joined: false, provider: "fleetd's computers", login: null } as const;

  it("on fleetd's computers with no Claude account is open, bought or not yet, never ticked for the computers alone (G1)", () => {
    expect(claudeStepOf(facts)).toEqual({ at: "account", provider: "fleetd's computers" });
    expect(claudeStepOf({ ...facts, leadsRunOn: undefined })).toEqual({ at: "account", provider: "fleetd's computers" });
    expect(claudeStepOf({ ...facts, leadsRunOn: "refused" })).toEqual({ at: "account", provider: "fleetd's computers" });
  });

  it("is done once Claude reaches the agents: the hub's key, a subscription the leads run on, a computer's own login", () => {
    expect(claudeStepOf({ ...facts, hubKey: "works", leadsRunOn: "account" })).toEqual({ at: "done", what: "API key" });
    expect(claudeStepOf({ ...facts, leadsRunOn: "account" })).toEqual({ at: "done", what: "Subscription" });
    expect(claudeStepOf({ ...facts, ready: "devbox", hosted: false, joined: true })).toEqual({ at: "done", what: "Logged in on devbox" });
  });

  // S1: a made-up key was saved and ticked "API key"; the first message then met Claude's refusal.
  it("ticks the hub's key only once its Test worked: open while it runs, and on Claude's words when it was refused", () => {
    const refused = { failed: "Claude refused this key: it isn't a valid API key." };
    expect(claudeStepOf({ ...facts, hubKey: "testing", leadsRunOn: "account" })).toEqual({ at: "account", provider: "fleetd's computers", key: { busy: true, testing: true } });
    expect(claudeStepOf({ ...facts, hubKey: refused, leadsRunOn: "account" })).toEqual({ at: "account", provider: "fleetd's computers", key: { error: refused.failed } });
    // A computer logged out: its login, opened on the key that didn't work.
    const login = { at: "login", machine: "devbox", login: "start" } as const;
    expect(claudeStepOf({ ...facts, hubKey: refused, hosted: false, joined: true, login })).toEqual({ ...login, key: { error: refused.failed } });
    // A computer logged in: the hub's key reaches it first, so the key is what's left.
    expect(claudeStepOf({ ...facts, hubKey: refused, ready: "devbox", hosted: false, joined: true })).toEqual({ at: "key", machine: "devbox", key: { error: refused.failed } });
    // Saved again: busy on the new one, not the old one's words.
    expect(claudeStepOf({ ...facts, hubKey: refused, key: { busy: true } })).toEqual({ at: "account", provider: "fleetd's computers", key: { busy: true } });
    expect(stepsLeft({ ...SAMPLES.model, model: { ...SAMPLES.model.model, claude: claudeStepOf({ ...facts, hubKey: refused }) } })).toBe(2);
    // The person's subscription token: its save and Test ride along.
    expect(claudeStepOf({ ...facts, token: { busy: true, testing: true } })).toEqual({ at: "account", provider: "fleetd's computers", token: { busy: true, testing: true } });
  });

  it("asks a logged-out computer to log in, and waits while nothing runs agents", () => {
    const login = { at: "login", machine: "devbox", login: "start" } as const;
    expect(claudeStepOf({ ...facts, hosted: false, joined: true, login })).toBe(login);
    expect(claudeStepOf({ ...facts, hosted: false })).toEqual({ at: "wait" });
  });
});

describe("the model step", () => {
  const google = { known: true, signedIn: null, teamKey: false, signIn: null } as const;

  it("ticks Antigravity from a computer's Google sign-in, or a Gemini key only once Google took it", () => {
    expect(googleStepOf({ ...google, signedIn: "devbox" })).toEqual({ at: "done", what: "Signed in on devbox" });
    expect(googleStepOf({ ...google, teamKey: "works" })).toEqual({ at: "done", what: "Gemini API key" });
    expect(googleStepOf({ ...google, teamKey: "testing" })).toEqual({ at: "open", key: { busy: true, testing: true } });
    expect(googleStepOf({ ...google, teamKey: { failed: "Google refused the key (HTTP 400)." } })).toEqual({ at: "open", key: { error: "Google refused the key (HTTP 400)." } });
    // A key Google refused, but the machine is signed in: that reaches the agents.
    expect(googleStepOf({ ...google, signedIn: "devbox", teamKey: { failed: "x" } })).toEqual({ at: "done", what: "Signed in on devbox" });
    expect(googleStepOf({ ...google, known: false })).toEqual({ at: "wait" });
  });

  it("offers Google's sign-in where a computer can take it, else the key, with the sign-in after the checkout on the cloud", () => {
    const signIn = { machine: "devbox", login: "start" } as const;
    expect(googleStepOf({ ...google, signIn })).toEqual({ at: "open", signIn });
    expect(googleStepOf({ ...google, laterOk: true })).toEqual({ at: "open", laterOk: true });
  });

  it("shows first the provider already connected, else the one the workspace runs on, else Claude", () => {
    expect(defaultProvider(false, true, undefined)).toBe("google");
    expect(defaultProvider(true, false, "google")).toBe("claude");
    expect(defaultProvider(true, true, "google")).toBe("google");
    expect(defaultProvider(false, false, undefined)).toBe("claude");
    expect(defaultProvider(true, true, runsOnOf([profile({ id: 4, name: "gemini", model: "gemini-4-argon", default: true })]))).toBe("google");
  });

  it("puts the workspace on the model picked only while its default is the one it started with; else only the new bot", () => {
    const models = [{ id: "claude-opus-5-5" }, { id: "gemini-4-neon" }];
    const starting = [profile({ id: 1, name: "high", default: true, note: STARTING_NOTE }), profile({ id: 2, name: "medium" })];
    expect(startingDefault(starting)).toBe(true);
    // Already on it: nothing to do.
    expect(profilePlan(starting, models, "claude")).toEqual({ kind: "none" });
    // Untouched: the workspace moves, onto a new profile or one there.
    expect(profilePlan(starting, models, "google")).toEqual({ kind: "make", name: "antigravity", model: "gemini-4-neon", forBot: false });
    const withGemini = [...starting, profile({ id: 4, name: "gemini", model: "gemini-4-argon" })];
    expect(profilePlan(withGemini, models, "google")).toEqual({ kind: "use", id: 4 });
    // Set by a person (another default, `high` edited since, or a lead profile marked): only the bot's lead.
    const another = [profile({ id: 1, name: "high", note: STARTING_NOTE }), profile({ id: 2, name: "medium" }), profile({ id: 3, name: "opus", default: true })];
    const edited = [profile({ id: 1, name: "high", default: true, note: STARTING_NOTE, updatedAt: "2026-11-20T00:00:00Z" }), profile({ id: 2, name: "medium" })];
    const marked = [...starting, profile({ id: 5, name: "sonnet", lead: true })];
    for (const set of [another, edited, marked]) {
      expect(startingDefault(set)).toBe(false);
      expect(profilePlan(set, models, "google")).toEqual({ kind: "make", name: "antigravity", model: "gemini-4-neon", forBot: true });
      expect(profilePlan([...set, profile({ id: 4, name: "gemini", model: "gemini-4-argon" })], models, "google")).toEqual({ kind: "bot", name: "gemini" });
    }
    // No model of it offered: nothing to run on.
    expect(profilePlan(another, [{ id: "claude-opus-5-5" }], "google")).toBeNull();
  });

  it("is done only on the provider picked, and says it by name and how", () => {
    const step = SAMPLES["self-start"].model;
    expect(modelDone(step)).toBe(true);
    expect(modelWhat(step)).toBe("Antigravity · Signed in on devbox");
    // Claude picked, logged out there: not done though Google is signed in.
    expect(modelDone({ ...step, picked: "claude" })).toBe(false);
    expect(modelWhat(SAMPLES.start.model)).toBe("Claude · Subscription");
    expect(modelDone(SAMPLES["self-model-connected"].model)).toBe(false);
  });
});

// S3: with no commit identity a cloud machine's agent committed as "fleetd T1 <noreply@anthropic.com>".
describe("the join line's commit identity", () => {
  const line = "curl -fsSL https://fleetd.sh | sh -s -- --join https://sam.fleetd.dev --code 7QK4";
  it("carries the person's name and GitHub noreply address once GitHub is connected, and nothing before", () => {
    expect(lineWithIdentity(line, undefined, "Sam Rivers")).toBe(line);
    expect(lineWithIdentity(line, { login: "sam-dev", userId: 7 }, "Sam Rivers")).toBe(`${line} --git-identity 'Sam Rivers <7+sam-dev@users.noreply.github.com>'`);
    // No name, or one that would break the shell's quotes: the login, the quotes out.
    expect(lineWithIdentity(line, { login: "sam-dev", userId: 7 }, undefined)).toBe(`${line} --git-identity 'sam-dev <7+sam-dev@users.noreply.github.com>'`);
    expect(lineWithIdentity(line, { login: "sam-dev", userId: 7 }, "Sam 'O' Rivers")).toBe(`${line} --git-identity 'Sam O Rivers <7+sam-dev@users.noreply.github.com>'`);
    const given = `${line} --git-identity 'A <a@b.c>'`;
    expect(lineWithIdentity(given, { login: "sam-dev", userId: 7 }, "Sam")).toBe(given);
  });
});
