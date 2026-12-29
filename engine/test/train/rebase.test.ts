// A branch brought up to date with its base, as GitHub takes it, for a PR just opened: GitHub hasn't worked out yet
// whether it conflicts, and says so only as it refuses the update. Against a small stand-in, no database.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Service } from "../../src/area.ts";
import { Conditional, Github, Tally } from "../../src/github/client.ts";
import { trainGithub } from "../../src/train/github.ts";
import type { Pull } from "../../src/train/host.ts";

const clock = { now: () => Date.UTC(2031, 4, 6, 7, 8, 9) };
const service = { clock } as unknown as Service;
const [old, moved] = ["a".repeat(40), "b".repeat(40)];
let behind = 1;
let refusal: string | undefined;
let updates = 0;
let server: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      if (new URL(request.url).pathname !== "/graphql") return Response.json({ ahead_by: behind });
      updates++;
      if (refusal) return Response.json({ data: null, errors: [{ message: refusal }] });
      return Response.json({ data: { updatePullRequestBranch: { pullRequest: { headRefOid: moved } } } });
    },
  });
});
afterAll(() => server.stop(true));
const github = trainGithub(async () => ({
  github: new Github({ api: server.url.origin, web: server.url.origin }, { clock, sleep: async () => {}, team: "t1", kept: new Conditional(), tally: new Tally(() => {}) }),
  auth: { bearer: "ghs_one" },
}));
const pull = { number: 1, node_id: "PR_1", mergeable_state: "unknown", head: { sha: old }, base: { ref: "main" } } as unknown as Pull;

test("a PR GitHub hasn't worked out yet is brought up to date where it is behind, and a conflict is GitHub's own answer", async () => {
  expect(await github.rebase(service, "t1", "acme/web", pull)).toEqual({ kind: "rebased", sha: moved });
  refusal = "Cannot update PR branch due to conflicts";
  expect(await github.rebase(service, "t1", "acme/web", pull)).toEqual({ kind: "conflict" });
  const asked = updates;
  behind = 0;
  expect(await github.rebase(service, "t1", "acme/web", pull)).toEqual({ kind: "current" });
  expect(updates).toBe(asked);
});
