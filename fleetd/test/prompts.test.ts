import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderLeadStart } from "../src/hub/leads/prompt.ts";
import { entry } from "../src/hub/prompts/entry.ts";
import { merge } from "../src/hub/prompts/render.ts";
import { ENTRIES } from "../src/hub/prompts/registry.ts";
import { PromptSet } from "../src/hub/prompts/set.ts";
import { projectKey, prompts, promptsDir } from "../src/hub/prompts/store.ts";
import { openHubDb, tempHome } from "./helpers.ts";

test("a bot id never steers where an override is written", () => {
  const home = tempHome();
  const outside = tempHome();
  const db = openHubDb(home.dir);
  const p = prompts(db);
  const e = entry("lead.start");
  p.save(e, "global", undefined, "hub-wide");
  for (const id of ["../..", "..", join(outside.dir, "lead.start")]) {
    const r = { machineId: "lab-a", projectId: id };
    p.save(e, "project", r, "project");
    expect(p.overrideOf(e, r)?.text).toBe("project");
    p.reset(e, "project", r);
  }
  expect(p.overrideOf(e)?.text).toBe("hub-wide");
  expect(readdirSync(outside.dir).length).toBe(0);
  expect(existsSync(join(home.dir, "lead.start.md"))).toBe(false);
  db.close();
  home.done();
  outside.done();
});

test("a renamed prompt's overrides move to its new id at the hub's start, base and all, hub-wide and per bot", () => {
  const home = tempHome();
  const db = openHubDb(home.dir);
  const dir = promptsDir(db) as string;
  // The old ids live only in the migration that fills prompt_renames.
  const renames = db.all<{ old_id: string; new_id: string }>("SELECT old_id, new_id FROM prompt_renames ORDER BY old_id");
  const start = renames.find((r) => r.new_id === "assistant.start")!;
  expect(start).toBeDefined();
  const project = join(dir, "projects", projectKey({ machineId: "devbox", projectId: "ada" }));
  mkdirSync(project, { recursive: true });
  writeFileSync(join(dir, `${start.old_id}.md`), `---\nbase: ${start.old_id}@0123456789\n---\nYou are {{project}}, mine.`);
  writeFileSync(join(project, `${start.old_id}.md`), "You are {{project}}, Ada's own.");
  const p = prompts(db);
  expect(p.moveRenamed().sort()).toEqual([join(dir, "assistant.start.md"), join(project, "assistant.start.md")]);
  expect(readFileSync(join(dir, "assistant.start.md"), "utf8")).toBe("---\nbase: assistant.start@0123456789\n---\nYou are {{project}}, mine.");
  expect(existsSync(join(dir, `${start.old_id}.md`))).toBe(false);
  expect(p.current().render("assistant.start", { project: "Ada" }).startsWith("You are Ada, mine.")).toBe(true);
  expect(p.current({ machineId: "devbox", projectId: "ada" }).render("assistant.start", { project: "Ada" }).startsWith("You are Ada, Ada's own.")).toBe(true);
  // Again: nothing left to move.
  expect(p.moveRenamed()).toEqual([]);
  db.close();
  home.done();
});

test("3-way merge handles prefix, suffix, clean non-overlapping edits, and conflicts", () => {
  expect(merge("a\nb\nc\n", "a\nb\nc\n", "a\nb\nc\n")).toEqual({ text: "a\nb\nc\n", conflicts: false });
  // Identical prefix and suffix around clean edits on separate lines.
  const base = "h1\nh2\nlineA\nmid\nlineB\nf1\nf2\n";
  const current = "h1\nh2\nlineA-new\nmid\nlineB\nf1\nf2\n";
  const mine = "h1\nh2\nlineA\nmid\nlineB-mine\nf1\nf2\n";
  expect(merge(base, current, mine)).toEqual({ text: "h1\nh2\nlineA-new\nmid\nlineB-mine\nf1\nf2\n", conflicts: false });
  // Conflicting edit on the same line emits conflict markers.
  const conflict = merge("a\nb\nc\n", "a\nB-default\nc\n", "a\nB-mine\nc\n");
  expect(conflict.conflicts).toBe(true);
  expect(conflict.text).toContain("<<<<<<< ours");
  expect(conflict.text).toContain("B-mine");
  expect(conflict.text).toContain("B-default");
});

test("external prompt file edits and stale/orphan detection stay exact", () => {
  const home = tempHome();
  const db = openHubDb(home.dir);
  const p = prompts(db);
  const dir = promptsDir(db) as string;
  const r = { machineId: "devbox", projectId: "shop" };
  db.conn
    .query("INSERT INTO projects (machine_id, project_id, search, last_activity_at, data) VALUES (?, ?, ?, ?, ?)")
    .run(r.machineId, r.projectId, "shop", "2026-12-21T00:00:00Z", JSON.stringify({ machineId: r.machineId, projectId: r.projectId }));
  const e = entry("lead.start");
  p.save(e, "project", r, `${e.default}\nCustom note.\n`);
  // External edit directly on disk must be visible immediately on current().
  const projDir = join(dir, "projects", projectKey(r));
  writeFileSync(join(projDir, "lead.start.md"), "---\nbase: lead.start@0000000000\n---\nExternal edit.\n");
  writeFileSync(join(projDir, "lead.digest.md"), "retired override");
  expect(p.current(r).get("lead.start")?.text).toBe("External edit.\n");
  expect(p.orphans(r).map((o) => o.id)).toEqual(["lead.digest"]);
  expect(p.allOrphans().map((o) => o.id)).toEqual(["lead.digest"]);
  expect(p.stale().some((s) => s.entry.id === "lead.start" && s.project?.projectId === "shop")).toBe(true);
  db.close();
  home.done();
});

/** Bytes each standing text may take: its size when it was last written afresh, plus 10%. A rule a model can work out,
 * or that code enforces, costs more attention than it gives, so a new one pays for its place. */
const BUDGETS = {
  "task.brief.write": 3_800,
  "task.brief.read": 1_710,
  "task.brief.review": 1_620,
  "review.reviewer": 1_945,
};

test("standing instructions stay within their size budgets", () => {
  const set = PromptSet.defaults();
  const r = { machineId: "devbox", projectId: "shop" };
  // Minimal placeholder for {{models}} includes lead.models alongside lead.start, lead.voice, and AUTOMATIONS.
  const lead = (folder: string | undefined, split: boolean) => renderLeadStart(set, r, "Shop", "-", "", "", "", folder, split).system;
  const sizes: [string, string, number][] = [
    ["lead", lead(undefined, false), 8_390],
    ["lead with split dispatch", lead(undefined, true), 8_845],
    ["assistant", lead("/x", false), 7_385],
    ...Object.entries(BUDGETS).map(([id, max]): [string, string, number] => [id, ENTRIES.find((e) => e.id === id)!.default, max]),
  ];
  const over = sizes.map(([name, text, max]) => [name, Buffer.byteLength(text), max] as const).filter(([, size, max]) => size > max);
  expect(over.map(([name, size, max]) => `${name} is ${size} bytes, over ${max}: cut something else first`)).toEqual([]);
});
