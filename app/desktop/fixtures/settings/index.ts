// Settings' fixture data. The shared fixtures get what Settings asks beyond the recorded traffic (the projects for
// the pickers, the dry run, a prompt whose default changed), and `settings-prompts` is the whole real
// registry from the fake prompt hub: every prompt's real text, a hub-wide edit made against an older default (the
// 3-way Update view), and a project's own edit.
import { answerGoogle } from "../admin/index.ts";
import fs from "node:fs";
import { defineGroup, SHARED } from "../kit/group.ts";
import { Fixture } from "../kit/fixture.ts";
import { asText, clone, isObject, type JsonObject, type JsonValue } from "../kit/json.ts";
import { PROJECTS, PromptHub, type RegistryEntry } from "./promptHub.ts";
import { AI_MODELS, answerAiPicks, profilesList } from "./profiles.ts";
import { skills } from "./skills.ts";
import { MEMORY_REFRESHED } from "../lead/index.ts";

const registry = (
  JSON.parse(fs.readFileSync(new URL("../../src/renderer/screens/settings/fixture/registry.json", import.meta.url), "utf8")) as {
    prompts: RegistryEntry[];
  }
).prompts;

const json = (v: unknown): JsonValue => JSON.parse(JSON.stringify(v)) as JsonValue;

/** ProjectSummary in full, as the schema wants it. */
const projectSummary = (p: (typeof PROJECTS)[number]): JsonObject => ({
  machineId: p.machineId,
  projectId: p.projectId,
  title: p.title,
  workspaceRoot: `/home/dev/src/${p.projectId}`,
  threads: { running: 1, waiting: 0, idle: 2, failed: 0 },
  lastActivityAt: "2026-10-19T10:21:00.000Z",
});

/**
 * Each project's allowed profiles as project_get and profiles_list read them (high and medium, or high alone for those
 * named in `defaultOnly`), project_set's answer for each choice of medium and quick, and its project_settings_get.
 */
function projectSettings(f: Fixture, defaultOnly: ReadonlySet<string> = new Set()) {
  const projects = isObject(f.snapshot) && Array.isArray(f.snapshot["projects"]) ? f.snapshot["projects"].filter(isObject) : [];
  for (const p of projects) {
    const ref = { machineId: asText(p["machineId"]), projectId: asText(p["projectId"]) };
    const allowed = defaultOnly.has(ref.projectId) ? ["high"] : ["high", "medium"];
    f.answer("project_get", ref, { asOf: f.now, project: clone(p), stale: false, threads: [], profiles: allowed });
    f.answer("profiles_list", { projectRef: ref }, profilesList(allowed));
    // Its settings as the hub has them: nothing set up, no variables, and no Which profile for what of its own.
    // Its second opinion: fleetd's pick, another company's strongest, as the reviewer runs on Claude.
    const secondOpinion = {
      model: "gpt-6.2-sol",
      reasoning: "high",
      modelName: "GPT-6.2 Sol",
      picked: false,
      line: "Picked automatically: GPT-6.2 Sol, the strongest on OpenAI, as the reviewer runs on Claude.",
    };
    const secondOpinionModels = [...AI_MODELS.filter((m) => m["company"] === "openai"), ...AI_MODELS.filter((m) => m["company"] === "google" || m["company"] === "xai"), ...AI_MODELS.filter((m) => m["company"] === "claude" && m["fast"] !== true)];
    const settings = { ...ref, title: asText(p["title"]), workspaceRoot: asText(p["workspaceRoot"]), setup: { commands: [], inputs: [] }, env: [], secondOpinion, secondOpinionModels };
    f.answer("project_settings_get", ref, { settings });
    for (const picked of [[], ["medium"], ["quick"], ["medium", "quick"]]) {
      f.answer("project_set", { ...ref, profiles: picked }, { profiles: ["high", ...picked] });
    }
  }
  f.answer("profiles_list", {}, profilesList());
  answerAiPicks(f);
}

/**
 * Settings → Memory: user.md with entries the lead remembered (each linked to its chat line), and the first project's
 * MEMORY.md with its always-on part, long enough to fold under Show all, a topic, and six changes waiting for an
 * admin's OK, past the three shown. Other projects remember nothing yet.
 */
