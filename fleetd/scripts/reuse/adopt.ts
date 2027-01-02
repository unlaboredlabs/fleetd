// The results of a pull request's earlier runs, from the artifacts they left: `passes-<number>-<part>`, part 0 for what a
// run took over itself. Main takes those of the pull request it just merged, a batch those of the ones in it.
//
// Only from a run of this repository's own branches: anyone may open a pull request from a fork, and its code runs in its
// jobs, so it could upload any result it likes under any name. GitHub writes on each artifact which repository its run's
// code came from (`head_repository_id`), and that a run can't change. And only from a run of ci.yml that nobody cancelled.
// One that still runs may count: the train merges before a pull request's slowest jobs end, and a job leaves its results only
// when it has ended.
import { ended } from "./jobs.ts";
import { Store } from "./store.ts";

/** A GET of GitHub's REST API, `path` after the repository's. */
export type Api = (path: string) => Promise<Response>;

export const github = (env: Record<string, string | undefined>): Api => {
  const headers = { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: "application/vnd.github+json" };
  return (path) => fetch(`${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}${path}`, { headers, signal: AbortSignal.timeout(20_000) });
};

type Artifact = { id: number; name: string; expired: boolean; created_at: string; workflow_run: { id: number; repository_id: number; head_repository_id: number } | null };

/** The pull requests `text` names: `(#12)` in a commit's subject, `#12` in a batch's title. */
export const numbers = (text: string): number[] => [...new Set([...text.matchAll(/#(\d+)\b/g)].map((m) => Number(m[1])))];

/** How many of a pull request's runs are looked at: past these its results are old. */
const LOOKS = 10;

const own = (artifact: Artifact, run?: number): boolean => {
  const from = artifact.workflow_run;
  return !artifact.expired && from !== null && from.head_repository_id === from.repository_id && (run === undefined || from.id === run);
};

async function list(api: Api, path: string): Promise<Artifact[]> {
  const answer = await api(path);
  if (!answer.ok) throw new Error(`${path}: ${answer.status}`);
  return ((await answer.json()) as { artifacts: Artifact[] }).artifacts;
}

/** Whether `run` is one of CI's that ended green or red, or still runs: at its first try, which alone leaves results. */
async function counts(api: Api, run: number): Promise<boolean> {
  const answer = await api(`/actions/runs/${run}/attempts/1`);
  if (!answer.ok) throw new Error(`run ${run}: ${answer.status}`);
  const { path, conclusion } = (await answer.json()) as { path: string; conclusion: string | null };
  return path.split("@")[0] === ".github/workflows/ci.yml" && (conclusion === null || conclusion === "success" || conclusion === "failure");
}

/** The parts that plans write (plan.ts), and in them which whole jobs a run was given: the run's own, and the budgets'. */
const PLANS = [0, 90];

/** What the newest run that counts of pull request `number` left (its plans alone, with `plans`), and that run's id; nothing when it left none we may take. */
export async function adopt(api: Api, number: number, plans = false): Promise<{ store: Store; run: number } | undefined> {
  // Their ids don't follow time: a later run's may be the smaller.
  const all = (await list(api, `/actions/artifacts?name=passes-${number}-0&per_page=100`)).filter((a) => own(a)).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  for (const run of new Set(all.slice(0, LOOKS).map((a) => a.workflow_run!.id))) if (await counts(api, run)) return { store: await left(api, run, `${number}`, { plans }), run };
  return undefined;
}

/** How many of main's runs that still go are read. */
const GOING = 5;
/** A run that ended this short a time ago may not be in what main kept as this plan began: it is read as one that still goes. */
const JUST_MS = 60_000;

/** What main's runs that still go have so far. Main keeps a run's results when it ends, minutes after its merge: a change tested on top of
 * that merge before then would run all the merge reaches again. A failure read there always counts. What can't be read may be a failure of
 * what another run passed, so then no pass counts. */
export async function underway(api: Api, but: number, plans = false): Promise<Store> {
  const store = Store.empty();
  // A fork's branch may be called main too: that is a pull request's run, not a push's, and `left` takes nothing of it.
  const path = "/actions/workflows/ci.yml/runs?branch=main&event=push&per_page=100";
  const answer = await api(path);
  if (!answer.ok) throw new Error(`${path}: ${answer.status}`);
  const { workflow_runs: runs } = (await answer.json()) as { workflow_runs: { id: number; status: string; updated_at: string }[] };
  const going = runs.filter(({ id, status, updated_at }) => id !== but && (status !== "completed" || Date.now() - Date.parse(updated_at) < JUST_MS));
  let whole = going.length <= GOING;
  const unread = (error: unknown) => {
    whole = false;
    console.log(`main's runs: ${error instanceof Error ? error.message : error}`);
  };
  const found = going.slice(0, GOING).map(async ({ id }) => {
    // One begun again is listed as running too: then it is its first try that says whether what it left counts.
    if (!(await counts(api, id))) throw new Error(`run ${id} was cancelled`);
    return left(api, id, "main", { plans, unread });
  });
  for (const one of await Promise.all(found.map((each) => each.catch(unread)))) if (one) store.merge(one);
  return whole ? store : store.unpass();
}

/** All that run `run` left under `passes-<name>-<part>`, and how the jobs it was given ended: a part that can't be read, or one of
 * `planned` that isn't there, may be the one with a failure, so then it throws, or tells `unread` and gives the rest. */
export async function left(api: Api, run: number, name: string, { plans = false, planned = [], unread = (error) => { throw error; } }: { plans?: boolean; planned?: number[]; unread?: (error: unknown) => void } = {}): Promise<Store> {
  const store = Store.empty();
  const all = (await list(api, `/actions/runs/${run}/artifacts?per_page=100`)).filter((a) => own(a, run));
  // A job that began on another computer than its key names says so (only.ts): its pass isn't one for that key. A failure stays
  // one, as only a part of the job may have run there.
  const elsewhere = (id: string) => all.some((a) => new RegExp(`^passes-${name}-elsewhere-${id}-\\d+$`).test(a.name));
  const parts = all.filter((a) => new RegExp(`^passes-${name}-${plans ? `(?:${PLANS.join("|")})` : "\\d+"}$`).test(a.name));
  for (const part of planned) if (!parts.some((a) => a.name === `passes-${name}-${part}`)) throw new Error(`part ${part} left none`);
  for (const part of await Promise.all(parts.map((each) => content(api, each.id).then(Store.read).catch(unread)))) {
    if (!part) continue;
    store.merge(part);
    const moved = Object.entries(part.asked).filter(([id]) => elsewhere(id)).map(([, key]) => key);
    for (const [key, passed] of (await ended(api, run, part.asked).catch(unread)) ?? []) if (!passed || !moved.includes(key)) store.ended(key, passed, Date.now());
  }
  return store;
}

/** The file that is artifact `id`: uploaded as it is, so nothing is zipped whatever the address says. */
async function content(api: Api, id: number): Promise<Uint8Array> {
  const answer = await api(`/actions/artifacts/${id}/zip`);
  if (!answer.ok) throw new Error(`artifact ${id}: ${answer.status}`);
  return new Uint8Array(await answer.arrayBuffer());
}
