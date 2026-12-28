// A bot's repo skills on two instances, its computer a stand-in that answers only when the test says: a person's list
// opens with the last one while the computer is still asked, and what the computer then says reaches the open apps by
// `skills.changed`, whether a skill came, went, or the read failed. A bot's own call waits for the computer.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { SkillsListOutput } from "fleetd/contracts";
import type { RepoSkill, SessionCall } from "fleetd/shared/sessions";
import { CAP_SKILLS } from "fleetd/shared/node_link";
import { skillReadsDone } from "../../src/artifacts/repo_skills.ts";
import type { Instance } from "../../src/instance.ts";
import { key, mcpClient, project, type TestDb, stopTeamsCluster, startPair } from "../harness.ts";
import { clock, fresh, type TestTeam, until } from "../link/fixtures.ts";
import { type Answer, type Machine, online } from "../tasks/machine.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];
const r = { machineId: "devbox", projectId: "p1" };

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
  await Promise.all([one.beat(), two.beat()]);
});
afterAll(() => stopTeamsCluster(teams, db, one, two));

const skill = (name: string, description = `Does ${name}.`): RepoSkill => ({ name, origin: "repo_claude", description, path: `.claude/skills/${name}/SKILL.md` });
const skills = (...names: string[]): Exclude<Answer, undefined> => ({ kind: "skills", skills: names.map((n) => skill(n)) });

/** A team whose computer is linked, a person's app and an agent of it, and the computer's skills_list calls. */
async function a(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  await project(db, t.id, r.machineId, r.projectId);
  const m: Machine = await online(t, 0, () => undefined, { capabilities: [CAP_SKILLS] });
  const person = await mcpClient([two.httpPort], name, await key(db, t.id, "desk", { role: "admin", human: true }));
  const agent = await mcpClient([two.httpPort], name, await key(db, t.id, "agent", { role: "read" }));
  const asked = (): SessionCall[] => m.calls.filter((c) => c.op === "skills_list");
  const list = async (who = person) => {
    const out = await who.call<SkillsListOutput>("skills_list", { projectRef: r });
    return { names: out.skills.map((s) => s.name), ...(out.repoUnavailable === undefined ? {} : { why: out.repoUnavailable }) };
  };
  return {
    t,
    m,
    asked,
    list,
    agent: () => list(agent),
    /** Answers the n-th time it is asked, once it is. */
    say: async (n: number, said: Exclude<Answer, undefined>) => m.reply(await until(() => asked()[n], `ask ${n}`), said),
    told: async () => (await t.events()).filter((e) => e.startsWith("skills.changed")),
    settled: () => skillReadsDone(two.service),
  };
}

test("a person's list opens with the last one while the computer is asked, and a skill added or removed there is told once; the same list again tells nothing", async () => {
  const s = await a("open");
  // Nothing kept yet: the first one waits for the computer, and it alone knows, so nobody is told.
  const first = s.list();
  await s.say(0, skills("alpha", "beta"));
  expect(await first).toEqual({ names: ["alpha", "beta"] });
  expect(await s.told()).toEqual([]);
  // The computer hasn't answered, and the list is there.
  expect(await s.list()).toEqual({ names: ["alpha", "beta"] });
  await s.say(1, skills("beta", "gamma"));
  await s.settled();
  expect(await s.told()).toEqual(["skills.changed: skills of devbox/p1 changed: alpha, gamma"]);
  // The app's list again, on the event: the new one, and its own read finds nothing new, so it ends there.
  expect(await s.list()).toEqual({ names: ["beta", "gamma"] });
  await s.say(2, skills("beta", "gamma"));
  await s.settled();
  expect(await s.told()).toHaveLength(1);
  expect(s.asked()).toHaveLength(3);
});

test("an open while the computer is still being asked has it asked once more, so what changed in between shows", async () => {
  const s = await a("again");
  const first = s.list();
  await s.say(0, skills("alpha"));
  await first;
  await s.list();
  await until(() => s.asked()[1], "the read beside it");
  await Promise.all([s.list(), s.list(), s.list()]);
  expect(s.asked()).toHaveLength(2);
  await s.say(1, skills("alpha"));
  await s.say(2, skills("alpha", "beta"));
  await s.settled();
  expect(s.asked()).toHaveLength(3);
  expect(await s.told()).toEqual(["skills.changed: skills of devbox/p1 changed: beta"]);
  const now = await s.list();
  expect(now).toEqual({ names: ["alpha", "beta"] });
  await s.say(3, skills("alpha", "beta"));
  await s.settled();
});

test("a read that fails is said above the last list and told, and the next that works clears it; with no list kept, the failure is the answer", async () => {
  const s = await a("fails");
  const first = s.list();
  await s.say(0, { err: { code: "internal", message: "the folder is gone" } });
  expect(await first).toEqual({ names: [], why: "the folder is gone" });
  const second = s.list();
  await s.say(1, skills("alpha"));
  expect(await second).toEqual({ names: ["alpha"] });
  await s.list();
  await s.say(2, { err: { code: "internal", message: "the disk is full" } });
  await s.settled();
  expect(await s.told()).toEqual(["skills.changed: skills of devbox/p1 changed: its repo's list"]);
  expect(await s.list()).toEqual({ names: ["alpha"], why: "Its repo's skills are shown as last listed. the disk is full" });
  await s.say(3, skills("alpha"));
  await s.settled();
  expect(await s.told()).toHaveLength(2);
  expect(await s.list()).toEqual({ names: ["alpha"] });
  await s.say(4, skills("alpha"));
  await s.settled();
});

test("an agent waits for the computer's own answer, which the person's app then opens with; a computer that is off says so, whatever is kept", async () => {
  const s = await a("agent");
  const first = s.list();
  await s.say(0, skills("alpha"));
  await first;
  let answered = false;
  const asked = s.agent().then((out) => ((answered = true), out));
  const ask = await until(() => s.asked()[1], "the agent's read");
  expect(answered).toBe(false);
  s.m.reply(ask, skills("beta"));
  expect(await asked).toEqual({ names: ["beta"] });
  expect(await s.told()).toEqual(["skills.changed: skills of devbox/p1 changed: alpha, beta"]);
  expect(await s.list()).toEqual({ names: ["beta"] });
  await s.say(2, skills("beta"));
  await s.settled();
  s.m.node.close();
  await until(async () => (await s.t.machine("devbox"))?.status !== "online" || (await s.list()).why, "the computer off");
  await until(async () => (await s.list()).why === "No machine is online, so its repo's skills aren't listed.", "the list saying it is off");
});