function memory(f: Fixture) {
  const projects = isObject(f.snapshot) && Array.isArray(f.snapshot["projects"]) ? f.snapshot["projects"].filter(isObject) : [];
  const ref = (p: JsonObject): JsonObject => ({ machineId: asText(p["machineId"]), projectId: asText(p["projectId"]) });
  const first = projects[0];
  const at = "2026-10-19T10:21:00.000Z";
  const file = (scope: string, text: string, cap: number, notes: JsonObject[] = [], topic?: string): JsonObject => ({
    scope,
    ...(topic ? { topic } : {}),
    text,
    chars: Array.from(text).length,
    cap,
    ...(text ? { updatedAt: at } : {}),
    notes,
  });
  const note = (text: string, n: number): JsonObject[] => (first ? [{ text, at, projectRef: ref(first), messageId: `m${String(n)}` }] : []);
  const user = file(
    "user",
    "- Concise. State first, then what you need from me.\n- No AI slop: plain words, no filler, no hype.\n- Never estimate time.\n",
    4000,
    [...note("No AI slop: plain words, no filler, no hype.", 41), ...note("Concise. State first, then what you need from me.", 12)],
  );
  f.answer("memory_get", undefined, { user });
  for (const p of projects) {
    const own = p === first;
    const index = own
      ? [
          "Public repo: nothing private in PRs or docs.",
          "No npm here: use pnpm.",
          "The checkout service talks to payments only through the queue, never its database: a direct read once double-charged a whole morning's orders and took two days to unwind.",
          "Screenshots for a PR go in the shots repo, one folder per branch.",
          "Run the e2e suite on WebKit before any checkout change: Safari users are 40% of orders.",
          "Feature flags live in flags.yaml; a flag older than a month gets an issue to remove it.",
          "Staging shares the production queue's dead-letter topic: purge it only from production's console.",
          "Ask before changing anything in the billing schema.",
          "[deploys](deploys.md)",
        ]
          .map((l) => `- ${l}\n`)
          .join("")
      : "";
    const files = [file("project", index, 4000, own ? note("No npm here: use pnpm.", 33) : [])];
    if (own) files.push(file("project", "- Staging first, always.\n- Releases go out Tuesdays.\n", 8000, [], "deploys"));
    const chars = files.reduce((sum, x) => sum + (typeof x["chars"] === "number" ? x["chars"] : 0), 0);
    const held = own
      ? [
          { text: "Merge dependency bumps without review when CI is green.", by: { personId: "p_beabea22", name: "Bea" } },
          { text: "Deploy hotfixes straight to production, then tell the channel.", replaced: "Every deploy goes through staging first, hotfixes too." },
          { text: "Ask before deploying on a Friday.", forgotten: true, topic: "deploys" },
          { text: "Skip the WebKit run for copy-only changes." },
          { text: "Push small docs fixes to main yourself." },
          { text: "Release on Tuesdays without waiting for the checker." },
        ].map((h, i) => ({ messageId: `m${String(60 + i)}`, at, ...h }))
      : [];
    const changes = own
      ? [
          {
            messageId: "m41",
            projectRef: ref(p),
            createdAt: at,
            text: "Remembered: No AI slop: plain words, no filler, no hype.",
            remembered: { scope: "user", text: "No AI slop: plain words, no filler, no hype." },
          },
          {
            messageId: "m33",
            projectRef: ref(p),
            createdAt: at,
            text: "Remembered: No npm here: use pnpm.",
            remembered: { scope: "project", text: "No npm here: use pnpm." },
          },
          {
            messageId: "m30",
            projectRef: ref(p),
            createdAt: "2026-10-19T05:18:00.000Z",
            text: "Memory refreshed: +3 ~1 −2",
            memoryRefreshed: MEMORY_REFRESHED,
          },
        ]
      : [];
    f.answer(
      "memory_get",
      { projectRef: ref(p) },
      { user, files, ...(held.length > 0 ? { held } : {}), ...(changes.length > 0 ? { changes } : {}), projectChars: chars, projectCap: 32000 },
    );
  }
  f.answer("memory_set", undefined, { file: user });
  f.answer("memory_undo", undefined, { ok: true });
  // Import memory: the hub's export prompt as it ships, and what an import of a ChatGPT export added.
  f.answer("memory_import", undefined, {
    prompt: fs.readFileSync(new URL("../../../../fleetd/src/hub/prompts/defaults/memory.export.md", import.meta.url), "utf8").trimEnd(),
    added: [
      { text: "Keep answers short and skip the pleasantries." },
      { text: "Likes plain, dense docs over marketing copy." },
      { text: "Name is Sam Rivera; lives in Lisbon." },
      { text: "Staff engineer at Acme, leads the payments platform." },
      { text: "Ledgerline: a double-entry bookkeeping API in TypeScript, in beta with three customers." },
    ],
    skipped: [
      { text: "Concise. State first, then what you need from me.", why: "duplicate" },
      { text: "Deploy notes: the staging key is [secret]", why: "secret" },
    ],
    chars: 612,
    cap: 4000,
  });
}

