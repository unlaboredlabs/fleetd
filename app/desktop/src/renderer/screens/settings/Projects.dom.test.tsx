// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectRepo, ProjectSettings as Settings, ProjectSummary } from "../../../shared/contracts";
import type { CallOutcome, HubFrame } from "../../../shared/hub";
import type { ProjectEnvRequest } from "../../../shared/ipc";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { Instructions } from "./Instructions";
import { ProjectSettings } from "./Projects";
import { sectionRead } from "./projectReads.test-util";
import { chooseFromAdd } from "./rowMenu.testing";
import { PROJECT_TOOLS } from "../projects/model";
import { domRoot, settle } from "../dom.test-util";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// Settings search reads the platform when it loads, before any test runs.
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-10-19T10:00:00.000Z";
const KEY = "Az+6kf/abi0V7SO+sn4h++sIgyPoNDAneLBDFaJf3TA=";
const SECRET = "sk_live_never_shown";
/** A secret of several lines, as a certificate chain or a key file is. */
const CHAIN = `-----BEGIN PRIVATE KEY-----\n${SECRET}\nMIIEvgIBADANBgkqhkiG9w0BAQEF\n-----END PRIVATE KEY-----\n`;

const settings: Settings = {
  machineId: "devbox",
  projectId: "p1",
  title: "storefront",
  workspaceRoot: "/home/w/src/storefront",
  setup: { commands: [], inputs: [] },
  env: [
    { name: "API_URL", kind: "plain", value: "https://staging.example", bytes: 23, updatedAt: AT },
    { name: "STRIPE_KEY", kind: "secret", fingerprint: "5ec2e7a1", bytes: 20, updatedAt: AT },
  ],
  worktrees: {
    dir: "/home/w/.fleetd/node/worktrees/p1",
    baseBranch: "main",
    worktrees: [
      { sessionId: "t1", path: "/home/w/.fleetd/node/worktrees/p1/t1", branch: "fleetd/T1-cart", uncommitted: true },
      { sessionId: "t2", path: "/home/w/.fleetd/node/worktrees/p1/t2", branch: "fleetd/T2-tax", uncommitted: false },
    ],
  },
};

const snapshotWith = (repos: ProjectRepo[], extra: Record<string, unknown> = {}): HubFrame => ({
  t: "snapshot",
  snapshot: {
    cursor: 1,
    attention: [],
    machines: [{ machineId: "devbox", name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: AT, tags: [], boxPubKey: KEY }],
    projects: [
      {
        machineId: "devbox",
        projectId: "p1",
        title: "storefront",
        workspaceRoot: "/home/w/src/storefront",
        threads: { running: 0, waiting: 0, idle: 0, failed: 0 },
        lastActivityAt: AT,
        ...(repos.length > 0 ? { repos } : {}),
        ...extra,
      },
      ...others,
    ],
  },
});
/** Other projects in the snapshot: a repo's checkout is a project of its own, as the hub lists it. */
let others: ProjectSummary[] = [];
/** The project the page opens for. */
let routeFor = "devbox/p1";

let calls: Array<{ tool: string; input: unknown }>;
/** A project's approvals as its approvals read answers them, and what ran without asking. */
let approvals: { mode: string; model: string; effort: string; defaults: boolean };
const approvedLog = [
  {
    at: "2026-10-31T14:05:00.000Z",
    by: "checker",
    tool: "mcp__gmail__send_message",
    what: "`send_message` on `gmail`, to sam@friends.example",
    reason: "you asked to tell Sam that Saturday works",
    messageId: "m398",
  },
  { at: "2026-10-30T18:02:00.000Z", by: "yolo", tool: "mcp__linear__create_issue", what: "`create_issue` on `linear`", messageId: "m350" },
];

/** What project_settings_get answers, in turn; the last one again once they run out. */
let answers: Settings[];
let envRequests: ProjectEnvRequest[];
const web: ProjectRepo = { repoId: "R1", name: "web", checkout: { machineId: "devbox", projectId: "p1" }, repoKey: "github.com/acme/web", base: "main" };
const api: ProjectRepo = { repoId: "R2", name: "api", checkout: { machineId: "devbox", projectId: "p9" }, repoKey: "gitlab.example.com/team/api" };

