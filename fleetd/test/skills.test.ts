// The hub's skills (saves_tests.rs, install.rs tests).
import { expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registerAll } from "../src/hub/serve/areas.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { chat } from "../src/hub/chat/index.ts";
import { events } from "../src/hub/store/events.ts";
import { leadCalls } from "../src/hub/lead_calls/index.ts";
import type { LeadCaller } from "../src/hub/leads/seams.ts";
import { Skills } from "../src/hub/skills/index.ts";
import { find } from "../src/hub/skills/install.ts";
import { registerLeadCalls } from "../src/hub/skills/calls.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";

const md = (name: string, description = "Does a thing.") => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;
/** node:fs as it is, before a test stands in for its stamps. */
const realFs = { ...fs };
const tools = new Registry();
registerAll(tools);
const person = caller("admin", true, { personId: "p_ada", name: "Ada" });

test("a person's skill: set, versions, revert, off, delete; a secret is refused", async () => {
  const { hub, done } = testHub();
  const call = (tool: string, input: Record<string, unknown>) => tools.call(hub, person, tool, input) as Promise<{ output?: any; error?: any }>;
  const base = { scope: "project", projectRef: PROJECT, name: "deploy" };
  expect((await call("skill_set", { ...base, text: md("deploy"), create: true })).output.skill).toMatchObject({ name: "deploy", origin: "project", description: "Does a thing." });
  expect((await call("skill_set", { ...base, text: md("deploy"), create: true })).error.error.message).toBe("There is already a skill called deploy here.");
  await call("skill_set", { ...base, text: md("deploy", "Does it better."), why: "clearer" });
  const got = (await call("skill_get", { origin: "project", projectRef: PROJECT, name: "deploy" })).output;
  expect(got.versions.map((v: { version: number; by: string; why?: string }) => [v.version, v.by, v.why])).toEqual([
    [2, "Ada", "clearer"],
    [1, "Ada", undefined],
  ]);
  expect((await call("skill_get", { origin: "project", projectRef: PROJECT, name: "deploy", version: 1 })).output.text).toBe(md("deploy"));
  expect((await call("skill_revert", { ...base, version: 1 })).output.skill.description).toBe("Does a thing.");
  expect((await call("skill_set", { ...base, text: md("deploy", "token ghp_abcdefghijklmnopqrstuvwxyz0123456789") })).error.error.message).toContain("looks like a secret");
  await call("skill_set", { scope: "global", name: "deploy", text: md("deploy", "Global one.") });
  expect(await call("skill_off", { projectRef: PROJECT, name: "deploy", off: true })).toMatchObject({ output: { ok: true } });
  const listed = (await call("skills_list", { projectRef: PROJECT })).output;
  expect(listed.repoUnavailable).toBe("No machine is online, so its repo's skills aren't listed.");
  expect(listed.skills.map((s: { origin: string; shadowedBy?: string; off?: boolean }) => [s.origin, s.shadowedBy, s.off])).toEqual([
    ["project", undefined, true],
    ["global", "project", true],
  ]);
  expect(Skills.of(hub).bundles(PROJECT)).toEqual([]);
  await call("skill_off", { projectRef: PROJECT, name: "deploy", off: false });
  expect(Skills.of(hub).bundles(PROJECT).map((b) => [b.name, b.origin])).toEqual([["deploy", "project"]]);
  expect(await call("skill_delete", { ...base })).toMatchObject({ output: { ok: true } });
  expect((await call("skill_delete", { ...base })).error.error.code).toBe("not_found");
  expect(await tools.call(hub, caller("operate"), "skill_set", { ...base, text: md("deploy") })).toMatchObject({ error: { error: { code: "forbidden" } } });
  expect(await tools.call(hub, caller("operate", true), "skill_set", { scope: "global", name: "x", text: md("x") })).toMatchObject({ error: { error: { code: "forbidden" } } });
  done();
});

test("a lead saves its bot's skill as chat activity; a task may not", async () => {
  const { hub, done } = testHub();
  registerLeadCalls(hub);
  const lead: LeadCaller = { projectRef: PROJECT, by: "lead:lab-a/p1", agent: { kind: "lead" } };
  const save = leadCalls(hub).handler("skill_save");
  const out = await save?.(lead, { op: "skill_save", name: "triage", text: md("triage"), why: "how we sort bugs" });
  expect(out).toMatchObject({ name: "triage", version: 1, created: true });
  expect(chat(hub).page(PROJECT, undefined, undefined, 5).messages).toEqual([]);
  expect(events(hub).page(0, ["chat.activity"]).events.map((e) => e.data)).toEqual([
    expect.objectContaining({
      kind: "skill",
      skillName: "triage",
      label: "Saved skill triage",
      detail: "Saved a new skill, triage: how we sort bugs",
    }),
  ]);
  expect(() => save?.({ ...lead, agent: { kind: "task", taskId: "T1" } }, { op: "skill_save", name: "triage", text: md("triage"), why: "x" })).toThrow(
    "Only the bot's lead saves its skills.",
  );
  done();
});

