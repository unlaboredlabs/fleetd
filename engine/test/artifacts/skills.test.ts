// Skills through `/mcp` of two instances, the other files in the S3 stand-in, a source fetched from a stand-in of
// GitHub's tarballs on loopback (which each instance's own seams let it reach): every call goes to the next instance
// in turn, and two teams never see each other's skills.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import type { SkillGetOutput, SkillInstallOutput, SkillSetOutput, SkillsListOutput, SkillUpdateOutput } from "fleetd/contracts";
import { fetchSeam } from "../../src/artifacts/fetch.ts";
import { objects } from "../../src/artifacts/objects.ts";
import { skillSources } from "../../src/artifacts/skill_source.ts";
import { bundleFiles, skillBundles, skillsToCarry } from "../../src/artifacts/skills.ts";
import type { Instance } from "../../src/instance.ts";
import { serviceLabel } from "../../src/plugs/words.ts";
import { instance, key, mcpClient, project, type TestDb, team, envPatch, startTeamsPair, stopCluster } from "../harness.ts";
import { until as eventually } from "../link/fixtures.ts";
import { s3StandIn } from "./s3.ts";
import { type Entry, tarball } from "./tarball.ts";

test("streamed skill files match the whole JSON bundle at every kind of path boundary", async () => {
  const names = ["].txt", '"].txt', "\\", "a\\", '["]', "empty", "日本語/é.txt"];
  const json = JSON.stringify(names.map((name) => [name, Buffer.from(name === "empty" ? "" : name).toString("base64")]));
  const bytes = Buffer.from(json);
  for (const limit of [1, 2, 3, 7, Infinity]) {
    const store = {
      size: async () => bytes.length,
      slice: async (_path: readonly string[], at: number, length: number) => bytes.subarray(at, at + Math.min(limit, length)),
    };
    const read = [];
    for await (const [name, data] of bundleFiles(store, "sha")) read.push([name, Buffer.from(data).toString("base64")]);
    expect(read).toEqual(JSON.parse(json));
  }
});

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const AT = "2031-05-06T07:08:09.000Z";
const clock = { now: () => NOW };
const s3 = s3StandIn();

type Refused = { refused: { code: string; message: string; fix?: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let person: Client;
let agent: Client;
let narrow: Client;
let other: Client;
let r: { machineId: string; projectId: string };
let restoreEnv: () => void = () => {};

const md = (name: string, description = `Does ${name}.`) => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;
const C1 = "1".repeat(40);
const C2 = "2".repeat(40);
/** owner/repo at its HEAD, which a test moves. */
const repo: { commit: string; entries: Entry[] } = {
  commit: C1,
  entries: [
    { path: "README.md", text: "# a repo" },
    { path: "skills/alpha/SKILL.md", text: md("alpha") },
    { path: "skills/alpha/scripts/run.sh", text: "echo alpha" },
    { path: "skills/alpha/.hidden", text: "never" },
    { path: "skills/beta/SKILL.md", text: md("beta") },
  ],
};
const asked: string[] = [];
/** The answers to `owner/held` waiting, each sent when the test lets it go; and how many wait at most at once. */
const held: (() => void)[] = [];
let mostHeld = 0;
/** Woken at each thing a test waits for: an `owner/held` request held, an install answered. */
const wakes: (() => void)[] = [];
const wake = () => {
  for (const go of wakes.splice(0)) go();
};
/** 20 MiB of one byte, which packs to a few KiB: no repo of code does that. */
const bomb = gzipSync(new Uint8Array(20 * 1024 * 1024));
const github = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  // A held answer waits for the test, however long a busy runner takes: never cut off after Bun's 10 s.
  idleTimeout: 0,
  fetch(request) {
    const path = new URL(request.url).pathname;
    asked.push(path);
    if (path === "/owner/repo/tar.gz/HEAD") return new Response(tarball(repo.commit, repo.entries));
    if (path === "/owner/bomb/tar.gz/HEAD") return new Response(bomb);
    if (path === "/owner/held/tar.gz/HEAD") {
      return new Promise<Response>((resolve) => {
        held.push(() => resolve(new Response(tarball(C1, [{ path: "SKILL.md", text: md("held") }]))));
        mostHeld = Math.max(mostHeld, held.length);
        wake();
      });
    }
    if (path === "/owner/links/tar.gz/HEAD") return new Response(tarball(C1, [{ path: "SKILL.md", text: md("links") }, { path: "evil", link: "/etc/passwd" }]));
    return new Response("Not Found", { status: 404 });
  },
});

function reach(inst: Instance) {
  skillSources(inst.service).codeload = `http://127.0.0.1:${github.port}`;
  fetchSeam(inst.service).allow = (address) => address === "127.0.0.1";
}

