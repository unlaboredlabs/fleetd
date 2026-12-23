// A PR that would undo work already on its base. A writer that moves its
// commit onto a freshly fetched main while its files are still an older tree's commits those older files. Two exact
// steps find that, so ordinary edits, renames and new files never match:
// - a file the PR changes is put back when its blob in the PR equals the file's blob after one of its last `DEPTH`
//   earlier changes on the base, from no later than the PR's merge base, while the base's current blob differs;
// - such a commit counts only when the PR puts back at least half the files it changed.
// Such a PR goes back to its writer before review, unless its title or body says it reverts named commits or PRs.
// scripts/reverts.sh is the same rule over a local checkout: keep the two in step.
import type { HostApi } from "./host_api.ts";

/** How many of a file's earlier changes on the base are looked at, besides its newest. */
export const DEPTH = 10;
const CHUNK = 50;
const COMMITS = 30;
const NAMED = 20;

/** A file as one change on the base left it; `blob` undefined where the change deleted it. */
export type Version = { commit: string; subject: string; at: number; blob?: string };

/** A file the PR puts back to an older version, and the base's commits that changed it since, newest first. */
export type Restore = { path: string; undone: Version[] };

/** The base's commits a PR's `blob` of a file would undo; undefined for anything but an exact restore. */
export function undone(blob: string, mergeBaseAt: number, history: Version[]): Version[] | undefined {
  const [newest, ...older] = history;
  if (!newest || newest.blob === blob) return undefined;
  const k = older.slice(0, DEPTH).findIndex((v) => v.blob === blob && v.at <= mergeBaseAt);
  return k < 0 ? undefined : history.slice(0, k + 1);
}

/** The files a commit changed, each with whether it added it. */
export type Touched = [string, boolean][];

/** `restores` kept to the commits the PR undoes: those it puts back at least half the files of. */
export function counted(restores: Restore[], deleted: Set<string>, touched: Map<string, Touched>): Restore[] {
  const undoes = (commit: string) => {
    const files = touched.get(commit);
    if (!files || files.length === 0) return false;
    const back = files.filter(
      ([path, added]) => (added && deleted.has(path)) || restores.some((r) => r.path === path && r.undone.some((v) => v.commit === commit)),
    ).length;
    return back * 2 >= files.length;
  };
  const commits = new Set(restores.flatMap((r) => r.undone.map((v) => v.commit)).filter(undoes));
  return restores.map((r) => ({ path: r.path, undone: r.undone.filter((v) => commits.has(v.commit)) })).filter((r) => r.undone.length > 0);
}

/** The PR's title or body says it reverts named commits or PRs. */
export const deliberate = (text: string) => /revert.*(#[0-9]+|\b[0-9a-f]{7,40}\b)/i.test(text);

const short = (sha: string) => sha.slice(0, 9);

/** The files, the base's commits they undo and the fix, for the writer. */
export function details(restores: Restore[], base: string): string {
  const commits: Version[] = [];
  for (const v of restores.flatMap((r) => r.undone)) if (!commits.some((c) => c.commit === v.commit)) commits.push(v);
  let text = `Files back to an older version of ${base}'s:\n`;
  for (const r of restores.slice(0, NAMED)) text += `- ${r.path} (undoes ${r.undone.map((v) => short(v.commit)).join(", ")})\n`;
  if (restores.length > NAMED) text += `- and ${restores.length - NAMED} more\n`;
  text += `\nCommits of ${base} it would undo:\n`;
  for (const c of commits) text += `- ${short(c.commit)} ${c.subject}\n`;
  text +=
    `\nYour commit carries files from an older ${base}. Rebuild your branch on origin/${base} and re-apply only ` +
    `your own changes: \`git fetch origin && git checkout -B <branch> origin/${base}\`, redo your edits there, check ` +
    `\`git diff origin/${base}\` shows only them, then force-push. If you mean to revert those commits, say so in ` +
    "the PR's title or body, naming them or their PRs, then push a new head (amending your commit's message is " +
    "enough): the train checks again only when the head moves.";
  return text;
}

/** The PR's restores of files on `base`, kept to the commits it undoes, from GitHub. */
export async function restores(host: HostApi, repo: string, base: string, head: string): Promise<Restore[]> {
  const compared = await host.compare(repo, base, head);
  const deleted = new Set<string>();
  const changed: [string, string][] = [];
  for (const f of compared.files) {
    if (f.previous) deleted.add(f.previous);
    if (f.status === "removed") deleted.add(f.path);
    else if (f.blob) changed.push([f.path, f.blob]);
  }
  const found: Restore[] = [];
  for (let i = 0; i < changed.length; i += CHUNK) {
    const chunk = changed.slice(i, i + CHUNK);
    const hist = await host.history(repo, compared.base, chunk.map(([path]) => path));
    chunk.forEach(([p, blob], j) => {
      const u = undone(blob, compared.mergeBaseAt, hist[j] ?? []);
      if (u) found.push({ path: p, undone: u });
    });
  }
  const touched = new Map<string, Touched>();
  for (const r of found) {
    for (const v of r.undone) {
      if (touched.size < COMMITS && !touched.has(v.commit)) {
        const t: Touched = [];
        for (const f of await host.commitFiles(repo, v.commit)) {
          if (f.previous) t.push([f.previous, false]);
          t.push([f.path, f.status === "added" || f.status === "renamed" || f.status === "copied"]);
        }
        touched.set(v.commit, t);
      }
    }
  }
  return counted(found, deleted, touched);
}

/** GitHub's query for each path's last `DEPTH` + 1 changes on the commit `at`, newest first. */
export function historyQuery(owner: string, name: string, at: string, paths: string[]) {
  const vars: [string, string][] = [
    ["owner", owner],
    ["name", name],
    ["at", at],
  ];
  let params = "$owner:String!,$name:String!,$at:String!";
  let fields = "";
  paths.forEach((path, i) => {
    vars.push([`p${i}`, path]);
    params += `,$p${i}:String!`;
    fields += ` f${i}:history(first:${DEPTH + 1},path:$p${i}){nodes{oid messageHeadline committedDate file(path:$p${i}){oid}}}`;
  });
  const query = `query(${params}){repository(owner:$owner,name:$name){object(expression:$at){...on Commit{${fields}}}}}`;
  return { query, vars };
}