/** The project's repos in the snapshot. */
let repos: ProjectRepo[];
/** What project_settings_get answers for a repo; a repo not here is refused, as a hub before per-repo settings does. */
let repoAnswers: Record<string, Settings>;
/** The approvals read fails this many more times. */
let approvalsFail: number;
/** The hub's app features: "vault" moves the variables into the project's Vault tab. */
let features: string[];
/** How long the hub takes over a call that ends the list above. */
let readMs: number;
/** With "settings_quick" served, the read that asks the bot's machine answers once this settles. */
let machineAnswers: Promise<void> | undefined;
/** What the snapshot adds to the project's summary. */
let summaryExtra: Record<string, unknown>;

beforeEach(() => {
  calls = [];
  answers = [settings];
  approvals = { mode: "checker", model: "claude-sonnet-5-5", effort: "medium", defaults: true };
  envRequests = [];
  repos = [];
  repoAnswers = {};
  approvalsFail = 0;
  readMs = 0;
  machineAnswers = undefined;
  summaryExtra = {};
  others = [];
  routeFor = "devbox/p1";
  features = [];
  window.location.hash = "#/settings/projects?for=devbox/p1";
  vi.stubGlobal("fleetd", {
    platform: "linux",
    secret: {
      projectEnv: (_hub: string, request: ProjectEnvRequest): Promise<CallOutcome> => {
        envRequests.push(request);
        return Promise.resolve({ ok: true, output: { env: [] } });
      },
    },
  });
});
afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const dom = domRoot();

