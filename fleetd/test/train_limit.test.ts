// GitHub's API rate limit (W631): on 2026-11-12 the hub's App installation used its hourly budget up, and the train
// refused fresh PRs with "Check the URL" on GitHub's 403 "API rate limit exceeded for installation ID …". A used-up
// limit is waited out until the reset GitHub names: nothing is refused, failed or dropped for it, and the wait shows on
// the Change's state line. GETs ask again with their ETag, so an unchanged answer (304) costs no call; under a tenth
// of the budget left, the hub warns once and polls less often until the reset.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { limitNote } from "../src/hub/train/budget.ts";
import type { GhOut, GhRunner } from "../src/hub/train/gh.ts";
import { type FakeGh, Kit, REPO } from "./train_kit.ts";

setDefaultTimeout(30_000);
let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});

const MINUTE = 60_000;
const LIMITED = "API rate limit exceeded for installation ID 176109973. If you reach out to GitHub Support for help, please include the request ID EDCA:239380:A2E4DE9:F514A0E:6AF575BC";

/**
 * GitHub as the hub's `gh api -i` sees it, around the fake: each answer with its status line, an ETag and the budget's
 * `x-ratelimit-*`; a GET carrying the ETag of an unchanged answer gets a 304, which GitHub doesn't count. Once `trip`
 * matches a call, every call is refused with the primary limit's 403 for `limitMs`, until its reset.
 */
class StandIn implements GhRunner {
  /** The calls GitHub counted against the budget, each its method and path. */
  readonly billed: string[] = [];
  /** The 304s, each its path: asked again, unchanged, not counted. */
  readonly free: string[] = [];
  /** The calls refused for the limit. */
  refused = 0;
  limit = 5000;
  remaining = 5000;
  resetMs: number;
  limitedUntil?: number;
  trip?: (args: string[]) => boolean;
  limitMs = 5 * MINUTE;

  constructor(
    readonly base: GhRunner,
    readonly now: () => number,
  ) {
    this.resetMs = now() + 60 * MINUTE;
  }

  private head(status: number, text: string, etag?: string): string {
    const lines = [
      `HTTP/2.0 ${status} ${status === 200 ? "OK" : status === 304 ? "Not Modified" : "Forbidden"}`,
      ...(etag !== undefined ? [`Etag: ${etag}`] : []),
      `X-Ratelimit-Limit: ${this.limit}`,
      `X-Ratelimit-Remaining: ${this.remaining}`,
      `X-Ratelimit-Reset: ${Math.floor((this.limitedUntil ?? this.resetMs) / 1000)}`,
      "X-Ratelimit-Resource: core",
    ];
    return `${lines.join("\r\n")}\r\n\r\n${text}`;
  }

  async run(args: string[]): Promise<GhOut> {
    const now = this.now();
    if (this.trip?.(args)) {
      this.trip = undefined;
      this.limitedUntil = now + this.limitMs;
    }
    if (this.limitedUntil !== undefined && now < this.limitedUntil) {
      this.refused++;
      if (args[0] !== "api") return { exitCode: 1, stdout: "", stderr: `GraphQL: ${LIMITED}\n` };
      this.remaining = 0;
      return { exitCode: 1, stdout: this.head(403, JSON.stringify({ message: LIMITED })), stderr: `gh: ${LIMITED} (HTTP 403)\n` };
    }
    if (this.limitedUntil !== undefined) {
      this.limitedUntil = undefined;
      this.remaining = this.limit;
    }
    const out = await this.base.run(args);
    const method = args[args.indexOf("-X") + 1] ?? "GET";
    const path = args.find((a) => a.startsWith("repos/") || a === "graphql") ?? args.slice(0, 2).join(" ");
    if (args[0] !== "api") {
      this.billed.push(`${args[0]} ${args[1]}`);
      return out;
    }
    const etag = `"${Bun.hash(out.stdout).toString(16)}"`;
    const asked = args.find((a) => a.startsWith("If-None-Match: "))?.slice("If-None-Match: ".length);
    if (out.exitCode === 0 && method === "GET" && asked === etag) {
      this.free.push(`${method} ${path.split("?")[0]}`);
      return { exitCode: 1, stdout: this.head(304, "", etag), stderr: "gh: HTTP 304\n" };
    }
    this.billed.push(`${method} ${path.split("?")[0]}`);
    this.remaining = Math.max(this.remaining - 1, 0);
    const status = out.exitCode === 0 ? 200 : Number(/HTTP (\d{3})/.exec(out.stderr)?.[1] ?? 500);
    return { ...out, stdout: this.head(status, out.stdout, out.exitCode === 0 ? etag : undefined) };
  }
}