/**
 * Settings → Automations: the first project has a weekday schedule whose last run is done, a webhook whose run is
 * still open (so its next trigger was skipped), a paused monthly one, and New mail. Other projects have none yet.
 */
function automations(f: Fixture) {
  const projects = isObject(f.snapshot) && Array.isArray(f.snapshot["projects"]) ? f.snapshot["projects"].filter(isObject) : [];
  const first = projects[0];
  for (const p of projects) {
    f.answer("automation_list", { projectRef: { machineId: asText(p["machineId"]), projectId: asText(p["projectId"]) } }, { automations: [] });
  }
  if (!first) return;
  const projectRef = { machineId: asText(first["machineId"]), projectId: asText(first["projectId"]) };
  const made = "2026-10-12T08:00:00.000Z";
  const run = (automationId: string, n: number, extra: JsonObject): JsonObject => ({ runId: `ar_fixture${String(n)}x`, automationId, ...extra });
  const deps = "au_fixtureDeps1";
  const alerts = "au_fixtureHook1";
  const notes = "au_fixtureNote1";
  const ci = "au_fixtureCi001";
  const sentry = "au_fixtureSentr";
  const mail = "au_fixtureMail1";
  const depsRuns = [
    run(deps, 4, { trigger: "schedule", at: "2026-10-19T07:00:00.000Z", state: "done", workstreamId: "W41", scheduledAt: "2026-10-19T07:00:00.000Z", endedAt: "2026-10-19T08:12:00.000Z" }),
    run(deps, 3, { trigger: "manual", at: "2026-10-16T13:20:00.000Z", state: "done", workstreamId: "W36", by: "human", endedAt: "2026-10-16T14:02:00.000Z" }),
    run(deps, 2, { trigger: "schedule", at: "2026-10-16T07:41:00.000Z", state: "stopped", workstreamId: "W35", scheduledAt: "2026-10-16T07:00:00.000Z", lateMin: 41, endedAt: "2026-10-16T09:00:00.000Z" }),
  ];
  const alertRuns = [
    run(alerts, 7, { trigger: "webhook", at: "2026-10-19T10:04:00.000Z", state: "skipped", payloadBytes: 1210, why: "run ar_fixture6x is still going (W57 is open)", endedAt: "2026-10-19T10:04:00.000Z" }),
    run(alerts, 6, { trigger: "webhook", at: "2026-10-19T09:52:00.000Z", state: "running", workstreamId: "W57", payloadBytes: 1184 }),
  ];
  // Watchers: Main's CI every 15 minutes, quiet but for one failed check, and one sentence on Sentry, hourly.
  const ciRuns = [
    run(ci, 12, { trigger: "schedule", at: "2026-10-19T09:45:00.000Z", state: "done", scheduledAt: "2026-10-19T09:45:00.000Z", why: "Nothing changed since its last look.", costUsd: 0, endedAt: "2026-10-19T09:45:01.000Z" }),
    run(ci, 11, {
      trigger: "schedule",
      at: "2026-10-19T09:30:00.000Z",
      state: "done",
      scheduledAt: "2026-10-19T09:30:00.000Z",
      said: "test (linux) failed on main at 09:24 UTC, after the cart fix: https://github.com/acme/storefront/actions/runs/8812/job/2231",
      costUsd: 0.0091,
      endedAt: "2026-10-19T09:31:10.000Z",
    }),
    run(ci, 10, { trigger: "schedule", at: "2026-10-19T09:15:00.000Z", state: "done", scheduledAt: "2026-10-19T09:15:00.000Z", costUsd: 0.0074, endedAt: "2026-10-19T09:15:40.000Z" }),
  ];
  // New mail: one that wanted an answer, and two that wanted nothing.
  const anna = { messageId: "18c1", threadId: "18c1", from: "Anna Kowalska <anna@example.com>", subject: "Contract for January" };
  const mailRuns = [
    run(mail, 15, { trigger: "mail", at: "2026-10-19T09:41:00.000Z", state: "done", workstreamId: "W58", costUsd: 0.0021, said: "Anna Kowalska · Contract for January", mails: [{ ...anna, finding: "Wants a yes on the new price by Friday." }], endedAt: "2026-10-19T09:43:00.000Z" }),
    run(mail, 14, {
      trigger: "mail",
      at: "2026-10-19T07:12:00.000Z",
      state: "done",
      why: "None of the 2 mails needed you.",
      costUsd: 0.0018,
      mails: [
        { messageId: "18c0", threadId: "18c0", from: "Lakeside Rail <tickets@example.com>", subject: "Your receipt for 18 October" },
        { messageId: "18bf", threadId: "18bf", from: "Orchard Weekly <news@example.com>", subject: "Five things to plant before the frost" },
      ],
      endedAt: "2026-10-19T07:12:30.000Z",
    }),
  ];
  const base = { projectRef, createdBy: "human", createdAt: made, updatedAt: made };
  const list = [
    {
      ...base,
      automationId: deps,
      name: "Weekday dependency check",
      prompt: "Check the dependencies for updates. Open one PR with the patch and minor bumps whose tests pass; list the major ones in the chat.",
      schedule: { cron: "0 9 * * 1-5", tz: "Europe/Berlin" },
      webhook: false,
      paused: false,
      nextRunAt: "2026-10-20T07:00:00.000Z",
      lastRun: depsRuns[0] ?? null,
    },
    {
      ...base,
      automationId: alerts,
      name: "Error alert triage",
      prompt: "An error alert came in. Find the cause from the alert's body and the logs it points to, and fix it if the fix is small.",
      webhook: true,
      paused: false,
      lastRun: alertRuns[0] ?? null,
    },
    {
      ...base,
      automationId: notes,
      name: "Monthly release notes",
      prompt: "Draft the release notes for last month's merged PRs as a PR against docs/releases.",
      schedule: { cron: "0 8 1 * *", tz: "Europe/Berlin" },
      webhook: false,
      paused: true,
    },
    {
      ...base,
      automationId: mail,
      name: "New mail",
      prompt: "Tell me about mail that needs me, with a draft reply. Stay quiet about the rest.",
      mail: { account: "google" },
      webhook: false,
      paused: false,
      lastRun: mailRuns[0] ?? null,
      lastMail: { at: "2026-10-19T09:40:00.000Z", from: anna.from, subject: anna.subject },
    },
    {
      ...base,
      automationId: ci,
      name: "Main's CI",
      prompt: "Main's CI",
      schedule: { cron: "*/15 * * * *", tz: "Europe/Berlin" },
      webhook: false,
      paused: false,
      nextRunAt: "2026-10-19T10:00:00.000Z",
      watch: { kind: "main_ci", every: "15m" },
      lastDay: { runs: 96, spoke: 1, costUsd: 0.41 },
      lastRun: ciRuns[0] ?? null,
    },
    {
      ...base,
      automationId: sentry,
      name: "Watch the checkout errors in Sentry",
      prompt: "Watch the checkout errors in Sentry",
      schedule: { cron: "0 * * * *", tz: "Europe/Berlin" },
      webhook: false,
      paused: false,
      nextRunAt: "2026-10-19T10:00:00.000Z",
      watch: { kind: "other", every: "hour", profile: "medium" },
      lastDay: { runs: 24, spoke: 0, costUsd: 0.86 },
    },
  ];
  // The nightly memory refresh, listed with them as a built-in row: last night it tidied the memory.
  const memoryRefresh = {
    on: true,
    at: "04:00",
    tz: "Europe/Berlin",
    nextRunAt: "2026-10-20T02:00:00.000Z",
    lastRun: { at: "2026-10-19T02:00:00.000Z", trigger: "schedule", state: "done", added: 2, replaced: 1, removed: 1 },
  };
  f.answer("automation_list", { projectRef }, { automations: json(list), memoryRefresh, watchable: ["main_ci", "deploys", "other"], mailAccounts: [{ name: "google", account: "mara@example.com" }, { name: "google-2", account: "hello@example.com" }] });
  f.answer("automation_runs", { automationId: mail }, { runs: mailRuns });
  f.answer("automation_runs", { automationId: ci }, { runs: ciRuns });
  f.answer("automation_runs", { automationId: sentry }, { runs: [] });
  f.answer("automation_runs", { automationId: deps }, { runs: depsRuns });
  f.answer("automation_runs", { automationId: alerts }, { runs: alertRuns });
  f.answer("automation_runs", { automationId: notes }, { runs: [] });
  f.answer("automation_run", undefined, { run: run(deps, 8, { trigger: "manual", at: f.now, state: "running", workstreamId: "W62", by: "human" }) });
  f.answer("automation_pause", undefined, { automation: json(list[2]) });
  f.answer("memory_refresh_run", undefined, { memoryRefresh, why: "A refresh is already running." });
}

