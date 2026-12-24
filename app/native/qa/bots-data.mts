// The made-up workspace bots.ts and bots-today.mts both show: today's own fixture, and what its bots lack for these pages.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PromptHub } from "../../desktop/fixtures/settings/promptHub.ts";

const fixtures = resolve(import.meta.dirname, "../../desktop/fixtures");
type Json = Record<string, unknown>;
type Answer = { tool: string; input?: Json; outcome: { ok: boolean; output?: any; error?: unknown }; delayMs?: number };
type Fixture = { name: string; now: string; state: { features: string[] }; frames: any[]; calls: Answer[] };

export const storefront = { machineId: "devbox", projectId: "dcffccea-c5a7-40a6-940d-7f70239ffa22" };
const billing = { machineId: "buildbox", projectId: "67be1c66-b1dd-446c-a185-33baa907bb5c" };
const old = { machineId: "devbox", projectId: "0b9a7f8e-91c3-4b0e-8d52-6a1c6f7d2e11" };
const at = (hours: number, now: string) => new Date(Date.parse(now) - hours * 3_600_000).toISOString();

const repo = (name: string, repoId: string, checkout: Json, more: Json = {}) => ({
  name, repoId, base: "main", repoKey: `github.com/acme/${name}`, checkout, ...more,
});

const about = (role: "owner" | "member") => ({
  version: "0.9.0", protocol: 1, busy: [], admin: role === "owner",
  me: { personId: "p-ana", name: "Ana", role, createdAt: "2026-01-05T09:00:00.000Z" },
});

const rich = (f: Fixture) => {
  const { now } = f;
  const looks: Record<string, Json> = {
    [storefront.projectId]: {
      avatarColor: "blue", avatarShape: "ghost", issueOrders: true, proofByUse: true, simpleMode: false, mergeMode: "test_first", merges: "people",
      repos: [repo("storefront", "r_store", storefront), repo("storefront-api", "r_api", { machineId: "devbox", projectId: "api" }, { path: "/home/dev/src/storefront-api" })],
    },
    [billing.projectId]: { avatarColor: "green", avatarShape: "kitty", issueOrders: false, proofByUse: false, simpleMode: false, mergeMode: "verify_after", merges: "fleetd", repos: [repo("billing", "r_bill", billing)] },
  };
  const archived = {
    ...old, title: "old-site", workspaceRoot: "/home/dev/src/old-site", lastActivityAt: at(900, now), archivedAt: at(700, now),
    threads: { failed: 0, idle: 0, running: 0, waiting: 0 }, repos: [repo("old-site", "r_old", old)],
  };
  const projects = (all: Json[]) => [...all.map((p) => ({ ...p, repos: [], ...looks[String(p["projectId"])] })), archived];
  const slots = {
    cap: 16, fleetCap: 16, used: 9, queued: 2,
    perMachine: ["devbox", "buildbox"].map((machineId) => ({ machineId, cap: 16, auto: 16, running: machineId === "devbox" ? 6 : 3, why: "memory 44 GB, about 2 GB an agent" })),
    perProject: [{ projectRef: storefront, maxAgents: 12, own: true, running: 6, queued: 0 }, { projectRef: billing, maxAgents: 3, own: true, running: 3, queued: 2 }],
  };
  for (const frame of f.frames) {
    const { snapshot } = frame;
    if (snapshot) Object.assign(snapshot, { projects: projects(snapshot.projects), slots });
    else if (frame.frame?.slots) frame.frame.slots = slots;
  }
  for (const { tool, input, outcome } of [...f.calls]) {
    const { output } = outcome;
    if (tool === "fleetd_status") Object.assign(output, { projects: projects(output.projects), slots });
    if (tool === "project_get" && Array.isArray(output?.projects)) output.projects = projects(output.projects);
    if (tool !== "project_settings_get" || !outcome.ok) continue;
    Object.assign(output.settings, {
      ownMachinesOnly: false, signinsKept: true, upToDate: [],
      mergeRules: { itself: ["docs", "tests", "lockfile-bumps"], person: ["auth", "billing", "migrations", "infra/**"] },
      setup: { commands: ["corepack enable", "pnpm install --frozen-lockfile"], inputs: [] },
      image: { state: "ready", where: "devbox", builtAt: at(5, now), bytes: 2_400_000_000 },
    });
    // Another repository's computer, whose last build failed.
    if (input?.["projectId"] !== storefront.projectId) continue;
    const other = structuredClone(output);
    const log = ["$ corepack enable", "$ pnpm install --frozen-lockfile", " ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with \"frozen-lockfile\"", "because pnpm-lock.yaml is not up to date with package.json"];
    other.settings.image = { state: "failed", where: "devbox", failedAt: at(2, now), log: log.join("\n") };
    say(f, "project_settings_get", { ...storefront, repo: "storefront-api" }, other);
  }
  // Who taught what, a person's own topics, and the last cleanup of their memory.
  for (const { tool, input, outcome } of f.calls) {
    if (tool !== "memory_get") continue;
    const { output } = outcome;
    const first = output.files?.[0];
    if (first?.text) {
      const said = (text: string, who?: string) => ({ text, at: at(50, now), ...(who && { by: { personId: `p-${who}`, name: who } }) });
      first.authors = [said("No npm here: use pnpm.", "Ben"), said("Public repo: nothing private in PRs or docs.")];
    }
    if (input !== undefined) continue;
    output.userFiles = [{ scope: "user", topic: "writing", text: "- British spelling.\n- No exclamation marks.\n", chars: 43, cap: 4000, notes: [] }];
    output.tidied = {
      messageId: "m70", projectRef: storefront, seq: 70, author: "system", state: "final", createdAt: at(30, now), text: "Your memory was tidied: +1 ~1 −1",
      memoryRefreshed: {
        items: [
          { text: "Never estimate time.", scope: "user", reason: "Said twice this week." },
          { text: "Concise. State first, then what you need from me.", scope: "user", replaced: "Concise." },
          { text: "Prefers mornings.", scope: "user", forgotten: true, undone: true },
        ],
      },
    };
    output.changes = f.calls.find((c) => c.tool === "memory_get" && c.input !== undefined && c.outcome.output.changes)?.outcome.output.changes;
  }
  const card = { ref: "vault:V0000000000000000000000000000000c", brand: "visa", label: "Company card", last4: "4242" };
  const bought = (n: number, state: string, shop: Json, total: Json, hours: number) => ({
    requestId: `q${String(n)}`, state, askedAt: at(hours, now), answeredAt: at(hours, now), answeredBy: "human:Ana",
    purchase: { card, shop, total, items: [] },
  });
  say(f, "project_purchases", storefront, {
    card,
    purchases: [
      bought(2, "ran", { name: "Example Domains", domain: "example.com" }, { amount: "12.00", currency: "USD" }, 30),
      bought(1, "denied", { name: "Example Fonts", domain: "fonts.example" }, { amount: "249.00", currency: "EUR" }, 200),
    ],
  });
  say(f, "project_purchases", undefined, { purchases: [] });
  say(f, "project_approvals", undefined, { approvals: { mode: "checker", model: "claude-sonnet-5-5", effort: "medium", defaults: true }, log: [] });
  const item = (itemId: string, label: string, brand: string, last4: string) => ({
    itemId, kind: "card", label, scope: "hub", canEdit: true, canReveal: true, createdMs: Date.parse(at(900, now)), updatedMs: Date.parse(at(900, now)),
    updatedBy: "human:laptop", version: 1, meta: { source: { kind: "typed" }, brand, last4, sites: [], fields: ["number"] },
  });
  say(f, "vault_list", undefined, { items: [item("V0000000000000000000000000000000c", "Company card", "visa", "4242"), item("V0000000000000000000000000000000d", "Travel card", "mastercard", "5454")] });
  say(f, "sandbox_get", undefined, { providers: [] });
  say(f, "hub_info", undefined, about("owner"));
  f.state.features = [...new Set([...f.state.features, "vault"])];
  prompts(f);
};