function limitKit(): { k: Kit; gh: StandIn; lines: string[] } {
  const lines: string[] = [];
  let k: Kit | undefined;
  let gh: StandIn | undefined;
  k = new Kit(
    {
      // Each wait moves the clock; a long one (the limit's) notes the state lines it waited with.
      sleep: async (ms) => {
        if (ms >= MINUTE) for (const c of k!.train.records.list({ limit: 50 })) if (c.lastError !== undefined) lines.push(c.lastError);
        k!.clock.ms += ms;
        await Bun.sleep(0);
      },
    },
    (fake: FakeGh, now) => (gh = new StandIn(fake, now)),
  );
  kits.push(k);
  return { k, gh: gh!, lines };
}

test("a merge GitHub refuses for the limit puts the PR back in line, not failed, and it merges after the reset", async () => {
  const { k, gh } = limitKit();
  k.pr(7, "fleetd/T7-pricing", { "pricing.md": "pricing\n" });
  await k.enqueue(7);
  gh.trip = (args) => args.some((a) => a.endsWith("/pulls/7/merge"));
  for (let i = 0; i < 3 && k.change(7).state !== "ready"; i++) await k.train.step(REPO);
  for (let i = 0; i < 3 && gh.limitedUntil === undefined; i++) await k.train.step(REPO);
  const back = k.change(7);
  expect(back.state).toBe("ready");
  expect(back.lastError).toBe(limitNote(k.train.github.limitedUntil(REPO)!));
  expect(k.host.sends).toEqual([]);
  // A pass before the reset takes nothing; the one after it merges.
  k.clock.ms = gh.limitedUntil!;
  await k.settle();
  expect(k.change(7).state).toBe("merged");
  expect(k.gh.log.filter((l) => l.startsWith("merge "))).toEqual(["merge #7"]);
});

test.each(["acme/storefront", "Acme/Storefront"])("a finished writer's PR counts as on its way in from its result until the train has it, the wait for a reset included: %s", async (reported) => {
  const { k, gh } = limitKit();
  k.pr(6, "fleetd/T6-first", { "first.md": "first\n" });
  await k.enqueue(6);
  const url = k.pr(7, "fleetd/T7-pricing", { "pricing.md": "pricing\n" }).replace("acme/storefront", reported);
  k.host.tasks.get("T7")!.prUrl = url;
  expect(k.train.entering(url)).toBe(false);
  gh.trip = (args) => args.some((a) => a.endsWith("/pulls/7"));
  const reading = k.train.onTaskPr("T7");
  expect(k.train.entering(url)).toBe(true);
  await reading;
  expect(k.train.records.list({ limit: 50 }).map((c) => c.prNumber)).toEqual([6]);
  expect(k.train.entering(url)).toBe(true);
  k.clock.ms = gh.limitedUntil!;
  await k.settle();
  expect(k.change(7).state).toBe("merged");
  expect(k.train.entering(url)).toBe(false);
});

test("an unchanged failed job costs one conditional read beside the PR", async () => {
  const { k, gh } = limitKit();
  k.pr(7, "fleetd/retry", { "a.md": "a\n" });
  k.gh.runs = () => [{ id: 1, name: "test", status: "completed", conclusion: "failure" }];
  await k.enqueue(7);
  await k.settle();
  const { state, headSha } = k.change(7);
  expect(state).toBe("ci_failed");
  await k.train.refresh(REPO); // Read the PR once after the train removed its label.
  gh.billed.length = gh.free.length = 0;
  await k.train.refresh(REPO);
  expect(gh.billed).toEqual([]);
  expect(gh.free).toEqual([`GET repos/${REPO}/pulls/7`, `GET repos/${REPO}/commits/${headSha}/check-runs`]);
});
