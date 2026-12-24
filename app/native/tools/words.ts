// Writes crates/ui/src/screens/panel/words.json: what today's app says of agents in every state, of what they wait for
// and of the models they run on, which the native app's own words are held against.
// Run from app/native: bun tools/words.ts
import { plugin } from "bun";
import { writeFileSync } from "node:fs";

// The words load after a first paint in the app; here there is none.
plugin({
  name: "no window",
  setup: (b) => {
    b.onResolve({ filter: /^\.\.\/ui$/ }, () => ({ path: "ui", namespace: "none" }));
    b.onLoad({ filter: /.*/, namespace: "none" }, () => ({ contents: "export const afterFirstPaint = async () => {};", loader: "ts" }));
  },
});
const desktop = "../../desktop/src";
const { loadStepWords } = await import(`${desktop}/renderer/src/stepWords`);
await loadStepWords();
const { describe } = await import(`${desktop}/renderer/screens/live/words`);
const w = await import(`${desktop}/renderer/screens/live/waits`);
const f = await import(`${desktop}/renderer/screens/live/format`);
const { ranName, wholeId } = await import(`${desktop}/shared/modelLabel`);
const { reviewModel, runModel } = await import(`${desktop}/shared/finished`);
const { workedFor } = await import(`${desktop}/shared/turnWords`);

