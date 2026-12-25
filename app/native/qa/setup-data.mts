// The made-up workspaces setup.ts and setup-today.mts both show: today's fixtures, and what they lack for a step.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const fixtures = resolve(import.meta.dirname, "../../desktop/fixtures");
type Answer = { tool: string; input?: unknown; outcome: { ok: true; output: any } | { ok: false; error: { code: string; message: string; fix?: string } } };
type Fixture = { name: string; frames: { t: string; snapshot?: any; afterMs?: number }[]; calls: (Answer & { then?: { frames: object[] } })[] };
const read = (name: string) => JSON.parse(readFileSync(join(fixtures, `${name}.json`), "utf8")) as Fixture;

const storefront = { machineId: "devbox", projectId: "dcffccea-c5a7-40a6-940d-7f70239ffa22" };
const checkout = { machineId: "devbox", projectId: "7a9a4d2f-7656-4a38-a750-56ac34e9f090" };
const same = (input: unknown, of: object) => Object.entries(of).every(([k, v]) => (input as Record<string, unknown> | undefined)?.[k] === v);

/** What is said first in a new bot. */
export const [asked, answered] = ["Can we add Apple Pay to the checkout?", "Yes. I'll read how cards are taken today, then bring you a plan."];

/** By name: the fixture it is made from, and what is changed. */
const made: Record<string, [from: string, change: (f: Fixture) => void]> = {
  // A bot with a working copy whose changes were never committed.
  "bot-unsaved": [
    "typical",
    (f) => {
      for (const c of f.calls) {
        if (c.tool !== "project_settings_get" || !same(c.input, storefront) || !c.outcome.ok) continue;
        const { settings } = c.outcome.output;
        delete settings.worktreesUnknown;
        const dir = "/home/dev/.fleetd/node/worktrees/storefront";
        const copy = { sessionId: "3f0d3a55-0f5a-4d4e-9d0c-5a4b5b0c7a01", path: `${dir}/receipts`, branch: "receipts-in-local-time", uncommitted: true };
        settings.worktrees = { dir, baseBranch: "main", worktrees: [copy, { ...copy, path: `${dir}/tax`, branch: "tax-lines", uncommitted: false }] };
      }
      f.calls.push({ tool: "project_archive", outcome: { ok: true, output: { ok: true } } });
    },
  ],
  // A bot whose own skill was changed twice since it was first saved.
  skills: [
    "typical",
    (f) => {
      const of = { origin: "project", name: "checkout-qa" };
      const now = f.calls.find((c) => c.tool === "skill_get" && same(c.input, of));
      if (!now?.outcome.ok) return;
      const { output } = now.outcome;
      const first = output.text as string;
      const second = first.replace(/\n$/, "\n\nThen refund one item, and look at the order in the portal.\n");
      const texts = [first, second, second.replace("in the portal", "in the new portal")];
      const versions = [
        { version: 3, author: "agent", by: "Checkout lead", at: "2026-10-19T08:12:00.000Z", why: "The portal moved to a new address." },
        { version: 2, author: "person", by: "Sam", at: "2026-10-16T14:40:00.000Z" },
        { version: 1, author: "agent", by: "Checkout lead", at: "2026-10-02T09:05:00.000Z", why: "Worked out while testing the refund flow." },
      ];
      const got = (text: string | undefined) => ({ ok: true as const, output: { ...output, text, versions } });
      now.outcome = got(texts[2]);
      // An answer holds for whatever else is asked for: those of one version come first.
      for (const { version } of versions) f.calls.unshift({ tool: "skill_get", input: { ...(now.input as object), version }, outcome: got(texts[version - 1]) });
      for (const c of f.calls) {
        if (c.tool !== "skills_list" || !c.outcome.ok) continue;
        for (const skill of c.outcome.output.skills) if (same(skill, of)) skill.changed = versions[0];
      }
    },
  ],
  // A workspace with its machines and a model and no bot yet: the first one is made, and answers.
  "first-start": [
    "setup-done",
    (f) => {
      const [typical, council] = [read("typical"), read("reviews-council")];
      const answer = (from: Fixture, tool: string) => from.calls.find((c) => c.tool === tool && c.outcome.ok) as Fixture["calls"][number];
      const full = typical.frames.find((x) => x.t === "snapshot")?.snapshot;
      const bot = full.projects.find((p: object) => same(p, checkout));
      const before = f.frames.find((x) => x.t === "snapshot")?.snapshot;
      before.machines = full.machines;
      const status = answer(f, "fleetd_status").outcome;
      if (status.ok) status.output.machines = full.machines;
      f.frames = f.frames.filter((x) => x.t === "snapshot");
      const found = answer(typical, "project_discover");
      const repos = found.outcome.ok ? [...found.outcome.output.machines.flatMap((m: any) => m.repos), ...found.outcome.output.github.repos.flatMap((r: any) => r.checkouts)] : [];
      for (const repo of repos) delete repo.projectId;
      // One person asks and the lead answers, from the first message on.
      const first = answer(council, "chat_send");
      if (first.outcome.ok) Object.assign(first.outcome.output.message, { seq: 1, text: asked });
      const events = (first.then?.frames ?? []) as { event: { data: any } }[];
      first.then = { frames: events.filter((x) => x.event.data.messageId !== "m4") };
      for (const { event } of first.then.frames as typeof events) {
        const { data } = event;
        if (data.message) Object.assign(data, { seq: 2, message: { ...data.message, seq: 2, text: data.state === "final" ? answered : "" } });
        else data.lastSeq = 2;
      }
      first.input = undefined;
      const empty = { projectRef: checkout, needsYou: false, leadWorking: false, lastSeq: 0 };
      f.calls = [
        ...f.calls.filter((c) => !["project_discover", "project_get", "chat_history", "project_add"].includes(c.tool)),
        found,
        { tool: "project_get", outcome: { ok: true, output: { projects: [] } } },
        { tool: "chat_history", outcome: { ok: true, output: { messages: [], moreBefore: false, moreAfter: false, state: empty } } },
        {
          tool: "project_add",
          outcome: { ok: true, output: { ...checkout, path: bot.workspaceRoot, created: true, inspect: { repo: "acme/checkout", ci: { workflows: [], requiredChecks: [] }, merge: { protected: false, rulesets: [] }, leadNeeds: "", notes: [] } } },
          then: { frames: [{ t: "snapshot", snapshot: { ...before, projects: [bot] }, afterMs: 0 }] },
        },
        first,
      ];
    },
  ],
};

/** Writes `names` as `<dir>/<name>.json`, which both apps read. */
export const write = (dir: string, names: readonly string[]) => {
  mkdirSync(dir, { recursive: true });
  for (const name of names) {
    const [from, change] = made[name] ?? [name, () => undefined];
    const fixture = read(from);
    fixture.name = name;
    change(fixture);
    writeFileSync(join(dir, `${name}.json`), JSON.stringify(fixture));
  }
};
