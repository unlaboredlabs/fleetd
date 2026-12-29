import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { Change, PrGetOutput, PrListOutput } from "fleetd/contracts";
import { githubArea } from "../../src/github/area.ts";
import type { Sealing } from "../../src/github/sealing.ts";
import { open, seal } from "../../src/vault/team_keys.ts";
import type { Instance } from "../../src/instance.ts";
import { area as people } from "../../src/people/area.ts";
import { area as tasks } from "../../src/tasks/area.ts";
import { area as train } from "../../src/train/area.ts";
import { database, instance, mcpClient, project, type TestDb, team, stopWith } from "../harness.ts";
import { bound, type StandIn, standIn, githubPerson } from "./standin.ts";

const now = Date.UTC(2031, 6, 6, 7, 8, 9);
const clock = { now: () => now };
const sealing: Sealing = { seal, open };
const REPO = "acme/inventory";
const MERGED = "4".repeat(40);
const STALE = "5".repeat(40);
const H24 = "8".repeat(40);
const H25 = "a".repeat(40);
const url = (n: number) => `https://github.com/${REPO}/pull/${n}`;

type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let gh: StandIn;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let owner: Client;
let m1: Awaited<ReturnType<typeof project>>;

const pulls: Record<number, Record<string, unknown>> = {
  24: { state: "CLOSED", headRefOid: H24, mergedAt: null, closedAt: "2031-07-05T13:00:00Z", reviewDecision: null, mergeCommit: { oid: STALE }, reviews: [] },
  25: { state: "CLOSED", headRefOid: H25, mergedAt: null, closedAt: "2031-07-05T14:00:00Z", reviewDecision: null, mergeCommit: null, reviews: [] },
};

function pull(n: number) {
  const { reviews: _, mergeCommit: __, ...p } = pulls[n]!;
  return { number: n, title: `Inventory ${n}`, isDraft: false, author: { login: "ada" }, headRefName: `fleetd/T${n * 10}-inventory`, createdAt: "2031-07-01T00:00:00Z", updatedAt: `2031-07-05T${n - 10}:00:00Z`, url: url(n), ...p };
}

function graphql(query: string, variables: Record<string, unknown>): unknown {
  if (variables.name !== "inventory") return undefined;
  if (query.includes("pullRequest(number")) {
    const n = Number(variables.number);
    const p = pulls[n];
    if (!p) return { data: { repository: { pullRequest: null } } };
    return { data: { repository: { pullRequest: { ...pull(n), body: "Why", baseRefName: "main", additions: 4, deletions: 2, changedFiles: 1, mergeCommit: p.mergeCommit, commits: { nodes: [] }, reviews: { nodes: p.reviews } } } } };
  }
  const closed = query.includes("CLOSED");
  const nodes = Object.keys(pulls)
    .map(Number)
    .filter((n) => (pulls[n]!.state === "OPEN") !== closed)
    .map((n) => ({ ...pull(n), commits: { nodes: [] } }));
  return { data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } };
}