const pull = "https://github.com/o/r/pull/";
const run = "https://github.com/o/r/actions/runs/7";
const quotes = ["pre-push checks (pid 12)", "waiting for the cloud deploy", "deploy of the site", "Merge of #4", "CI on the PR", "circuit", "bench of the start", "typecheck", "latest", "wait until the port opens", " waits on (PID 4) x ", ""];
const idle = [
  ...quotes.map((q) => `waiting on its Monitor "${q}"`),
  'waiting on its Monitors "the port", "the log" in its box', 'waiting on its Monitors "a", "b", "c"', "waiting on its Monitor", 'Waiting on its monitor "unit tests"',
  `waiting on wait_ci for ${pull}12`, `waiting on wait_ci for ${pull}12 (until it merges)`, `waiting on wait_ci for ${pull}12 (7 of 12 checks done)`, `waiting on wait_ci for ${pull}12 (0 of 0 checks done)`, `waiting on wait_ci for ${pull}12 (14 of 12 checks done)`,
  `waiting on wait_ci for ${run}`, `waiting on wait_ci for ${run}, ${run}1`, `waiting on wait_ci for ${pull}1 (until it merges), ${pull}2 (until it merges)`, `waiting on wait_ci for ${pull}1, ${pull}2 (3 of 4 checks done)`, `waiting on wait_ci for ${pull}1 (until it merges), ${pull}2, ${run}`,
  "waiting on wait_ci for 4 waits (3 merges, 1 on checks)", "waiting on wait_ci for 5 waits (2 runs, 1 merge, 2 on checks)", "waiting on wait_ci for 2 waits (2 runs)",
  "waiting on its lead's answer", "waiting on its lead's answer to its question", "its box is still up", "its box is still up for 5 min", "something else entirely", " waiting on its lead's answer", "", "  ",
];
const queued = [
  "machine devbox is offline", "machine a b is offline", "machine cap: 4 of 4 running on devbox (yours)", "machine cap: 04 of 4 running on my mac mini (x); hosted sandboxes are full: 2 of 2", "machine cap: 4 of 4 running on devbox (x); fleetd's computers are full: this team 3 of 3", "machine cap: 4 of 4 running on devbox",
  "fleetd's computers are full: 2 of 2", "hosted sandboxes are full: 2 of 2", "the workspace's agents run on fleetd's computers only, and they are full: 5 of 5", "runs on fleetd's computers, and they are full: 5 of 5",
  "the team's agents run on fleetd's computers only, and its working copy is on devbox: an admin picks where agents run", "the workspace's agents run on fleetd's computers only, and its working copy and any work it hasn't pushed are on devbox", "the team's agents run on fleetd's computers only, and it is full",
  "fleet cap: 10 of 10 running", "Max agents: 1 of 1 running", "Max agents: 3 of 3 running: more", "disk: no room for another agent on my box until it frees 3 GB", "disk: no room", "its working copy is on devbox", "machine cap reached and the fleet cap too", "in a hosted sandbox", "", "  ", "after two others",
];
const activities = [
  undefined, { kind: "command", text: "cargo test -p ui" }, { kind: "command", text: "cd x" }, { kind: "command", text: "cat src/a.rs" }, { kind: "edit", path: "src/a b.rs" }, { kind: "read", path: "/x/README.md" }, { kind: "read", pattern: "fn main" }, { kind: "read" },
  { kind: "tool", name: "message", server: "fleetd" }, { kind: "tool", name: "spawn_agent", server: "fleetd" }, { kind: "tool", name: "list_issues", server: "github", detail: "x" }, { kind: "tool", name: "Read" }, { kind: "web" }, { kind: "web", detail: "https://docs.example.com/a" }, { kind: "planning" }, { kind: "writing" }, { kind: "writing", words: 4 },
  { kind: "thinking" }, { kind: "compacting" }, { kind: "retrying", attempt: 2, of: 5, reason: "the provider is overloaded" }, { kind: "starting", text: "getting its files", step: "files" },
];
const since = "2026-01-01T00:00:00.000Z";
const lane = (status: string, over: object = {}) => ({ laneId: "a", title: "x", role: "implementer", status, ...over });
const pr = (number: number) => ({ number, state: "ci", url: `${pull}${String(number)}`, repo: "o/r" });
const lanes = [
  ...["queued", "starting", "working", "stalled", "idle", "done", "failed", "cancelled", "waiting", "parked"].flatMap((s) => [lane(s), lane(s, { statusReason: "a reason", waitingSince: since }), lane(s, { statusReason: " ", pr: pr(12) })]),
  ...idle.map((r) => lane("idle", { statusReason: r, waitingSince: since })),
  ...idle.slice(0, 20).map((r) => lane("idle", { statusReason: r, pr: pr(12) })),
  ...queued.map((r) => lane("queued", { statusReason: r })),
  ...activities.flatMap((a) => ["starting", "working"].map((s) => lane(s, a && { live: { laneId: "a", status: s, activity: { since, activity: a } } }))),
  ...[0, 1, 59, 60, 3599, 3600, 3660, 90_000].map((s) => lane("done", { startedAt: since, endedAt: new Date(Date.parse(since) + s * 1000).toISOString(), ...(s % 2 ? { pr: pr(9) } : {}) })),
];
const names = [undefined, "", "Opus 5.6", "kimi", "@abcdefgh/accounts/fireworks/models/kimi-k3", "accounts/fireworks/models/kimi-k3"];
const models = [
  undefined, "", "claude-opus-5-6", "claude-opus-4-7", "claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5-20251001", "claude-haiku-5-5", "claude-fable-5-2", "claude-3-5-sonnet-20241022", "claude-opus-5-6[1m]", "claude-next", "claude-mythos-5-2", "cyber/claude-opus-4-6", "gpt-6.3-astra", "openai/gpt-6.3-astra",
  "gemini-4-neon", "gemini-4-argon", "antigravity/gemini-4-hydrogen", "antigravity/claude-opus-4-6", "x/gemini-4-neon", "grok-4.7", "xai/grok-4.5", "grok-4.3", "grok-3", "@abcdefgh/accounts/fireworks/models/kimi-k3", "@abcdefgh/m", "@short/m", "/odd",
];
const levels = [undefined, "", "low", "medium", "high", "xhigh", "max", "odd"];
const none = (x: unknown) => x ?? null;
const rows = {
  lanes: lanes.flatMap((l) => [false, true].map((offline) => {
    const line = describe(l as never, offline);
    const waits = l.status === "idle" ? w.ciWaitsIn((l as { statusReason?: string }).statusReason) : [];
    return [l, offline, line.words, none(line.machine), line.tone, line.thinking, none(line.since), line.ownJob === true, none(w.waitWords(l as never, line)), waits.map((c: { url: string; pr?: number; kind: string; progress?: { done: number; total: number } }) => [c.url, none(c.pr), c.kind, none(c.progress?.done), none(c.progress?.total)])];
  })),
  merges: ["queued", "reviewing", "ready", "rebasing", "ci", "merging", "merged", undefined].flatMap((state) => [undefined, 0, 1, 2, 10, 11, 21, 111].map((position) => [none(state), none(position), w.mergeWords(3, state && { state, position }).words])),
  times: [0, 59_999, 60_000, 3_600_000, 3_660_000, 86_399_999, 86_400_000, 90_000_000, 1000, 59_000, 61_000, 3_599_000, -5].map((ms) => [ms, w.waitedWords(ms), f.fmtElapsed(ms), workedFor(ms)]),
  models: [...models.flatMap((m) => levels.map((l) => [m, "A name", l])), ...models.flatMap((m) => names.map((n) => [m, n, "high"]))].map(([model, modelName, effort]) => {
    const row = { model, modelName, effort, threadRef: {} };
    return [none(model), none(modelName), none(effort), runModel(row, ranName(modelName, model)), reviewModel(row), none(wholeId(model))];
  }),
};
const out = Object.entries(rows).map(([key, all]) => `"${key}":[\n${all.map((r) => JSON.stringify(r)).join(",\n")}\n]`);
writeFileSync("crates/ui/src/screens/panel/words.json", `{${out.join(",\n")}}\n`);
console.log(Object.entries(rows).map(([k, r]) => `${k} ${String(r.length)}`).join(", "));