test("a person installs from a local repo, pinned; a lead may not; a link is refused", async () => {
  const { hub, home, done } = testHub();
  const repo = join(home, "repo");
  mkdirSync(join(repo, "skills", "deploy"), { recursive: true });
  writeFileSync(join(repo, "skills", "deploy", "SKILL.md"), md("deploy"));
  writeFileSync(join(repo, "skills", "deploy", "run.sh"), "echo hi\n");
  const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd: repo });
  git("init", "--quiet");
  git("add", ".");
  git("commit", "--quiet", "-m", "one");
  const out = (await tools.call(hub, person, "skill_install", { scope: "project", projectRef: PROJECT, source: `file://${repo}` })) as { output: any };
  expect(out.output.installed.map((s: { name: string; files: string[]; install: { ref: string } }) => [s.name, s.files, s.install.ref])).toEqual([["deploy", ["run.sh"], "HEAD"]]);
  const again = (await tools.call(hub, person, "skill_update", { scope: "project", projectRef: PROJECT, name: "deploy" })) as { output: any };
  expect(again.output).toMatchObject({ updated: false, next: "Already at the newest commit." });
  registerLeadCalls(hub);
  const lead: LeadCaller = { projectRef: PROJECT, by: "lead:lab-a/p1", agent: { kind: "lead" } };
  const refused = await Promise.resolve(leadCalls(hub).handler("skill_install")?.(lead, { op: "skill_install", scope: "project", source: `file://${repo}` })).catch(
    (error: Error) => error.message,
  );
  expect(refused).toBe("A lead installs from a remote source only.");
  symlinkSync("/etc/hostname", join(repo, "skills", "deploy", "host"));
  expect(() => find(repo, { url: `file://${repo}`, gitRef: "HEAD", path: "" })).toThrow("holds a link, host");
  done();
  // Git runs a process for each step and the install clones: a loaded machine takes longer than bun's 5 s default.
}, 30_000);

test("external skill file edits and directory removal bypass the stat-validated cache", async () => {
  const { hub, done } = testHub();
  const skills = Skills.of(hub);
  await tools.call(hub, person, "skill_set", { scope: "project", projectRef: PROJECT, name: "check", text: md("check", "v1"), create: true });
  const dir = join(skills.scopeDir("project", PROJECT)!, "check");
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(join(dir, "scripts", "run.sh"), "echo v1\n");

  // Populate cache via list() and bundles().
  expect(skills.list("project", PROJECT)[0]?.text).toContain("v1");
  expect(skills.bundles(PROJECT)[0]?.files.find((f) => f.path === "scripts/run.sh")?.text).toBe("echo v1\n");

  // External edit to SKILL.md and support file (with different size/ctime) must be seen immediately.
  writeFileSync(join(dir, "SKILL.md"), md("check", "v2-updated-externally"));
  writeFileSync(join(dir, "scripts", "run.sh"), "echo v2-updated\n");
  expect(skills.list("project", PROJECT)[0]?.text).toContain("v2-updated-externally");
  expect(skills.bundles(PROJECT)[0]?.files.find((f) => f.path === "scripts/run.sh")?.text).toBe("echo v2-updated\n");

  // External removal (e.g. project erase) clears the cached entry.
  rmSync(dir, { recursive: true, force: true });
  expect(skills.list("project", PROJECT)).toEqual([]);
  expect(skills.bundles(PROJECT)).toEqual([]);
  done();
});

test("a file added within one tick of the file system's clock after the skill was read is seen", async () => {
  // Stamps as FUSE and older kernels give them, on a coarser tick: two changes in a row read the same.
  const tick = (ms: number) => Math.floor(ms / 500) * 500;
  mock.module("node:fs", () => ({
    ...realFs,
    statSync: (path: string) => {
      const st = realFs.statSync(path);
      return Object.assign(st, { size: st.isDirectory() ? 0 : st.size, mtimeMs: tick(st.mtimeMs), ctimeMs: tick(st.ctimeMs) });
    },
  }));
  const { hub, done } = testHub();
  try {
    const skills = Skills.of(hub);
    // Several, so one that crosses a tick can't hide it.
    for (const name of ["one", "two", "three", "four"]) {
      await tools.call(hub, person, "skill_set", { scope: "project", projectRef: PROJECT, name, text: md(name), create: true });
      const dir = join(skills.scopeDir("project", PROJECT)!, name);
      mkdirSync(join(dir, "scripts"));
      writeFileSync(join(dir, "scripts", "run.sh"), "echo v1\n");
      const files = () => skills.bundles(PROJECT).find((b) => b.name === name)?.files.slice(1);
      expect(files()).toEqual([{ path: "scripts/run.sh", text: "echo v1\n" }]);
      writeFileSync(join(dir, "scripts", "run.sh"), "echo v2\n");
      expect(files()).toEqual([{ path: "scripts/run.sh", text: "echo v2\n" }]);
    }
  } finally {
    mock.module("node:fs", () => realFs);
    done();
  }
});