async function asTeam<T>(teamId: string, work: (tx: Bun.TransactionSQL) => Promise<T>): Promise<T> {
  return await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${teamId}, true)`;
    return await work(tx);
  });
}

const person = async (teamId: string, teamName: string, personId: string): Promise<Client> => (await githubPerson(db, [one.httpPort, two.httpPort], teamId, teamName, personId, { createdMs: now })).client;

function changeOf(n: number, head: string, state: Change["state"], extra: Partial<Change> = {}): Change {
  return {
    changeId: `X${n}`,
    repo: REPO,
    prNumber: n,
    prUrl: url(n),
    branch: `fleetd/T${n * 10}-inventory`,
    headSha: head,
    patchId: `patch${n}`,
    taskId: `T${n * 10}`,
    projectRef: m1.projectRef,
    workstreamId: m1.workstreamId,
    state,
    reviews: [],
    createdAt: "2031-07-01T00:00:00.000Z",
    updatedAt: "2031-07-05T12:00:00.000Z",
    ...extra,
  };
}

beforeAll(async () => {
  db = await database();
  gh = standIn();
  gh.graphql = graphql;
  const areas = [githubArea({ endpoints: { api: gh.url, web: gh.url }, sealing, sleep: async () => {}, app: gh.app }), people, tasks, train];
  [a, b] = [await team(db, "a"), await team(db, "b")];
  one = await instance(db, "one", { clock, areas });
  two = await instance(db, "two", { clock, areas });
  owner = await person(a, "a", "p_aaaaaaaa");
  m1 = await project(db, a, "m1", "p1", "Count the stock");
  gh.installs = [{ id: 11, account: "acme", all: true, repos: [REPO] }];
  await bound(db.admin, a, { id: 11, account: "acme" });
  await asTeam(a, async (tx) => {
    await tx`insert into trains (repo, machine_id, project_id, watch_since_ms) values (${REPO}, 'm1', 'p1', 0)`;
  });
});
afterAll(() => stopWith(() => gh.stop(), db, one, two));

const get = (n: number) => owner.call<PrGetOutput>("pr_get", { repo: REPO, number: n });
const listed = async () => (await owner.call<PrListOutput>("pr_list", { projectRef: m1.projectRef })).prs;

test("a batch landing older than the project's newest Changes still shows merged, over a later refusal of the same head", async () => {
  await asTeam(a, async (tx) => {
    const landed = changeOf(24, H24, "merged", { mergedSha: MERGED, updatedAt: "2031-07-05T13:00:00.000Z" });
    await tx`insert into changes (repo, pr_number, state, machine_id, project_id, train_order, data) values (${REPO}, 24, 'merged', 'm1', 'p1', 0, ${landed}::jsonb)`;
    // Two hundred later landings, long closed, push it out of the project's newest Changes.
    for (let i = 0; i < 200; i++) {
      const filler = changeOf(1000 + i, "9".repeat(40), "merged", { mergedSha: "9".repeat(40), updatedAt: "2030-01-01T00:00:00.000Z" });
      await tx`insert into changes (repo, pr_number, state, machine_id, project_id, train_order, data) values (${REPO}, ${1000 + i}, 'merged', 'm1', 'p1', 0, ${filler}::jsonb)`;
    }
    // Then the same head refused again, as a batch's later member can be.
    const refused = changeOf(24, H24, "refused", { changeId: "X1300" });
    await tx`insert into changes (repo, pr_number, state, machine_id, project_id, train_order, data) values (${REPO}, 24, 'refused', 'm1', 'p1', 0, ${refused}::jsonb)`;
  });
  try {
    const listedPrs = (await owner.call<PrListOutput>("pr_list", { projectRef: m1.projectRef, closedSince: "2031-07-01T00:00:00Z" })).prs;
    expect(listedPrs.find((p) => p.number === 24)?.state).toBe("merged");
    const out = await get(24);
    expect(out.pr.state).toBe("merged");
    expect(out.links.mergeCommit).toBe(`https://github.com/${REPO}/commit/${MERGED}`);
  } finally {
    await asTeam(a, (tx) => tx`delete from changes where pr_number = 24 or pr_number >= 1000`);
  }
});

test("a landing by another of the team's bots shows the PR merged, and nothing of that bot's work; another team's doesn't", async () => {
  const theirs = changeOf(25, H25, "merged", { changeId: "X1400", taskId: "T999", branch: "fleetd/T999-secret", mergedSha: MERGED, projectRef: { machineId: "m1", projectId: "p2" }, workstreamId: "W999" });
  await asTeam(a, (tx) => tx`insert into changes (repo, pr_number, state, machine_id, project_id, train_order, data) values (${REPO}, 25, 'merged', 'm1', 'p2', 0, ${theirs}::jsonb)`);
  try {
    const row = (await listed()).find((p) => p.number === 25)!;
    expect(row.state).toBe("merged");
    expect(row.title).toBe("Inventory 25");
    expect(JSON.stringify(row)).not.toContain("T999");
    expect(JSON.stringify(row)).not.toContain("W999");
  } finally {
    await asTeam(a, (tx) => tx`delete from changes where pr_number = 25`);
  }
  // The same repo, number and head landed by another team is no evidence for this one.
  const elsewhere = changeOf(25, H25, "merged", { changeId: "X1400", mergedSha: MERGED });
  await asTeam(b, (tx) => tx`insert into changes (repo, pr_number, state, machine_id, project_id, train_order, data) values (${REPO}, 25, 'merged', 'm1', 'p1', 0, ${elsewhere}::jsonb)`);
  try {
    expect((await listed()).find((p) => p.number === 25)?.state).toBe("closed");
  } finally {
    await asTeam(b, (tx) => tx`delete from changes where pr_number = 25`);
  }
});