/** fleetd's own prompts with their real texts, as today's fixtures keep them: some edited for all bots, some for one. */
const prompts = (f: Fixture) => {
  const registry = resolve(import.meta.dirname, "../../desktop/src/renderer/screens/settings/fixture/registry.json");
  const hub = new PromptHub((JSON.parse(readFileSync(registry, "utf8")) as { prompts: [] }).prompts);
  const brief = hub.get("task.brief.write");
  const edit = brief.projects.get("devbox/storefront");
  if (edit) brief.projects.set(`${storefront.machineId}/${storefront.projectId}`, edit);
  for (const it of hub.orphans) if (it.projectRef) it.projectRef = storefront;
  const calls: Answer[] = [];
  const ask = (tool: string, input: Json, asked = input) => {
    const said = hub.answer(tool, asked);
    if (said.ok) calls.push({ tool, input, outcome: { ok: true, output: JSON.parse(JSON.stringify(said.output)) } });
  };
  // The first answer that fits is given: a prompt before the list, a bot's before every bot's.
  for (const whose of [{ projectRef: storefront }, {}]) for (const { id } of hub.prompts) ask("prompt_get", { ...whose, id });
  for (const whose of [{ projectRef: storefront }, {}]) ask("prompt_get", whose);
  // What a check says of a text that lost its rules, whatever the text.
  ask("prompt_set", { id: "task.brief.write", dryRun: true }, { id: "task.brief.write", dryRun: true, text: "Be quick. {{who}}" });
  ask("prompt_set", { dryRun: true }, { id: "lead.start", dryRun: true, text: hub.get("lead.start").text });
  f.calls = [...calls, ...f.calls.filter((c) => !c.tool.startsWith("prompt_"))];
};

/** First of its kind, so before what the fixture says. */
const say = (f: Fixture, tool: string, input: Json | undefined, output: unknown) => {
  const same = f.calls.findIndex((c) => c.tool === tool);
  const at = input === undefined && same >= 0 ? f.calls.findLastIndex((c) => c.tool === tool) + 1 : 0;
  f.calls.splice(at, 0, { tool, ...(input && { input }), outcome: { ok: true, output } });
};

/** By name: what is changed of today's fixture. */
const made: Record<string, (f: Fixture) => void> = {
  bots: rich,
  "bots-member": (f) => {
    rich(f);
    f.calls = f.calls.filter((c) => c.tool !== "hub_info");
    say(f, "hub_info", undefined, about("member"));
  },
};

/** Writes `names` as `<dir>/<name>.json`, which both apps read. */
export const write = (dir: string, names: readonly string[]) => {
  mkdirSync(dir, { recursive: true });
  for (const name of new Set(names)) {
    const fixture = JSON.parse(readFileSync(join(fixtures, "typical.json"), "utf8")) as Fixture;
    fixture.name = name;
    made[name]?.(fixture);
    writeFileSync(join(dir, `${name}.json`), JSON.stringify(fixture));
  }
};
