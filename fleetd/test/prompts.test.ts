import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ENTRIES, entry } from "../src/hub/prompts/entry.ts";
import { gitBlobSha } from "../src/hub/prompts/render.ts";
import { RETIRED } from "../src/hub/prompts/retired.ts";
import { projectKey, prompts, promptsDir } from "../src/hub/prompts/store.ts";
import { openHubDb, tempHome } from "./helpers.ts";

test("refs are git blob SHAs, as the Rust hub makes them", () => {
  expect(gitBlobSha("hello\n")).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
});

test("the registry and the retired list are the Rust tables", () => {
  expect(ENTRIES.length + RETIRED.length).toBe(94);
  for (const r of RETIRED) {
    expect(ENTRIES.some((e) => e.id === r.id)).toBe(false);
    if (r.target) expect(ENTRIES.some((e) => e.id === r.target)).toBe(true);
  }
});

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