/**
 * Settings → Machines: the fleet's first machine runs agents and hosts sessions on Linux (Chrome and Xvfb; Android
 * waits for KVM, with its fix), the next only hosts sessions on macOS (a browser), and any after them only run agents.
 * A role change answers with the row it asked for.
 */
function machineRoles(f: Fixture) {
  const machines = isObject(f.snapshot) && Array.isArray(f.snapshot["machines"]) ? f.snapshot["machines"].filter(isObject) : [];
  const linux: JsonObject[] = [
    { host: "browser", ready: true, detail: "Chrome at /home/dev/.fleetd/node/browser/ms-playwright/chromium_headless_shell-1194/chrome-linux/headless_shell" },
    { host: "android", ready: false, detail: "no /dev/kvm this user can open: the emulator needs KVM", off: "missing", fix: "sudo usermod -aG kvm $USER" },
    { host: "mac", ready: false, detail: "the Mac screen is the agents' Mac's own", off: "unsupported" },
    { host: "desktop", ready: true, detail: "Xvfb at /usr/bin/Xvfb, docker at /usr/bin/docker" },
  ];
  const mac: JsonObject[] = [
    { host: "browser", ready: true, detail: "Chrome not installed yet: the node installs it with the first screen" },
    { host: "android", ready: false, detail: "Android screens run on Linux x86_64 with KVM", off: "unsupported" },
    { host: "mac", ready: false, detail: "the Mac screen is the agents' Mac's own", off: "unsupported" },
    { host: "desktop", ready: false, detail: "desktop screens run on Linux (docker or Xvfb)", off: "unsupported" },
  ];
  const entries: JsonObject[] = machines.map((m, i) => {
    const machineId = asText(m["machineId"]);
    const base: JsonObject = { machineId, name: asText(m["name"]) || machineId, online: m["status"] !== "offline", hostsOthers: true };
    if (i === 0) return { ...base, roles: ["agents", "sessions"], maxSessions: 8, maxSessionsWhy: "auto: 16 CPUs, 60 GB", sessionsLive: 2, hosts: linux };
    if (i === 1) return { ...base, roles: ["sessions"], maxSessions: 2, maxSessionsSet: 2, maxSessionsWhy: "set", sessionsLive: 1, hosts: mac };
    return { ...base, roles: ["agents"], maxSessions: 4, maxSessionsWhy: "auto: 8 CPUs, 32 GB", sessionsLive: 0, hosts: linux };
  });
  // With how long recordings are kept, as the hub and fleetd cloud both answer it.
  f.answer("machine_roles", undefined, { machines: entries, retention: { retentionDays: 30, maxGbPerProject: 20 } });
  for (const e of entries) {
    for (const roles of [["agents"], ["sessions"], ["agents", "sessions"]]) {
      f.answer("machine_roles_set", { machineId: asText(e["machineId"]), roles }, { machine: { ...clone(e), roles } });
    }
  }
}

