import { describe, expect, it } from "vitest";
import type { HostApp, ProjectDiscoverOutput } from "../../../shared/contracts";
import { discovery, refusedRepo, repoSearch } from "../projects/discovery";
import { optionsFor, searchSettings } from "../settings/search";
import { adviceOf, affectedBots, cardOf, idFields, inFormWords, pasteValues, stopsLine, waitingPrs, withNext, wordOfCard } from "./model";

const AT = "2026-12-23T10:00:00.000Z";
const app = (more: Partial<HostApp>): HostApp => ({ host: "gitcafe", name: "GitCafe", appId: "app_1", createdAt: AT, state: "connected", account: "acme", ...more });
const repo = (name: string) => ({ repo: name, url: `https://${name}.git`, private: true });
const reach = { repos: [repo("git.cafe/acme/api"), repo("git.cafe/acme/shop")] };

describe("a host's card", () => {
  it("says each state in a line and a word, and marks what needs someone", () => {
    expect(cardOf("gitcafe", undefined)).toEqual({ state: "absent", line: "Let your bots work on repos hosted on GitCafe." });
    const setup = cardOf("origin", app({ host: "origin", name: "Origin", state: "setup" }));
    expect(setup).toMatchObject({ state: "setup", line: "Not finished: install the app on Origin." });
    expect(wordOfCard(setup).text).toBe("Not finished");
    const on = cardOf("gitcafe", app({}), reach);
    expect(on).toEqual({ state: "connected", line: "Connected to acme · 2 repos" });
    expect(wordOfCard(on)).toEqual({ text: "Connected", tone: "quiet" });
    const leaving = cardOf("gitcafe", app({ state: "disconnecting", disconnect: { startedAt: AT, stillInstalled: true, machinesHolding: ["laptop"], said: "Uninstall fleetd on GitCafe to finish. laptop is offline." } }));
    expect(leaving).toMatchObject({ state: "disconnecting", line: "Disconnecting. Uninstall fleetd on GitCafe to finish. laptop is offline." });
    expect(wordOfCard(leaving)).toEqual({ text: "Disconnecting", tone: "warning" });
  });

  it("needs attention for a failed test, repos it can't list and permissions it wasn't given", () => {
    for (const card of [
      cardOf("gitcafe", app({ lastTest: { at: AT, ok: false, said: "GitCafe refused the app's key" } }), reach),
      cardOf("gitcafe", app({}), { repos: [], problem: "GitCafe refused the app's key" }),
    ]) {
      expect(card).toMatchObject({ state: "attention", line: "Connected to acme. GitCafe refused the app's key." });
      expect(wordOfCard(card).text).toBe("Needs attention");
    }
    expect(cardOf("gitcafe", app({ missing: ["repo:contents:write"] }), reach).line).toBe("Connected to acme. GitCafe didn't give fleetd 1 permission it needs.");
  });
});

it("adds what to do only where the host is down or can't be reached", () => {
  expect(withNext("origin", "Origin can't be reached: connect timed out")).toBe(
    "Origin can't be reached: connect timed out. What you saved is kept. Check that the workspace's machine is online, then try again.",
  );
  expect(withNext("origin", "Origin didn't answer (HTTP 503).")).toBe("Origin didn't answer (HTTP 503). What you saved is kept: try again in a few minutes.");
  const refused = "Origin refused the app's key: check the app ID.";
  expect(withNext("origin", refused)).toBe(refused);
});

describe("the guide's form", () => {
  it("asks for the ids the hub needs, filled in where the guide already gave one", () => {
    const values = [{ label: "App: Name", value: "fleetd" }, { label: "Keys: Key ID", value: "fleetd-1" }];
    expect(idFields({ needs: ["appId", "keyId", "slug", "redirect", "key"], values })).toEqual([
      { id: "appId", label: "App ID", value: "" },
      { id: "keyId", label: "Key ID", value: "fleetd-1" },
      { id: "slug", label: "Slug", value: "" },
    ]);
  });
  it("gives a switch or a choice as words, and names a refused id as the form does", () => {
    expect(pasteValues([{ label: "Webhooks", value: "Off" }, { label: "Name", value: "fleetd" }])).toEqual([{ label: "Webhooks", value: "Off", plain: true }, { label: "Name", value: "fleetd" }]);
    expect(inFormWords("keyId: not a Key ID")).toBe("Key ID: not a Key ID");
    expect(inFormWords("installationId: not one")).toBe("Installation ID: not one");
  });
});