/** `page`: the Project page, or the project's Instructions & memory (its nightly refresh). */
const render = async (page: "project" | "instructions" = "project") => {
  let listener: (frame: HubFrame) => void = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push({ tool, input });
      const repo = tool === "project_settings_get" ? (input as { repo?: string }).repo : undefined;
      if (repo !== undefined) {
        const own = repoAnswers[repo];
        return Promise.resolve(own ? { ok: true, output: { settings: own } } : { ok: false, error: { code: "not_found", message: `Bot p1 on devbox has no repo ${repo}.` } });
      }
      const now = (tool === "project_settings_get" && answers.length > 1 ? answers.shift() : answers[0]) ?? settings;
      if (tool === "project_settings_get" && features.includes("settings_quick")) {
        // The quick read answers from the workspace alone: no worktrees, which only the machine lists.
        const { worktrees: _, ...quick } = now;
        if ((input as { machine?: boolean }).machine === false) return Promise.resolve({ ok: true, output: { settings: quick } });
        if (machineAnswers !== undefined) return machineAnswers.then(() => ({ ok: true, output: { settings: now } }));
      }
      if (tool === "mcp_servers_get") return Promise.resolve({ ok: true, output: { global: [], project: [] } });
      if (tool === "automation_list") return Promise.resolve({ ok: true, output: { automations: [], memoryRefresh: { on: true, at: "04:00", tz: "Europe/Berlin", lastRun: { at: AT, trigger: "schedule", state: "done", added: 2, replaced: 0, removed: 1 } } } });
      if (tool === "memory_refresh_run") return Promise.resolve({ ok: true, output: { memoryRefresh: { on: true, at: "04:00", tz: "Europe/Berlin" }, why: "Nothing new since the last refresh." } });
      if (tool === PROJECT_TOOLS.approvals && approvalsFail > 0) {
        approvalsFail -= 1;
        return Promise.resolve({ ok: false, error: { code: "not_found", message: `${PROJECT_TOOLS.approvals}: no approvals row for bot p1 on devbox` } });
      }
      if (tool === PROJECT_TOOLS.approvals) return Promise.resolve({ ok: true, output: { approvals, log: approvedLog } });
      if (tool === PROJECT_TOOLS.approvalsSet) {
        const set = input as { mode: string; model?: string; effort?: string };
        approvals = { mode: set.mode, model: set.model ?? "claude-sonnet-5-5", effort: set.effort ?? "medium", defaults: set.model === undefined };
        return Promise.resolve({ ok: true, output: { approvals } });
      }
      if (tool === "prompt_get" && (input as { id?: string }).id === "instructions") {
        const v = { ref: "r1", text: "" };
        const prompt = { id: "instructions", title: "Instructions", group: "instructions", kind: "instructions", scope: "project", perProject: true, sentWhen: "", default: v, effective: v, project: { ref: "r2", text: "Use pnpm." }, placeholders: [], safetyRules: [], warnings: [] };
        return Promise.resolve({ ok: true, output: { prompt } });
      }
      if (tool === "profiles_list") {
        return Promise.resolve({
          ok: true,
          output: {
            profiles: [],
            models: [
              { id: "claude-sonnet-5-5", displayName: "Sonnet 5.5", fast: false },
              { id: "claude-opus-5-5", displayName: "Opus 5.5", fast: true },
            ],
            modelsFrom: "builtin",
          },
        });
      }
      if (tool === "project_repo_add") {
        const { url, useExisting, copy } = input as { url?: string; useExisting?: boolean; copy?: boolean };
        if (url === "acme/shop" && useExisting !== true && copy !== true) {
          return Promise.resolve({
            ok: false,
            error: { code: "invalid", reason: "same_repo_there", message: "devbox already has a copy of acme/shop at /home/w/src/shop", fix: "Use the same copy, or make a separate one" },
          });
        }
        if (url === "acme/shop" && copy === true) return Promise.resolve({ ok: true, output: { path: "/home/w/src/shop-2", addId: "a2", separateFrom: "/home/w/src/shop" } });
        if (url === "acme/shop") return Promise.resolve({ ok: true, output: { path: "/home/w/src/shop", next: "shop is a repo of the bot now, at /home/w/src/shop on devbox." } });
        return Promise.resolve({
          ok: true,
          output: url ? { path: "/home/w/src/web", addId: "a1" } : { path: "/home/w/src/api", next: "api is a repo of the bot now, at /home/w/src/api on devbox." },
        });
      }
      if (tool === "project_image_rebuild") {
        const was = answers[0]?.image ?? { state: "none" };
        return Promise.resolve({ ok: true, output: { image: { builtAt: was.builtAt, bytes: was.bytes, state: "building", startedAt: AT } } });
      }
      if (tool === "project_repo_remove") {
        return Promise.resolve({ ok: true, output: { removed: api, cancelled: [], next: "Its checkout stays at /home/w/src/api on devbox, files and all." } });
      }
      const section = sectionRead(tool);
      if (section !== undefined) return Promise.resolve(section);
      const outcome: CallOutcome = { ok: true, output: tool === "project_settings_get" || tool === "project_settings_set" ? { settings: now } : { ok: true } };
      return readMs === 0 ? Promise.resolve(outcome) : new Promise((r) => setTimeout(() => r(outcome), readMs));
    },
    subscribe: (l) => ((listener = l), () => undefined),
    // As main's hub client: a resync asks for a snapshot, which comes on the same link.
    resync: () => {
      setTimeout(() => listener(snapshotWith(repos, summaryExtra)), 0);
      return Promise.resolve();
    },
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(hub);
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={layer}>
          {page === "project" ? (
            <ProjectSettings route={{ tab: "projects", prompt: null, for: routeFor }} />
          ) : (
            <Instructions route={{ tab: "instructions", prompt: null, for: "devbox/p1" }} />
          )}
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    listener({ t: "state", state: { phase: "live", hub: "devbox:4710", protocol: 1, features } });
    listener(snapshotWith(repos, summaryExtra));
    await new Promise((r) => setTimeout(r, 0));
  });
  // project_settings_get's answer.
  await settle();
};