/** What Settings calls besides the prompt reads. */
function basics(f: Fixture) {
  projectSettings(f);
  machineRoles(f);
  memory(f);
  automations(f);
  skills(f);
  if (f.output("project_get") === undefined) f.answer("project_get", undefined, { projects: PROJECTS.map(projectSummary) });
  // The dry run, for any text: a fixture cannot know what will be typed, so it answers with no warnings.
  f.answer("prompt_set", { dryRun: true }, { ref: "lead.start@5e771ed000", warnings: [] });
  // A project's Agents page lists its MCP servers: none, where the recording has no answer of its own.
  f.answer("mcp_servers_get", undefined, { global: [], project: [], projects: [] });
}

/** Every shared fixture: what Settings calls besides the recorded prompt reads. */
const shared = (f: Fixture) => basics(f);

/**
 * Max agents: a fleet cap of 16 with each project at a different point. The first runs 6 under its own max of 12, the
 * second sits at its own max of 3, and the third follows the default. The slot state is set in the snapshot and in
 * every live frame that carries one, since the live state wins.
 */
function agents(from: Fixture): Fixture {
  const f = Fixture.from(from, "settings-agents", "A fleet cap of 16; one bot under its max, one at it, one with no limit of its own");
  f.agentsFromSlots = true;
  answerGoogle(f, { machines: [{ machineId: "devbox", checked: true }], keyIn: [] });
  // An admin's key on a hub from before people: the Hub group shows, with the fleet and machine caps.
  f.answer("hub_info", undefined, { version: "0.9.0", protocol: 1, busy: [], admin: true });
  const projects = isObject(f.snapshot) && Array.isArray(f.snapshot["projects"]) ? f.snapshot["projects"].filter(isObject) : [];
  const ref = (p: JsonObject): JsonObject => ({ machineId: asText(p["machineId"]), projectId: asText(p["projectId"]) });
  const rows: JsonObject[] = [];
  const [first, second] = projects;
  if (first) rows.push({ projectRef: ref(first), maxAgents: 12, own: true, running: 6, queued: 0 });
  if (second) rows.push({ projectRef: ref(second), maxAgents: 3, own: true, running: 3, queued: 2 });
  // Each machine fits 16 on its own measure, so the fleet cap is what binds.
  const machineIds = [...new Set(projects.map((p) => asText(p["machineId"])))];
  const perMachine = machineIds.map((machineId) => ({ machineId, cap: 16, auto: 16, running: 0, why: "memory 44 GB, about 2 GB an agent" }));
  const slots: JsonObject = { cap: 16, fleetCap: 16, used: 9, queued: 2, perMachine, perProject: rows };
  if (f.snapshot) f.snapshot["slots"] = clone(slots);
  for (const frame of f.live) if (frame["slots"] !== undefined) frame["slots"] = clone(slots);
  // A change answers with the slot state it asked for, as the hub does: every max each project can take (and the
  // pause of the agents over it, which Undo's neighbour offers), back to the default, and every fleet cap the slider
  // reaches.
  for (const p of projects) {
    const projectRef = ref(p);
    const row = rows.find((r) => r["projectRef"] && asText((r["projectRef"] as JsonObject)["projectId"]) === projectRef["projectId"]);
    const running = typeof row?.["running"] === "number" ? row["running"] : 0;
    const queued = row?.["queued"] ?? 0;
    const others = rows.filter((r) => r !== row).map(clone);
    // Back to the default, 16: a busy project still has a row, now not its own.
    const back = running > 0 || queued !== 0 ? [{ projectRef: clone(projectRef), maxAgents: 16, own: false, running, queued }] : [];
    f.answer("cap_set", { project: { projectRef: clone(projectRef), followDefault: true } }, { slots: { ...clone(slots), perProject: [...others, ...back] } });
    for (let n = 1; n <= 16; n++) {
      const own = { projectRef: clone(projectRef), maxAgents: n, own: true, running, queued };
      const perProject = [...others, own];
      const out = { slots: { ...clone(slots), perProject } };
      f.answer("cap_set", { project: { projectRef: clone(projectRef), maxAgents: n } }, out);
      const over = Math.max(0, running - n);
      const paused = Array.from({ length: over }, (_, i) => `T${String(90 + i)}`);
      f.answer("cap_set", { project: { projectRef: clone(projectRef), maxAgents: n, pauseExtras: true } }, { ...out, paused });
    }
  }
  for (let n = 1; n <= 64; n++) f.answer("cap_set", { cap: n }, { slots: { ...clone(slots), cap: n, fleetCap: n } });
  // Every project's Tools & skills reads the global MCP servers too: none.
  f.answer("mcp_servers_get", undefined, { global: [], project: [], projects: [] });
  return f;
}

export default defineGroup({
  extend: {
    ...Object.fromEntries(SHARED.map((name) => [name, shared])),
    empty: (f) => {
      basics(f);
      // An empty hub still has every prompt; the recording read none of them.
      const hub = new PromptHub(registry, { edits: false });
      for (const { id } of hub.prompts) {
        const got = hub.answer("prompt_get", { id });
        if (got.ok && f.output("prompt_get", { id }) === undefined) f.answer("prompt_get", { id }, json(got.output));
      }
    },
  },
  fixtures: (base) => [agents(base("typical"))],
});
