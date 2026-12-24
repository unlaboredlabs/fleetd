// Eight months of a small company's work, made up, for Factory's pictures and measures in this app and in today's
// alike: the orders, merges, CI runs and minutes go into a hub of their own in a folder of their own, and the hub's
// own code answers `metrics_get` from them, so both apps read figures that a real workspace could have.
//
//   bun app/native/qa/months.ts <file> [merges a day]
//   FLEETD_FIXTURE=<file> cargo run -p ui --example scenes -- --scene factory-week --snap week.png
import { readFileSync, writeFileSync } from "node:fs";
import type { ProjectRef } from "../../../fleetd/src/shared/contracts.ts";
import { setRequested } from "../../../fleetd/src/hub/leads/requested.ts";
import { LeadRecords } from "../../../fleetd/src/hub/leads/records.ts";
import { addIdentity, seeRepo, upsertMerge, upsertTouch } from "../../../fleetd/src/hub/metrics/store.ts";
import { metricsGet } from "../../../fleetd/src/hub/metrics/tools.ts";
import { store } from "../../../fleetd/src/hub/store/hub_store.ts";
import { caller, testHub } from "../../../fleetd/test/hub-helpers.ts";

const [out, perDay = "8"] = process.argv.slice(2);
if (out === undefined) throw new Error("bun app/native/qa/months.ts <file> [merges a day]");
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Twice 120 days: the longest range looked at here, and the one before it. */
const DAYS = 242;

const fixture = JSON.parse(readFileSync(new URL("../../desktop/fixtures/typical.json", import.meta.url), "utf8"));
const now = Date.parse(fixture.now);
const today = now - (now % DAY);
const projects = fixture.frames.find((f: { t: string }) => f.t === "snapshot").snapshot.projects as (ProjectRef & { title: string })[];
const bots = projects.map((p, i) => ({
  ref: { machineId: p.machineId, projectId: p.projectId },
  title: p.title,
  repo: i === 2 ? "git.acme.dev/acme/checkout" : `github.com/acme/${p.title}`,
  host: i === 2 ? "git" : "github",
  share: [0.55, 0.3, 0.15][i] ?? 0.1,
  pr: 100,
}));

// The same numbers at every run.
let seed = 20261019;
const rnd = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const between = (a: number, b: number) => a + rnd() * (b - a);
/** Mostly near `mid`, now and then many times it: how long work takes. */
const long = (mid: number) => Math.round(mid * Math.exp((rnd() + rnd() + rnd() - 1.5) * 1.5));
const one = <T>(list: readonly T[]): T => list[Math.floor(rnd() * list.length)]!;
const chance = (p: number) => rnd() < p;
const iso = (ms: number) => new Date(ms).toISOString();

const VERBS = ["Keep", "Show", "Fix", "Speed up", "Move", "Test", "Tidy", "Add", "Explain", "Retry"];
const THINGS = [
  "the basket after signing in", "receipt dates in the store's time zone", "tax lines on invoices", "webhooks that fail once",
  "the refund button on a paid order", "prices with four decimals", "search for orders by e-mail", "the checkout summary on small phones",
  "the monthly export", "the address form for Austria and Switzerland", "card payments that need a second step", "stock counts across two warehouses",
];
const PARTS = ["", ": the page", ": the tests", ": clean up after it"];

const { hub, done } = testHub(now);
const c = hub.db.conn;
const records = new LeadRecords(hub.db);
for (const machineId of new Set(bots.map((b) => b.ref.machineId))) {
  const here = bots.filter((b) => b.ref.machineId === machineId);
  store(hub).projectsUpsertMany(machineId, here.map((b) => ({
    ...b.ref, title: b.title, workspaceRoot: `/srv/${b.title}`, lastActivityAt: iso(now),
    threads: { failed: 0, idle: 0, running: 0, waiting: 0 },
  })) as never);
}
for (const b of bots) {
  seeRepo(c, b.repo, b.host);
  c.query("UPDATE metric_repos SET default_branch = 'main', last_ok_ms = ?1, backfilled_ms = ?2 WHERE repo = ?3").run(now - 4 * MIN, now - 300 * DAY, b.repo);
  c.query("INSERT INTO metric_project_repos (machine_id, project_id, repo, checked_ms) VALUES (?1, ?2, ?3, ?4)").run(b.ref.machineId, b.ref.projectId, b.repo, now);
}
addIdentity(c, "github:ada", "setup");

