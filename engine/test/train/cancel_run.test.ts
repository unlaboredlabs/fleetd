// The train's cancel of a workflow run, as GitHub takes it: one that ended already counts as cancelled, and a refusal
// is an error. Against a small stand-in, no database.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Service } from "../../src/area.ts";
import { Conditional, Github, Tally } from "../../src/github/client.ts";
import { trainGithub } from "../../src/train/github.ts";
import { GithubUnavailable } from "../../src/train/host.ts";

const clock = { now: () => Date.UTC(2031, 4, 6, 7, 8, 9) };
const service = { clock } as unknown as Service;
const asked: string[] = [];
let status = 202;
let server: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      asked.push(`${request.method} ${new URL(request.url).pathname}`);
      return Response.json(status === 202 ? {} : { message: status === 409 ? "Cannot cancel a workflow run that is completed." : "Refused" }, { status });
    },
  });
});
afterAll(() => server.stop(true));
const github = trainGithub(async () => ({
  github: new Github({ api: server.url.origin, web: server.url.origin }, { clock, sleep: async () => {}, team: "t1", kept: new Conditional(), tally: new Tally(() => {}) }),
  auth: { bearer: "ghs_one" },
}));
const cancel = () => github.cancelRun(service, "t1", "acme/web", 51);

test("a run is cancelled by its id; GitHub's 409 for one that ended is done, a refusal or no answer is an error", async () => {
  expect(await cancel()).toBeUndefined();
  expect([...new Set(asked)]).toEqual(["POST /repos/acme/web/actions/runs/51/cancel"]);
  status = 409;
  expect(await cancel()).toBeUndefined();
  status = 403;
  await expect(cancel()).rejects.toThrow("Refused");
  status = 502;
  await expect(cancel()).rejects.toBeInstanceOf(GithubUnavailable);
});