const button = (text: string) => {
  const b = [...document.querySelectorAll("button")].find((x) => x.textContent.trim() === text || x.getAttribute("aria-label") === text);
  if (b === undefined) throw new Error(`no button ${text}`);
  return b;
};

const click = async (el: HTMLElement) => {
  await act(async () => {
    el.click();
    await Promise.resolve();
  });
};

const type = async (field: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  await act(async () => {
    const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
};

const dialog = () => {
  const d = document.querySelector<HTMLElement>('[role="dialog"]');
  if (d === null) throw new Error("no dialog");
  return d;
};

describe("Settings → Bots", () => {
  it("shows one bot-level size pick when every repo is attached", async () => {
    repos = [api];
    const computer = { kind: "boat", cpu: 8, memGb: 16 };
    answers = [{ ...settings, computer, computers: [{ ...computer, label: "8 CPU · 16 GB" }] }];
    await render();
    const picks = document.querySelectorAll('[role="combobox"][aria-label="Runs on"]');
    expect(picks).toHaveLength(1);
    expect(picks[0]?.textContent).toContain("8 CPU · 16 GB");
  });

  it("keeps just this bot on its own machine and restores its hosted choices when switched off", async () => {
    const automatic = { ...settings, computers: [{ kind: "boat", cpu: 2, memGb: 4, label: "2 CPU" }], ownMachinesOnly: false };
    answers = [automatic];
    await render();
    const toggle = () => {
      const label = [...document.querySelectorAll("label")].find((item) => item.textContent === "Use only this bot's machine");
      const control = label && document.getElementById(label.htmlFor);
      if (!control) throw new Error("no machine switch");
      return control;
    };
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(document.querySelector('[aria-label="Runs on"]')).not.toBeNull();
    for (const ownMachinesOnly of [true, false]) {
      answers = [{ ...automatic, ownMachinesOnly }];
      await click(toggle());
      await settle();
      expect(calls.filter((call) => call.tool === "project_settings_set").at(-1)?.input).toEqual({ machineId: "devbox", projectId: "p1", ownMachinesOnly });
      expect(toggle().getAttribute("aria-checked")).toBe(String(ownMachinesOnly));
      expect(document.querySelector('[aria-label="Runs on"]') === null).toBe(ownMachinesOnly);
    }
  });

  it("shows a secret by its fingerprint only, and no read-only Worktrees row", async () => {
    await render();
    const text = document.body.textContent;
    expect(text).not.toContain("Use only this bot's machine");
    expect(text).toContain("https://staging.example");
    expect(text).toContain("secret · 5ec2e7a1");
    expect(text).not.toContain("2 there now");
    expect(document.querySelector('[aria-label="Worktrees"]')).toBeNull();
  });

  it("sends a new secret only through main's sealing, never as a hub call", async () => {
    await render();
    await chooseFromAdd("Add variable", "New variable…");
    const name = dialog().querySelector("input");
    if (name === null) throw new Error("no name field");
    await type(name, "DB_PASSWORD");
    const secret = [...dialog().querySelectorAll('[role="radio"]')].find((r) => r.textContent === "" && r.getAttribute("value") === "secret");
    await click(secret as HTMLElement);
    // A field of several lines, so a certificate chain pastes as it is, whose characters show as dots.
    const field = dialog().querySelector<HTMLTextAreaElement>("textarea[data-secret]");
    if (field === null) throw new Error("the secret's value isn't a masked field");
    await type(field, CHAIN);
    await click(button("Save"));
    await settle();
    expect(envRequests).toEqual([
      { machineId: "devbox", projectId: "p1", boxPubKey: KEY, set: [{ kind: "secret", name: "DB_PASSWORD", value: CHAIN }], remove: [] },
    ]);
    expect(JSON.stringify(calls)).not.toContain(SECRET);
  });

  it("starts every pasted variable as a secret, a replacement too, and sends Plain only for the value chosen", async () => {
    await render();
    await chooseFromAdd("Add variable", "Paste .env…");
    const text = dialog().querySelector<HTMLTextAreaElement>("textarea[aria-label='.env contents']");
    if (text === null) throw new Error("no .env field");
    const secret = (name: string) => {
      const row = [...dialog().querySelectorAll("[role='listitem']")].find((r) => r.textContent.startsWith(name));
      const on = row?.querySelector<HTMLElement>("[role='switch']");
      if (on === null || on === undefined) throw new Error(`no switch for ${name}`);
      return on;
    };
    const kinds = () => ["DATABASE_URL", "COLOR", "API_URL"].map((n) => secret(n).getAttribute("aria-checked"));
    // API_URL is set as plain already: its replacement starts as a secret all the same.
    await type(text, "DATABASE_URL=demo\nCOLOR=blue\nAPI_URL=https://example.test");
    expect(kinds()).toEqual(["true", "true", "true"]);
    expect(dialog().textContent).toContain("Each variable starts as a secret.");
    await click(secret("COLOR"));
    expect(kinds()).toEqual(["true", "false", "true"]);
    await type(text, "COLOR=green");
    expect(secret("COLOR").getAttribute("aria-checked")).toBe("true");
    await type(text, "DATABASE_URL=demo\nCOLOR=blue\nAPI_URL=https://example.test");
    expect(kinds()).toEqual(["true", "true", "true"]);
    await click(secret("COLOR"));
    await click(button("Add 3 variables"));
    await settle();
    expect(envRequests).toEqual([
      {
        machineId: "devbox",
        projectId: "p1",
        boxPubKey: KEY,
        set: [
          { kind: "secret", name: "DATABASE_URL", value: "demo" },
          { kind: "plain", name: "COLOR", value: "blue" },
          { kind: "secret", name: "API_URL", value: "https://example.test" },
        ],
        remove: [],
      },
    ]);
  });

  it("deletes with one red Delete, nothing to type, naming the worktree with uncommitted changes, and removes the worktrees", async () => {
    repos = [web];
    await render();
    await click(button("Delete bot…"));
    expect(dialog().textContent).toContain("fleetd/T1-cart");
    expect(dialog().textContent).not.toContain("fleetd/T2-tax");
    expect(dialog().textContent).toContain("storefront's chats, agents and settings are deleted");
    expect(dialog().textContent).toContain("This can't be undone.");
    expect(dialog().textContent).toContain("Also delete its folder, ~/src/storefront");
    expect(dialog().querySelector("input:not([type='checkbox'])")).toBeNull();
    await click(button("Delete"));
    await settle();
    expect(calls.find((c) => c.tool === "project_remove")?.input).toEqual({ machineId: "devbox", projectId: "p1", removeWorktrees: true });
  });

  it("says a plain folder's delete keeps its folder unless ticked, with no branches or pull requests", async () => {
    // No repo of its own: a folder, not a git repo.
    const folder = "/home/w/.fleetd/node/projects/adri";
    answers = [{ ...settings, title: "Adri", workspaceRoot: folder, worktrees: { dir: "/home/w/.fleetd/node/worktrees/p1", worktrees: [] } }];
    await render();
    await click(button("Delete bot…"));
    const text = dialog().textContent;
    expect(text).toContain("Also delete its folder");
    expect(text).toContain("Delete Adri?");
    expect(text).toContain("Its folder stays unless you tick below.");
    expect(text).not.toMatch(/branch|pull request|worktrees its agents/i);
    await click(button("Delete"));
    await settle();
    expect(calls.find((c) => c.tool === "project_remove")?.input).toEqual({ machineId: "devbox", projectId: "p1", removeWorktrees: true });
  });

  it("shows its settings from the workspace's quick answer while its machine is still to answer, and opens Delete once it has", async () => {
    features = ["settings_quick"];
    let machine: () => void = () => undefined;
    machineAnswers = new Promise<void>((r) => (machine = r));
    await render();
    const reads = calls.filter((c) => c.tool === "project_settings_get").map((c) => c.input);
    expect(reads).toContainEqual({ machineId: "devbox", projectId: "p1", machine: false });
    expect(reads).toContainEqual({ machineId: "devbox", projectId: "p1" });
    // Its variables at once; Delete waits for its working copies, with no line while it does.
    expect(document.body.textContent).toContain("https://staging.example");
    expect(button("Delete bot…").disabled).toBe(true);
    expect(document.body.textContent).not.toContain("Delete opens once");
    await act(async () => {
      machine();
      await Promise.resolve();
    });
    await settle();
    expect(button("Delete bot…").disabled).toBe(false);
    await click(button("Delete bot…"));
    expect(dialog().textContent).toContain("fleetd/T1-cart");
  });

  it("keeps Delete off while the machine can't list the worktrees, and refuses when a fresh listing fails", async () => {
    const { worktrees: _, ...offline } = settings;
    answers = [{ ...offline, worktreesUnknown: "devbox is offline." }];
    await render();
    expect(button("Delete bot…").disabled).toBe(true);
    expect(document.body.textContent).toContain("devbox is offline.");
    dom.remount();

    // Listed when the page loaded, gone by the time Delete is clicked: no dialog, and why.
    answers = [settings, { ...offline, worktreesUnknown: "devbox's node did not answer." }];
    await render();
    await click(button("Delete bot…"));
    await settle();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.body.textContent).toContain("devbox's node did not answer.");
    expect(calls.some((c) => c.tool === "project_remove")).toBe(false);
  });
});

describe("Settings → Bots → Instructions & memory", () => {
  it("adds what was Review's Thorough as a line of the instructions, in one click, saved with them", async () => {
    await render("instructions");
    await settle();
    const field = document.querySelector<HTMLTextAreaElement>("textarea");
    expect(field?.value).toBe("Use pnpm.");
    await click(button("Every model reviews every pull request."));
    expect(field?.value).toBe("Use pnpm.\nEvery model reviews every pull request.");
    // Offered only while the text doesn't hold it.
    expect(() => button("Every model reviews every pull request.")).toThrow();
    await click(button("Save"));
    await settle();
    expect(document.body.textContent).toContain("Running leads and agents use these instructions from their next turn.");
    expect(calls.find((c) => c.tool === "prompt_set")?.input).toMatchObject({ id: "instructions", scope: "project", text: "Use pnpm.\nEvery model reviews every pull request." });
  });
});

describe("Settings → Bots → Repos", () => {
  /** The page, then each repo's read, which starts once the project's settings are in. */
  const renderRepos = async () => {
    await render();
    await settle();
  };
  const section = () => {
    const el = document.querySelector<HTMLElement>('section[aria-label="Code"]');
    if (el === null) throw new Error("no repos section");
    return el;
  };

  it("keeps a repo's image controls without setup fields or empty computer sections", async () => {
    repos = [web, api];
    repoAnswers.api = { ...settings, setup: { commands: ["make deps"] }, image: { state: "ready" } };
    await renderRepos();
    expect(document.body.textContent).not.toContain("Computer: web");
    expect(document.body.textContent).toContain("Computer: api");
    expect(button("Rebuild")).toBeDefined();
    expect(document.querySelector('[aria-label="Setup commands"]')).toBeNull();
  });

  it("removes a repo once asked, never the bot's own directory", async () => {
    repos = [web, api];
    await renderRepos();
    const removeIn = (name: string) => [...section().querySelectorAll(`[role="listitem"][aria-label="${name}"] button`)].find((item) => item.textContent === "Remove…") ?? null;
    expect(removeIn("web")).toBeNull();
    await click(removeIn("api") as HTMLElement);
    expect(dialog().textContent).toContain("Remove api from storefront?");
    expect(calls.some((c) => c.tool === "project_repo_remove")).toBe(false);
    await click(button("Remove repo"));
    await settle();
    expect(calls).toContainEqual({ tool: "project_repo_remove", input: { machineId: "devbox", projectId: "p1", name: "api" } });
    expect(section().textContent).toContain("api removed. Its checkout stays at /home/w/src/api on devbox");
  });
});