let n = 0;
type Kind = "chat.message" | "item.answered" | "order.submitted" | "host.review" | "app.use" | "session.call" | "steer";
const SRC: Record<Kind, string> = {
  "chat.message": "chat", "item.answered": "request", "order.submitted": "order", "host.review": "host",
  "app.use": "app", "session.call": "session", steer: "steer",
};
const act = (kind: Kind, atMs: number, b: (typeof bots)[number], more: { workstreamId?: string; prNumber?: number; endMs?: number; creditMs?: number; outside?: boolean } = {}) => {
  if (atMs >= now) return;
  upsertTouch(c, {
    src: SRC[kind], srcKey: `t${String(++n)}`, kind, atMs, creditMs: Math.round(between(0.2, 2.4) * MIN), ...b.ref, repo: b.repo,
    ...(kind === "host.review" ? { keyId: "github:ada" } : {}), estimated: kind === "host.review", outside: false, ...more,
  });
};

const JOBS = ["test", "typecheck", "lint", "build", "journeys", "site"];
const runs = (atMs: number, red: number) => Array.from({ length: 1 + red }, (_, i) => {
  const jobs = JOBS.slice(0, chance(0.3) ? 4 : 6).map((name, j) => {
    const end = i < red && j === 0 ? 1 : chance(0.02) ? 2 : 0;
    return [name, long([7, 1.4, 0.6, 3, 9, 1.1][j]! * MIN), end] as const;
  });
  const wallMs = Math.max(...jobs.map((j) => j[1])) + long(20_000);
  return {
    sha: `${String(atMs)}${String(i)}`, atMs: atMs - (red - i) * 25 * MIN, wallMs, riders: chance(0.3) ? 2 : 1, jobs,
    ...(chance(0.12) ? { waitMs: long(3 * MIN) } : {}),
  };
});