beforeAll(async () => {
  restoreEnv = envPatch(s3.env());
  ({ db, a, b, one, two } = await startTeamsPair({ clock }));
  reach(one);
  reach(two);
  const ports = [one.httpPort, two.httpPort];
  person = await mcpClient(ports, "a", await key(db, a, "desk", { role: "admin", human: true }));
  agent = await mcpClient(ports, "a", await key(db, a, "agent", { role: "admin" }));
  narrow = await mcpClient(ports, "a", await key(db, a, "phone", { role: "operate", machines: ["m1"], human: true }));
  other = await mcpClient(ports, "b", await key(db, b, "desk", { role: "admin", human: true }));
  ({ projectRef: r } = await project(db, a, "m1", "p1"));
  await project(db, b, "m1", "p1");
});
afterAll(async () => {
  await stopCluster(db, one, two);
  github.stop(true);
  restoreEnv();
  s3.stop();
});

const names = (out: SkillsListOutput) => out.skills.map((s) => `${s.origin}:${s.name}${s.shadowedBy ? `<${s.shadowedBy}` : ""}${s.off ? " off" : ""}`);

test("a skill written on one instance is listed and read on the other, with its versions", async () => {
  const set = await person.call<SkillSetOutput>("skill_set", { scope: "project", projectRef: r, name: "deploy", text: md("deploy"), create: true, why: "first" });
  expect(set).toEqual({
    skill: { name: "deploy", origin: "project", description: "Does deploy.", files: [], updatedAt: AT, changed: { version: 1, author: "person", by: "desk", at: AT, why: "first" } },
    next: "Saved. Sessions get it from their next start.",
  });
  await person.call<SkillSetOutput>("skill_set", { scope: "project", projectRef: r, name: "deploy", text: md("deploy", "Deploys, carefully.") });
  const got = await person.call<SkillGetOutput>("skill_get", { origin: "project", projectRef: r, name: "deploy" });
  expect([got.skill.description, got.versions?.map((v) => v.version)]).toEqual(["Deploys, carefully.", [2, 1]]);
  expect((await person.call<SkillGetOutput>("skill_get", { origin: "project", projectRef: r, name: "deploy", version: 1 })).text).toBe(md("deploy"));
  const again = await person.call<Refused>("skill_set", { scope: "project", projectRef: r, name: "deploy", text: md("deploy"), create: true });
  expect(again.refused).toMatchObject({ code: "invalid", message: "There is already a skill called deploy here." });
  const reverted = await person.call<SkillSetOutput>("skill_revert", { scope: "project", projectRef: r, name: "deploy", version: 1 });
  expect([reverted.skill.description, reverted.skill.changed?.version, reverted.skill.changed?.why]).toEqual(["Does deploy.", 3, "Back to version 1"]);
  const [event] = await db.admin`select data ->> 'summary' as summary from events where team_id = ${a} and type = 'skills.changed' order by seq desc limit 1`;
  expect(event).toEqual({ summary: "skills of m1/p1 changed: deploy" });
});

test("the hub's refusals: an agent's key, a secret, a name the frontmatter doesn't give, a global skill without admin everywhere", async () => {
  expect((await agent.call<Refused>("skill_set", { scope: "project", projectRef: r, name: "x", text: md("x") })).refused.message).toBe("skill_set speaks for the human, and this is an agent key.");
  const secret = await person.call<Refused>("skill_set", { scope: "project", projectRef: r, name: "x", text: `${md("x")}\nkey: ghp_${"a".repeat(36)}\n` });
  expect(secret.refused.message).toBe("That looks like a secret, and a skill never holds one.");
  expect((await person.call<Refused>("skill_set", { scope: "project", projectRef: r, name: "x", text: md("y") })).refused.message).toBe("The frontmatter names it y, and its folder is x: they must match.");
  const global = await narrow.call<Refused>("skill_set", { scope: "global", name: "x", text: md("x") });
  expect(global.refused.message).toBe("Global skills reach every machine's agents, so they take admin on every machine, and this key lacks it.");
  const unknown = await person.call<Refused>("skills_list", { projectRef: { machineId: "m1", projectId: "nope" } });
  expect(unknown.refused).toMatchObject({ code: "not_found", message: "No bot nope on m1." });
});