it("names the bots a disconnect stops, their repos there and the pull requests that wait", () => {
  const bots = affectedBots("gitcafe", [
    { machineId: "m", projectId: "shop", title: "Shop", repos: [{ repoKey: "git.cafe/acme/shop" }, { repoKey: "github.com/acme/site" }] },
    { machineId: "m", projectId: "site", title: "Site", repos: [{ repoKey: "github.com/acme/site" }] },
    { machineId: "m", projectId: "old", title: "Old", archivedAt: AT, repos: [{ repoKey: "git.cafe/acme/old" }] },
  ]);
  expect(bots).toEqual([{ machineId: "m", projectId: "shop", title: "Shop", repos: ["acme/shop"] }]);
  const prs = [
    { repo: "git.cafe/acme/shop", state: "open" },
    { repo: "git.cafe/acme/shop", state: "merged" },
    { repo: "acme/site", state: "open" },
  ] as Parameters<typeof waitingPrs>[1];
  expect(waitingPrs("gitcafe", prs)).toBe(1);
  expect(bots.map((b) => [stopsLine(b, undefined), stopsLine(b, 0), stopsLine(b, 1)])).toEqual([["acme/shop", "acme/shop · no open pull requests", "acme/shop · 1 pull request waiting"]]);
});

it("keeps advice apart from the rules that hold every pull request", () => {
  const blocking = [{ ruleset: "main", rule: "requireLastPushApproval", said: "Turn off X in main." }];
  const advice = "Nothing on main requires the check fleetd/train.";
  expect(adviceOf({ blocking, trainRule: "missing", said: `Turn off X in main. ${advice}` })).toBe(advice);
  expect(adviceOf({ blocking, trainRule: "required", said: "Turn off X in main." })).toBeUndefined();
});

describe("New bot's list", () => {
  const out: ProjectDiscoverOutput = { machines: [], github: { owners: [], repos: [{ repo: "acme/shop", url: "https://github.com/acme/shop", private: false, checkouts: [] }] } };
  const mirror = { repo: "git.cafe/acme/mirror", why: "This repo lives on GitHub. Add it from there." };
  const d = discovery(out, (m) => m, undefined, undefined, [{ ...reach, refused: [mirror] }]);
  const names = (text: string) => repoSearch(text, d, []).list.map((r) => (r.kind === "clone" ? [r.repo, r.detail] : r.path));

  it("finds the hosts' repos beside GitHub's, each with its host's name", () => {
    expect(names("shop")).toEqual([["acme/shop", undefined], ["git.cafe/acme/shop", "from GitCafe"]]);
    expect(names("gitcafe")).toEqual([["git.cafe/acme/api", "from GitCafe"], ["git.cafe/acme/shop", "from GitCafe"]]);
  });
  it("refuses a mirror of a GitHub repo in the hub's words, also when its address is pasted", () => {
    for (const text of ["mirror", "git.cafe/acme/mirror", "https://git.cafe/acme/mirror.git"]) {
      expect(repoSearch(text, d, []), text).toEqual({ list: [], empty: undefined, refused: "acme/mirror on GitCafe: This repo lives on GitHub. Add it from there." });
    }
    expect(repoSearch("shop", d, []).refused).toBeUndefined();
    expect(repoSearch("https://git.cafe/Acme/mirror", d, []).list).toEqual([]);
  });
  it("refuses that mirror before a bot is made for it, and not GitHub's repo of the same name", () => {
    const clone = (repo: string) => [{ kind: "clone" as const, repo }];
    expect(refusedRepo(clone("git.cafe/Acme/mirror"), d)).toBe("acme/mirror on GitCafe: This repo lives on GitHub. Add it from there.");
    expect([refusedRepo(clone("acme/mirror"), d), refusedRepo(clone("git.cafe/acme/shop"), d), refusedRepo(clone("git.cafe/acme/mirror"), null)]).toEqual([undefined, undefined, undefined]);
  });
  it("says why a host's repos couldn't be listed", () => {
    expect(discovery(out, (m) => m, undefined, undefined, [{ repos: [], refused: [], problem: "Origin didn't answer (HTTP 503)" }]).problems).toEqual([{ message: "Origin didn't answer (HTTP 503)." }]);
  });
});

it("is found in Settings' search by an admin of a self-hosted workspace alone", () => {
  const ids = (options: ReturnType<typeof optionsFor>) => searchSettings("gitcafe", options).map((o) => o.key);
  expect(ids(optionsFor(true))).toEqual(["admin.gitcafe"]);
  expect(ids(optionsFor(false))).toEqual([]);
  // On fleetd cloud, where one can't be set up yet.
  expect(ids(optionsFor(true, true, false, true))).toEqual([]);
});