let change = 0;
c.exec("BEGIN");
for (let day = DAYS; day >= 0; day--) {
  const start = today - day * DAY;
  const weekend = [0, 6].includes(new Date(start).getUTCDay());
  // Slowly more, week by week, and little at weekends.
  const orders = Math.round((Number(perDay) / 1.6) * (weekend ? 0.2 : 1.15) * (1.15 - day / 400) * between(0.6, 1.4));
  for (let i = 0; i < orders; i++) {
    const pick = rnd();
    const b = bots.find((_, j) => pick < bots.slice(0, j + 1).reduce((s, x) => s + x.share, 0)) ?? bots[0]!;
    const asked = Math.round(start + between(7, 20) * HOUR);
    if (asked >= now) continue;
    const auto = chance(0.12);
    const title = auto ? "Nightly check of the dependencies" : `${one(VERBS)} ${one(THINGS)}`;
    const lead = !auto && chance(0.7);
    const { workstream } = records.workstreamCreate({
      projectRef: b.ref, title, text: title, clientRequestId: `made-up:${String(++n)}`,
      channel: auto ? "automation" : lead ? "lead" : "app", by: auto ? "automation:nightly" : "person:ada", at: iso(asked + (lead ? 4 * MIN : 0)),
      ...(auto ? { automationRevision: "r1" } : {}),
    } as never);
    const workstreamId = workstream.workstreamId;
    const stamped = lead && chance(0.85);
    if (stamped) setRequested(hub.db, workstream, { basis: "chat", atMs: asked });
    const basis = stamped ? "chat" : lead ? "opened" : "source";
    if (!auto) act(lead ? "chat.message" : "order.submitted", asked, b, { workstreamId });
    let last = asked + long(35 * MIN);
    for (const part of PARTS.slice(0, chance(0.12) ? 0 : chance(0.5) ? 1 : chance(0.7) ? 2 : 4)) {
      const opened = asked + long(70 * MIN);
      const passed = opened + long(28 * MIN);
      const red = chance(0.18) ? (chance(0.2) ? 2 : 1) : 0;
      const conflicts = chance(0.12) ? 1 : 0;
      const ci = long(16 * MIN) * (1 + red);
      const back = (red + conflicts) * long(24 * MIN);
      const queue = long(9 * MIN);
      const merge = long(MIN);
      const mergedMs = passed + ci + back + queue + merge;
      if (mergedMs >= now) continue;
      last = Math.max(last, mergedMs);
      const prNumber = ++b.pr;
      const changeId = `X${String(++change)}`;
      const byHand = b.host === "git" || chance(0.05);
      upsertMerge(c, {
        repo: b.repo, unitKey: `pr:${String(prNumber)}`, ...b.ref, prNumber, mergedMs, mergedSha: changeId.padStart(12, "0"),
        route: byHand ? "fleetd_by_hand" : "train", workstreamId, ...(byHand ? {} : { changeId }), requestedMs: asked, requestedBasis: basis,
        prCreatedMs: opened, firstPrMs: opened, reviewPassedMs: passed, authorKind: "fleetd", additions: long(90), deletions: long(35),
        title: `${title}${part}`, url: `https://${b.repo}/pull/${String(prNumber)}`, src: "train",
      });
      if (!byHand) {
        c.query(
          `INSERT INTO metric_pipeline (change_id, repo, pr_number, merged_ms, known, review_ms, back_ms, queue_ms, ci_ms, merge_ms,
             conflicts, red_ci, reviews, blocking, runs) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(changeId, b.repo, prNumber, mergedMs, passed - opened, back, queue, ci, merge, conflicts, red, 1 + red + conflicts, Math.floor(between(0, 2.4)), JSON.stringify(runs(passed + queue, red)));
      }
      if (b.host === "github" && chance(0.25)) act("host.review", Math.round(between(opened, mergedMs)), b, { workstreamId, prNumber, creditMs: Math.round(between(1, 9) * MIN) });
      if (chance(0.4)) act("item.answered", Math.round(between(opened, mergedMs)), b, { workstreamId, prNumber });
    }
    for (let k = Math.floor(between(0, 4)); k > 0; k--) act(chance(0.85) ? "chat.message" : "steer", Math.round(between(asked, last)), b, { workstreamId });
    // The last days' longest requests are still open; one in fourteen was stopped.
    const closed = last + long(6 * MIN);
    if (closed < now && !(day < 6 && chance(0.12))) records.workstreamPut({ ...workstream, state: chance(0.07) ? "stopped" : "done", updatedAt: iso(closed) } as never);
  }
  if (weekend) continue;
  for (let k = 0; k < 3; k++) {
    const at = Math.round(start + between(8, 18) * HOUR);
    act("app.use", at, bots[0]!, { endMs: at + Math.round(between(3, 22) * MIN), creditMs: 0 });
  }
  if (chance(0.35)) act("session.call", Math.round(start + 11 * HOUR), one(bots), { creditMs: Math.round(between(1, 4) * MIN) });
  // Merges without fleetd: someone's own, and straight to the branch.
  for (let k = chance(0.5) ? 1 : 0; k > 0; k--) {
    const b = bots[0]!;
    const mergedMs = Math.round(start + between(9, 19) * HOUR);
    if (mergedMs >= now) continue;
    const direct = chance(0.35);
    const prNumber = ++b.pr;
    upsertMerge(c, {
      repo: b.repo, unitKey: direct ? `sha:${String(mergedMs)}` : `pr:${String(prNumber)}`, ...b.ref, ...(direct ? {} : { prNumber, prCreatedMs: mergedMs - long(5 * HOUR) }),
      mergedMs, mergedSha: String(mergedMs).slice(-12), route: direct ? "direct" : "outside", authorKind: "person", additions: long(20), deletions: long(8),
      title: `${one(VERBS)} ${one(THINGS)}`, src: "github",
    });
    if (!direct) act("host.review", mergedMs - 10 * MIN, b, { prNumber, outside: true, creditMs: 4 * MIN });
  }
  if (chance(0.15)) {
    const b = bots[0]!;
    upsertMerge(c, { repo: b.repo, unitKey: `skip:${String(start)}`, ...b.ref, mergedMs: start + 12 * HOUR, route: "skipped", skipWhy: "bot", authorKind: "bot", title: "Bump a dependency", src: "github" });
  }
}
c.exec("COMMIT");

const calls: unknown[] = fixture.calls.filter((call: { tool: string }) => call.tool !== "metrics_get");
let whole: unknown;
const size: Record<string, string> = {};
for (const days of [7, 30, 90, 120]) {
  for (const ref of [undefined, ...bots.map((b) => b.ref)]) {
    if (days === 120 && ref) continue;
    for (const compare of [true, false]) {
      const input = { since: iso(today - (days - 1) * DAY), compare, ...(ref && { projectRef: ref }) };
      const from = performance.now();
      const output = await metricsGet(hub, caller("admin", true), { ...input, tz: "UTC" } as never);
      // Named last, the answer to every bot's range would be the answer to one bot's too.
      calls.splice(ref ? 0 : calls.length, 0, { tool: "metrics_get", input, outcome: { ok: true, output } });
      if (days === 7 && compare && !ref) whole = output;
      if (!ref) size[`${String(days)} days${compare ? ", compared" : ""}`] = `${String(output.merges.length)} merges, ${String(Math.round(JSON.stringify(output).length / 1024))} KB, ${String(Math.round(performance.now() - from))} ms`;
    }
  }
}
calls.push({ tool: "metrics_get", outcome: { ok: true, output: whole } });
done();
fixture.name = "months";
fixture.note = "Eight months of made-up work";
fixture.calls = calls;
writeFileSync(out, JSON.stringify(fixture));
console.log(size);
process.exit(0);