test("an install from GitHub on one instance, its files in the store, pinned; an update on the other finds the new commit", async () => {
  const out = await person.call<SkillInstallOutput>("skill_install", { scope: "project", projectRef: r, source: "owner/repo" });
  expect(out.installed.map((s) => [s.name, s.files, s.install?.commit, s.install?.path])).toEqual([
    ["alpha", ["scripts/run.sh"], C1, "skills/alpha"],
    ["beta", [], C1, "skills/beta"],
  ]);
  expect(out.next).toBe("Pinned to 111111111111. Sessions get it from their next start; Update fetches newer commits.");
  expect(out.installed[0]?.changed?.why).toBe("Installed from owner/repo at 111111111111");
  expect(asked.at(-1)).toBe("/owner/repo/tar.gz/HEAD");
  expect([...s3.objects.keys()].filter((k) => k.startsWith(`t/${a}/skills/`)).length).toBe(1);

  const same = await person.call<SkillUpdateOutput>("skill_update", { scope: "project", projectRef: r, name: "alpha" });
  expect([same.updated, same.next]).toEqual([false, "Already at the newest commit."]);
  repo.commit = C2;
  repo.entries = repo.entries.map((e) => (e.path === "skills/alpha/scripts/run.sh" ? { ...e, text: "echo alpha 2" } : e));
  const updated = await person.call<SkillUpdateOutput>("skill_update", { scope: "project", projectRef: r, name: "alpha" });
  expect([updated.updated, updated.skill.install?.commit, updated.skill.changed?.why]).toEqual([true, C2, `Updated from owner/repo to 222222222222`]);
  // The old bundle went with the update, beside its answer: one object, the new one.
  await eventually(() => [...s3.objects.keys()].filter((k) => k.startsWith(`t/${a}/skills/`)).length === 1, "the old bundle deleted");

  const bundles = await skillBundles(objects(one.service, a), await one.service.db.transaction(a, (tx) => skillsToCarry(tx, [r])));
  const alpha = bundles.find((x) => x.name === "alpha");
  expect(alpha?.files).toEqual([
    { path: "SKILL.md", text: md("alpha") },
    { path: "scripts/run.sh", text: "echo alpha 2" },
  ]);
  expect(bundles.map((x) => x.name)).toEqual(["alpha", "beta", "deploy"]);
});

test("a source is refused before anything is written: a link in a skill, another git host, a local folder, a missing repo, a private address", async () => {
  const links = await person.call<Refused>("skill_install", { scope: "project", projectRef: r, source: "owner/links" });
  expect(links.refused.message).toBe("links holds a link, evil: fleetd installs no links, which could reach outside the skill.");
  const gitlab = await person.call<Refused>("skill_install", { scope: "project", projectRef: r, source: "https://gitlab.com/o/r.git" });
  expect(gitlab.refused.message).toBe(`${serviceLabel()} installs skills from GitHub repos only, not from https://gitlab.com/o/r.git.`);
  const local = await person.call<Refused>("skill_install", { scope: "project", projectRef: r, source: "file:///srv/skills" });
  expect(local.refused.message).toBe(`${serviceLabel()} has no disk of yours to install a local folder from.`);
  const missing = await person.call<Refused>("skill_install", { scope: "project", projectRef: r, source: "owner/nothing" });
  expect(missing.refused).toMatchObject({ code: "failed", message: "git fetch: couldn't find owner/nothing at HEAD" });
  const agentInstall = await agent.call<Refused>("skill_install", { scope: "project", projectRef: r, source: "owner/repo" });
  expect(agentInstall.refused.message).toBe("skill_install speaks for the human, and this is an agent key.");
  for (const inst of [one, two]) skillSources(inst.service).codeload = "http://169.254.169.254";
  try {
    const metadata = await person.call<Refused>("skill_install", { scope: "project", projectRef: r, source: "owner/repo" });
    expect(metadata.refused).toMatchObject({ code: "failed", message: "The source couldn't be fetched: 169.254.169.254 is a private or reserved address; only public addresses are fetched." });
  } finally {
    reach(one);
    reach(two);
  }
});

test("another team's skills don't exist for a team, and deleting one leaves the other team's of its name", async () => {
  await other.call("skill_set", { scope: "project", projectRef: r, name: "deploy", text: md("deploy", "Team b's.") });
  expect(names(await other.call<SkillsListOutput>("skills_list", { projectRef: r }))).toEqual(["project:deploy"]);
  expect((await other.call<SkillGetOutput>("skill_get", { origin: "project", projectRef: r, name: "deploy" })).versions?.length).toBe(1);
  expect((await other.call<Refused>("skill_get", { origin: "project", projectRef: r, name: "alpha" })).refused.message).toBe("No skill called alpha here.");
  expect((await other.call<Refused>("skill_update", { scope: "project", projectRef: r, name: "alpha" })).refused.message).toBe("No skill called alpha here.");
  expect((await person.call<{ ok: true }>("skill_delete", { scope: "project", projectRef: r, name: "deploy" })).ok).toBe(true);
  expect((await other.call<SkillGetOutput>("skill_get", { origin: "project", projectRef: r, name: "deploy" })).skill.description).toBe("Team b's.");
  expect((await person.call<Refused>("skill_delete", { scope: "project", projectRef: r, name: "deploy" })).refused.message).toBe("No skill called deploy here.");
  // Deleting the global review takes its off switch in the project too.
  await person.call("skill_delete", { scope: "global", name: "review" });
  expect(await db.admin`select name from skill_uses where team_id = ${a} and name = 'review'`).toEqual([]);
});
