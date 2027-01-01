// The files outside a job's own folders that its sources name by their path: what they import, a fixture they read, a
// setting, and what those name in turn. A job that isn't traced (jobs.ts) depends on these as on its own files.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Tree } from "./record.ts";

const SOURCE = /\.(?:[cm]?[jt]sx?|json|html|css|sh)$/;
/** What names more in turn: a module, a TypeScript project. */
const CODE = /\.[cm]?[jt]sx?$|(?:^|\/)tsconfig[^/]*\.json$/;
/** A quoted relative path: `"../a.ts"`, `` `${import.meta.dir}/../a` ``. */
const NAMED = /["'`](?:\$\{import\.meta\.dir(?:name)?\}\/)?(\.{1,2}\/[^"'`$\s]+)["'`]/g;
const PROJECT = /(?:^|\/)tsconfig[^/]*\.json$/;
const ENDS = ["", ".ts", ".tsx", "/index.ts", "/index.tsx", ".js", ".mjs"];
/** A recorded fixture names no path of ours. */
const LARGE = 2_000_000;

/** What the files under `folders`, but those in `idle`, name outside them, as files and folders of `tree`, the checkout at `repo`. A pattern, such as
 * `../a/**\/*.ts`, stands for the folder it looks in: a file that comes there is one nobody has to import. What a TypeScript
 * project names may be a folder and a module at once (`../a/` with an index.ts), and nothing shows which it means: both count. */
export function outside(repo: string, tree: Tree, folders: string[], idle: string[] = []): string[] {
  const own = (path: string) => folders.some((folder) => path === folder || path.startsWith(`${folder}/`));
  const file = (path: string) => !["none", "folder"].includes(tree.is(path));
  const found = new Set<string>();
  const taken = new Set<string>();
  const todo = [...tree.paths()].filter((path) => own(path) && SOURCE.test(path) && !idle.includes(path));
  const add = (path: string, whole = false) => {
    if (own(path)) return;
    // A TypeScript project checks all it takes in, and so what that imports.
    if (whole && !taken.has(path)) {
      taken.add(path);
      todo.push(...[...tree.paths()].filter((file) => file.startsWith(`${path}/`) && CODE.test(file)));
    }
    if (found.has(path)) return;
    found.add(path);
    if (CODE.test(path)) todo.push(path);
    // What each folder above it sets for it.
    for (let folder = path; folder; ) {
      folder = folder.includes("/") ? dirname(folder) : "";
      for (const name of ["package.json", "tsconfig.json"].map((name) => join(folder, name))) if (file(name)) add(name);
    }
  };
  for (let source = todo.pop(); source; source = todo.pop()) {
    const text = readFileSync(join(repo, source), "utf8");
    if (text.length > LARGE) continue;
    const project = PROJECT.test(source);
    for (const [, named] of text.matchAll(NAMED)) {
      const at = join(dirname(source), named!.replace(/[^/]*[*?].*$/, "")).replace(/\/$/, "");
      if (at.startsWith("..")) continue;
      const module = ENDS.map((end) => at + end).find(file);
      const folder = at === "." && project ? "*" : tree.isFolder(at) ? at : undefined;
      for (const path of project ? [folder, module] : [module ?? folder]) if (path) add(path, project);
    }
  }
  return [...found].sort();
}
