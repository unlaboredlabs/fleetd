// A hub runs each migration it hasn't by name, and only warns about one that changed after it ran, so a PR only adds
// new ones, never edits, renames or removes one on its base, and each sorts after every one there, so every hub runs
// them in the order a fresh one does. fleetd/scripts/gen.ts fails on a duplicate prefix. The one edit allowed: a file
// rewritten to run on an older SQLite with the same result, whose shipped SHA-256 migrations.ts's REWRITTEN lists, so a
// hub that ran it reads no drift. No new migration repeats another: the same file under a second name (a stacked PR
// rebased onto a base that took the PR below it, its migration renamed), or one that creates a table or adds a column
// an earlier one already did, which stops every hub at it ("duplicate column name").
// Run by CI's fleetd job on a PR, from the repo root: node .github/migrations-check.mjs <base commit> [<head>]
// CI names HEAD^1, the merge commit's first parent, so the base is exactly the one the tree under test was built on.
// <head> is HEAD (CI's merge commit) unless named: scripts/check.sh names its worktree merged onto origin/main.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

const DIR = "fleetd/src/hub/store/migrations/";
const [base, head = "HEAD"] = process.argv.slice(2);
if (!base) throw new Error("usage: node .github/migrations-check.mjs <base commit> [<head>]");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).split("\n").filter((line) => line !== "");
const prefix = (name) => Number(name.split("_")[0]);

const shipped = git("ls-tree", "--name-only", base, DIR).map((path) => path.slice(DIR.length));
// The PR that split the old list into files adds them all.
if (shipped.length === 0) process.exit(0);
const last = shipped.reduce((a, b) => (prefix(a) > prefix(b) ? a : b), "0_");
const runner = execFileSync("git", ["show", `${head}:fleetd/src/hub/store/migrations.ts`], { encoding: "utf8" });
const rewritten = (name) => {
  const shipped = execFileSync("git", ["show", `${base}:${DIR}${name}`]);
  const sha = createHash("sha256").update(shipped).digest("hex");
  return runner.includes(`"${name.replace(/\.sql$/u, "")}": "${sha}"`);
};
const problems = [];
const added = new Set();
for (const line of git("diff", "--name-status", "--no-renames", base, head, "--", DIR)) {
  const [status, path] = line.split("\t");
  const name = path.slice(DIR.length);
  if (status === "A") added.add(name);
  if (status === "M" && rewritten(name)) {
    continue;
  } else if (status !== "A") {
    problems.push(`${name}: shipped migrations are never edited, renamed or removed; add a new one instead`);
  } else if (!/^\d{12}_[a-z0-9_]+\.sql$/u.test(name)) {
    problems.push(`${name}: a new migration is named YYYYMMDDHHMM_snake_case_name.sql`);
  } else if (prefix(name) <= prefix(last)) {
    problems.push(`${name}: sorts before ${last}, already on the base; rename it to the current UTC time`);
  }
}
problems.push(...repeats(head, added));
if (problems.length > 0) {
  console.error(`hub migrations:\n${problems.join("\n")}`);
  process.exit(1);
}

/** What the migrations `added` repeat of the others on `head`, run in the order a hub runs them. */
function repeats(head, added) {
  if (added.size === 0) return [];
  const names = git("ls-tree", "--name-only", head, DIR)
    .map((path) => path.slice(DIR.length))
    .filter((name) => name.endsWith(".sql"))
    .sort((a, b) => prefix(a) - prefix(b) || (a < b ? -1 : 1));
  const text = new Map(names.map((name) => [name, execFileSync("git", ["show", `${head}:${DIR}${name}`], { encoding: "utf8" })]));
  const found = [];
  const same = (t) => t.replace(/[ \t]+$/gmu, "").trim();
  for (const name of added) {
    const copy = names.find((other) => other !== name && same(text.get(other)) === same(text.get(name)));
    if (copy !== undefined) found.push(`${name}: the same as ${copy}; a migration runs once, so drop the copy`);
  }
  // Each table a migration creates (by whom) and the columns later ones add to it, as the statements leave them.
  const id = (n) => `["\`[]?(?<${n}>\\w+)["\`\\]]?`;
  const STATEMENT = new RegExp(
    "\\b(?:create\\s+(?<temp>temp\\s+|temporary\\s+)?(?:virtual\\s+)?table\\s+(?<maybe>if\\s+not\\s+exists\\s+)?" + id("create") +
      "|drop\\s+table\\s+(?:if\\s+exists\\s+)?" + id("drop") +
      "|alter\\s+table\\s+" + id("alter") +
      "\\s+(?:rename\\s+to\\s+" + id("to") + "|rename\\s+(?:column\\s+)?" + id("from") + "\\s+to\\s+" + id("into") +
      "|add\\s+(?:column\\s+)?" + id("add") + "|drop\\s+(?:column\\s+)?" + id("cut") + "))",
    "giu",
  );
  const tables = new Map();
  for (const name of names) {
    const sql = text.get(name).replace(/--[^\n]*/gu, "").replace(/\/\*[\s\S]*?\*\//gu, "");
    const ours = added.has(name);
    for (const m of sql.matchAll(STATEMENT)) {
      const g = Object.fromEntries(Object.entries(m.groups).map(([k, v]) => [k, v?.toLowerCase()]));
      if (g.create !== undefined) {
        if (g.temp !== undefined) continue;
        const was = tables.get(g.create);
        if (was !== undefined && g.maybe === undefined && ours) found.push(`${name}: creates table ${g.create}, which ${was.by} already did`);
        if (was === undefined || g.maybe === undefined) tables.set(g.create, { by: name, columns: new Map() });
      } else if (g.drop !== undefined) {
        tables.delete(g.drop);
      } else {
        const table = tables.get(g.alter) ?? { by: undefined, columns: new Map() };
        tables.set(g.alter, table);
        if (g.to !== undefined) {
          tables.delete(g.alter);
          tables.set(g.to, table);
        } else if (g.from !== undefined) {
          const by = table.columns.get(g.from);
          table.columns.delete(g.from);
          if (by !== undefined) table.columns.set(g.into, by);
        } else if (g.add !== undefined) {
          const by = table.columns.get(g.add);
          if (by !== undefined && ours) found.push(`${name}: adds column ${g.alter}.${g.add}, which ${by} already did`);
          table.columns.set(g.add, name);
        } else if (g.cut !== undefined) {
          table.columns.delete(g.cut);
        }
      }
    }
  }
  return found;
}
