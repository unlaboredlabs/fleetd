// @vitest-environment happy-dom
// Settings' Hub group (D211): the Setup guide first, always, which opens the first run's guide again, then People,
// Machines (Updates under them), Providers, GitHub, Every project (Agents, Instructions, Vault); Machines a list with
// Add machine and recordings, each machine's role, screens and caps on its own page; the GitHub App on GitHub's own
// page (Hub accounts, a page once, opens there); and the hub-wide instructions, MCP
// servers and skills on Every project's pages, the hub-wide built-in prompts a page opened from the foot of its
// Instructions and saved hub-wide. A project's pages keep its own: its built-in prompts never offer a hub-wide save,
// and its Instructions are a project's.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { Prompts } from "../settings/Prompts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-10-19T10:00:00.000Z";
const owner = { personId: "p_aaaaaaaa", name: "Sam Rivera", role: "owner" as const, createdAt: AT };

const snapshot: HubFrame = {
  t: "snapshot",
  snapshot: {
    cursor: 1,
    attention: [],
    machines: [],
    projects: [
      { machineId: "devbox", projectId: "storefront", title: "storefront", workspaceRoot: "/home/w/src/storefront", threads: { running: 0, waiting: 0, idle: 0, failed: 0 }, lastActivityAt: AT },
    ],
  },
};

let host: HTMLDivElement;
let root: Root;
let calls: Array<{ tool: string; input: Record<string, unknown> }>;
/** The prompts the hub has: id → whether a project may have its own text. */
let prompts: Record<string, boolean>;
/** The prompts edited on the hub: id → the level of its edit. */
let edited: Record<string, "global" | "project">;
/** The edited prompts whose built-in text changed since. */
let stale: ReadonlySet<string>;
/** sandbox_get's answer; undefined: not faked (no provider shown). */
let sandbox: unknown;
/** setup_list's steps: none unless a test names some. */
let setupSteps: unknown[];

const version = (id: string, text: string) => ({ ref: `${id}@1`, text });

/** prompt_get and prompt_set as the hub answers them: fleetd's built-in texts, but for what `edited` names. */
function promptAnswer(tool: string, input: Record<string, unknown>) {
  const id = input["id"];
  if (tool === "prompt_set") return { ok: true, output: { ref: `${String(id)}@2`, scope: input["scope"], warnings: [] } };
  const one = (pid: string) => ({ id: pid, title: pid, kind: pid === "instructions" ? "instructions" : "start", group: "lead", sentWhen: "lead start" });
  if (typeof id !== "string") {
    return { ok: true, output: { prompts: Object.keys(prompts).map((pid) => ({ ...one(pid), scope: edited[pid] ?? "default", defaultRef: `${pid}@1`, stale: stale.has(pid) })), orphans: [] } };
  }
  const text = id === "instructions" ? "" : `The ${id} text.`;
  const level = edited[id];
  const mine = level ? { ref: `${id}@e`, text: `The ${id} text, edited.` } : undefined;
  return {
    ok: true,
    output: {
      prompt: {
        ...one(id),
        perProject: prompts[id] ?? true,
        default: version(id, text),
        ...(level && mine ? { [level]: { ...mine, base: stale.has(id) ? `${id}@0` : `${id}@1` } } : {}),
        scope: level ?? "default",
        effective: mine ?? version(id, text),
        ...(level && mine && stale.has(id)
          ? { stale: { scope: level, base: { ref: `${id}@0`, text: `The old ${id} text.` }, current: version(id, text), yours: mine, merged: `The ${id} text, both.`, conflicts: false } }
          : {}),
        placeholders: [],
        safetyRules: [],
        warnings: [],
      },
    },
  };
}

beforeEach(() => {
  setupSteps = [];
  calls = [];
  prompts = { "lead.start": true, "task.brief.write": true, instructions: true };
  edited = {};
  stale = new Set();
  sandbox = undefined;
  vi.stubGlobal("fleetd", { platform: "linux", fixture: null, openExternal: () => Promise.resolve({ ok: true }), system: { hostName: () => Promise.resolve("devbox") },
    // Add machine, on Machines: this computer isn't one of the hub's, and nothing is joining.
    machines: { thisComputer: () => new Promise(() => undefined), joinHereState: () => new Promise(() => undefined), onJoinHere: () => () => undefined },
    // Updates: nothing to say.
    updates: { subscribe: () => () => undefined, state: () => new Promise(() => undefined) },
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  window.location.hash = "";
});

const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));

const render = async (node: React.ReactNode) => {
  let listener: (frame: HubFrame) => void = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      const args = input as Record<string, unknown>;
      calls.push({ tool, input: args });
      if (tool === "prompt_get" || tool === "prompt_set") return Promise.resolve(promptAnswer(tool, args) as never);
      const output =
        tool === "hub_info"
          ? { version: "0.0.0", protocol: 1, busy: [], me: owner, admin: true }
          : tool === "setup_list"
            ? { steps: setupSteps, requiredLeft: 2 }
            : tool === "github_app_get"
              ? { permissions: [], authorizeUrl: "https://github.com/login/oauth/authorize", people: [] }
            : tool === "mcp_servers_get"
              ? { global: [] }
              : tool === "skills_list"
                ? { skills: [] }
                : tool === "machine_roles_get"
                  ? { machines: [] }
                  : tool === "sandbox_get"
                    ? sandbox
                    : undefined;
      return Promise.resolve(output === undefined ? { ok: false, error: { code: "not_found", message: `${tool} isn't faked` } } : { ok: true, output });
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  await act(async () => {
    root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(hub)}>{node}</DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    listener({ t: "state", state: { phase: "live", hub: "devbox:4790", protocol: 1 } });
    listener(snapshot);
    await new Promise((r) => setTimeout(r, 0));
  });
  for (let i = 0; i < 4; i++) await settle();
};
const button = (text: string, within: ParentNode = document) => {
  const b = [...within.querySelectorAll("button")].find((x) => x.textContent.trim() === text || x.textContent.trim().startsWith(`${text} `));
  if (b === undefined) throw new Error(`no button ${text}`);
  return b;
};
const click = async (el: HTMLElement) => {
  await act(async () => {
    el.click();
    await Promise.resolve();
  });
  for (let i = 0; i < 3; i++) await settle();
};
const type = async (el: HTMLTextAreaElement, text: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
  await settle();
};
const sent = (tool: string) => calls.filter((c) => c.tool === tool && c.input["dryRun"] !== true).map((c) => c.input);

it("keeps a bot's built-in prompts to its own: a hub-wide edit shows as the text in effect, and a save lands on the bot", async () => {
  edited = { "lead.start": "global" };
  window.location.hash = "#/settings/prompts?prompt=lead.start&for=devbox/storefront";
  await render(<Prompts route={{ tab: "prompts", prompt: "lead.start", for: "devbox/storefront" }} />);
  expect(host.textContent).toContain("In effect: the workspace-wide edit. Saving changes it for storefront only.");
  // The hub-wide edit is not the project's to reset.
  expect([...host.querySelectorAll("button")].some((b) => b.textContent.trim() === "Reset to the built-in")).toBe(false);
  const editor = host.querySelector<HTMLTextAreaElement>("[data-text='code'] textarea");
  if (editor === null) throw new Error("no editor");
  await type(editor, `${editor.value}\nOne more line.`);
  await click(button("Save"));
  expect(sent("prompt_set")).toEqual([expect.objectContaining({ id: "lead.start", scope: "project", projectRef: { machineId: "devbox", projectId: "storefront" } })]);
});
