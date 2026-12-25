// @vitest-environment happy-dom
// What messages the bots, in Connections: on a self-hosted workspace the sheet neither shows it nor asks the cloud; on
// a cloud workspace it shows each app and key, a key made is shown once in its dialog and gone once that closes,
// and a member sees the list without the controls.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Connection, ConnectorList, ConnectorRequest } from "../../../shared/connector";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider, HubScope, useDataLayer } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { ConnectionsSheet } from "./ConnectionsSheet";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const KEY = "fld_0123456789abcdefghij";
const AT = "2026-10-19T10:00:00.000Z";

let host: HTMLDivElement;
let root: Root;
let list: ConnectorList;
let asked: ConnectorRequest[];

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  asked = [];
  list = {
    address: "https://acme.fleetd.dev/mcp",
    canManage: true,
    connections: [{ id: "con_aaaaaaaa", name: "Claude", via: "oauth", access: "send", bots: null, createdAt: AT, lastUsedAt: AT, webhook: null }],
  };
  (globalThis as { fleetd?: unknown }).fleetd = {
    platform: "linux",
    copy: () => Promise.resolve(),
    openExternal: () => Promise.resolve({ ok: true }),
    cloud: {
      connector: (_hub: string, request: ConnectorRequest) => {
        asked.push(request);
        if (request.op === "list") return Promise.resolve({ ok: true, answer: { op: "list", list } });
        if (request.op === "make") {
          const connection: Connection = { id: "con_bbbbbbbb", name: request.name, via: "key", access: request.access, bots: request.bots, createdAt: AT, lastUsedAt: null, webhook: null };
          list = { ...list, connections: [...list.connections, connection] };
          return Promise.resolve({ ok: true, answer: { op: "make", connection, key: KEY, prompt: `Use ${KEY}` } });
        }
        return Promise.resolve({ ok: false, failure: { code: "", message: "Not in this test." } });
      },
    },
  };
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));

function Scoped({ cloud, children }: { cloud: boolean; children: ReactNode }) {
  const layer = useDataLayer();
  return <HubScope hub={{ id: layer.hub, label: "acme", layer, ...(cloud ? { cloud: true as const } : {}) }}>{children}</HubScope>;
}

const render = async (cloud: boolean) => {
  let listener: (frame: HubFrame) => void = () => undefined;
  const hub: HubApi = {
    call: (tool) => {
      if (tool === "hub_info") return Promise.resolve({ ok: true, output: { version: "1", protocol: 1, busy: [], admin: true } });
      if (tool === "mcp_servers_get") return Promise.resolve({ ok: true, output: { global: [], project: [], projects: [] } });
      return Promise.resolve({ ok: false, error: { code: "unknown_tool", message: "no" } });
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  await act(async () => {
    root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(hub)}>
          <Scoped cloud={cloud}>
            <ConnectionsSheet onClose={() => undefined} />
          </Scoped>
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    listener({ t: "state", state: { phase: "live", hub: "acme.fleetd.dev", protocol: 1 } });
    listener({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [], chats: [] } });
    await new Promise((r) => setTimeout(r, 0));
  });
  await settle();
  await settle();
};

const button = (name: string) => {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent.trim() === name || b.getAttribute("aria-label") === name);
  if (found === undefined) throw new Error(`no button ${name}`);
  return found;
};
const click = async (el: HTMLElement) => {
  await act(async () => {
    el.click();
    await Promise.resolve();
  });
  await settle();
};
const type = async (input: HTMLInputElement, text: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
};

it("shows what messages the bots on a cloud workspace, and a key made only until its dialog closes", async () => {
  await render(true);
  expect(document.querySelector("[aria-label='Can message your bots']")).not.toBeNull();
  expect(document.querySelector("[data-connection='con_aaaaaaaa']")?.textContent).toContain("Claude");
  await click(button("Connect your own agent"));
  expect(document.querySelector("[data-screen='connections.connector']")).not.toBeNull();
  expect(document.querySelector<HTMLInputElement>("input[aria-label='Address']")?.value).toBe("https://acme.fleetd.dev/mcp");
  await click(button("Make a key"));
  await type(document.querySelector<HTMLInputElement>("input[aria-label='Name']") as HTMLInputElement, "deploy-script");
  await click(button("Make key"));
  expect(asked.find((r) => r.op === "make")).toEqual({ op: "make", name: "deploy-script", access: "send", bots: null });
  expect(document.querySelector<HTMLInputElement>("input[aria-label='Key']")?.value).toBe(KEY);
  await click(button("Done"));
  expect(document.body.innerHTML).not.toContain(KEY);
  // Back on the list, the new key's row shows by name; its key is nowhere.
  await click(document.querySelector<HTMLButtonElement>("button[aria-label='Back to Connections']") as HTMLButtonElement);
  expect(document.querySelector("[data-connection='con_bbbbbbbb']")?.textContent).toContain("deploy-script");
  expect(document.body.innerHTML).not.toContain(KEY);
});

it("gives a member the list and the address, without making keys or changing rows", async () => {
  list = { ...list, canManage: false };
  await render(true);
  expect(document.querySelector("button[aria-label='Claude: more']")).toBeNull();
  await click(button("Connect Claude or ChatGPT"));
  expect(document.querySelector<HTMLInputElement>("input[aria-label='Address']")?.value).toBe("https://acme.fleetd.dev/mcp");
  expect([...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "Make a key")).toBe(false);
});

it("shows a calm note when only a webhook fails, and puts the receiver's answer and repair on the app's page", async () => {
  const hook = { url: "https://bots.example.com/fleetd", lastError: "Your receiver answered 401." };
  const stoppedHook = { url: "https://stopped.example.com/fleetd", stopped: "Your receiver answered 410 Gone, so fleetd stopped sending events. Set the address again to start." };
  const made = (id: string, name: string, webhook: Connection["webhook"], lastUsedAt: string | null = AT): Connection => ({ id, name, via: "key", access: "send", bots: null, createdAt: AT, lastUsedAt, webhook });
  list = {
    ...list,
    connections: [
      ...list.connections,
      made("con_bbbbbbbb", "deploy-script", hook),
      made("con_cccccccc", "nightly", null),
      made("con_dddddddd", "unused-app", hook, null),
      made("con_eeeeeeee", "gone-app", stoppedHook),
    ],
  };
  await render(true);
  const rows = [...document.querySelectorAll<HTMLElement>("[data-connection]")];
  expect(rows.map((r) => r.dataset.connection)).toEqual(["con_aaaaaaaa", "con_bbbbbbbb", "con_cccccccc", "con_dddddddd", "con_eeeeeeee"]);
  expect(rows.map((r) => r.querySelector("[role='status']")?.textContent ?? null)).toEqual([
    null,
    "It can message your bots, but isn't told when they answer.",
    null,
    "Not used yet, and isn't told when your bots answer.",
    "It can message your bots, but its webhook was stopped.",
  ]);
  for (const r of [rows[1], rows[3], rows[4]]) {
    expect(r?.querySelector("[role='status']")?.getAttribute("data-tone")).toBe("warning");
  }
  // The list stays calm: no alert banner and no raw 401 on the row itself.
  expect(document.querySelector("[role='alert']")).toBeNull();
  expect(document.querySelector("[data-screen='connections'] h3")?.textContent).toBe("Can message your bots");
  expect(document.body.textContent).not.toContain("401");

  // Pressing Details opens the app's page with the same calm note, the receiver's answer and what to do.
  await click([...(rows[1]?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Details") as HTMLButtonElement);
  expect(document.querySelector("[data-screen='connections.item']")).not.toBeNull();
  const pageStatus = document.querySelector("[data-screen='connections.item'] [role='status']");
  expect(pageStatus?.getAttribute("data-tone")).toBe("warning");
  expect(pageStatus?.textContent).toContain("It can message your bots, but isn't told when they answer.");
  expect(pageStatus?.textContent).toContain("Your receiver answered 401. Ask the app to set its webhook again.");

  // From the page, Change opens the Webhook dialog with the address, Test, and the same note.
  await click(button("Change"));
  expect(document.querySelector<HTMLInputElement>("input[aria-label='Webhook address']")?.value).toBe(hook.url);
  expect(button("Test")).toBeDefined();
});

it("lets a member press Details on a failing webhook to read the app's page without admin buttons", async () => {
  const hook = { url: "https://bots.example.com/fleetd", lastError: "Your receiver answered 401." };
  list = {
    ...list,
    canManage: false,
    connections: [{ id: "con_bbbbbbbb", name: "Grok bot", via: "key", access: "send", bots: null, createdAt: AT, lastUsedAt: AT, webhook: hook }],
  };
  await render(true);
  await click(button("Details"));
  expect(document.querySelector("[data-screen='connections.item']")).not.toBeNull();
  expect(document.body.textContent).toContain("Your receiver answered 401. Ask the app to set its webhook again.");
  expect([...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "Change")).toBe(false);
});

it("goes back from an MCP not saved to the list as it was, on the tile that opened it", async () => {
  await render(true);
  await click(button("Add"));
  const before = document.querySelector("[role='dialog']")?.textContent;
  await click(button("Add a custom MCP"));
  await type(document.querySelector<HTMLInputElement>("input[aria-label='Name']") as HTMLInputElement, "docs");
  await click(button("Back to what you can add"));
  expect(document.querySelector("[role='dialog']")?.textContent).toBe(before);
  expect(document.activeElement).toBe(button("Add a custom MCP"));
});

it("batches per-bot MCP server reads into one call on new hubs and falls back on older hubs", async () => {
  const threads = { running: 0, waiting: 0, idle: 0, failed: 0 };
  const bots = [
    { machineId: "devbox", projectId: "alpha", title: "Alpha", workspaceRoot: "/alpha", lastActivityAt: AT, threads },
    { machineId: "devbox", projectId: "beta", title: "Beta", workspaceRoot: "/beta", lastActivityAt: AT, threads },
    { machineId: "devbox", projectId: "gamma", title: "Gamma", workspaceRoot: "/gamma", lastActivityAt: AT, threads },
  ];
  const ownServer = (projectId: string, name: string) => ({
    scope: { kind: "project", machineId: "devbox", projectId },
    name,
    enabled: true,
    roles: { lead: true, writers: true, reviewers: true },
    transport: { type: "stdio", command: `${name}-mcp` },
    updatedAt: AT,
  });

  const runWith = async (key: string, legacy: boolean) => {
    const mcpCalls: unknown[] = [];
    let listener: (frame: HubFrame) => void = () => undefined;
    const hub: HubApi = {
      call: (tool, input) => {
        if (tool === "hub_info") return Promise.resolve({ ok: true, output: { version: "1", protocol: 1, busy: [], admin: true } });
        if (tool === "project_get") return Promise.resolve({ ok: true, output: { projects: bots } });
        if (tool === "mcp_servers_get") {
          mcpCalls.push(input);
          if (legacy) {
            const p = (input as { project?: { projectId?: string } } | undefined)?.project;
            return Promise.resolve({ ok: true, output: { global: [], project: p?.projectId === "alpha" ? [ownServer("alpha", "alpha-tool")] : [] } });
          }
          return Promise.resolve({
            ok: true,
            output: { global: [], project: [], projects: [ownServer("alpha", "alpha-tool"), ownServer("hidden-bot", "hidden-tool")] },
          });
        }
        return Promise.resolve({ ok: false, error: { code: "unknown_tool", message: "no" } });
      },
      subscribe: (l) => ((listener = l), () => undefined),
      resync: () => Promise.resolve(),
      focus: () => Promise.resolve(),
      chat: () => Promise.resolve(),
    };
    await act(async () => {
      root.render(
        <UiProvider>
          <DataProvider key={key} layer={createDataLayer(hub)}>
            <Scoped cloud={false}>
              <ConnectionsSheet onClose={() => undefined} />
            </Scoped>
          </DataProvider>
        </UiProvider>,
      );
      await Promise.resolve();
    });
    await act(async () => {
      listener({ t: "state", state: { phase: "live", hub: "devbox", protocol: 1 } });
      listener({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: bots, chats: [] } });
      await new Promise((r) => setTimeout(r, 0));
    });
    await settle();
    await settle();
    return mcpCalls;
  };

  const batchedCalls = await runWith("batched", false);
  expect(batchedCalls).toEqual([{ allProjects: true }]);
  expect(document.body.textContent).toContain("alpha-tool");
  expect(document.body.textContent).not.toContain("hidden-tool");
  expect(document.body.textContent).not.toContain("Only hidden-bot");
  expect(document.querySelectorAll("ul[aria-label='Your bots can use'] > li")).toHaveLength(1);

  const legacyCalls = await runWith("legacy", true);
  expect(legacyCalls).toEqual([
    { allProjects: true },
    { project: { machineId: "devbox", projectId: "alpha" } },
    { project: { machineId: "devbox", projectId: "beta" } },
    { project: { machineId: "devbox", projectId: "gamma" } },
  ]);
  expect(document.body.textContent).toContain("alpha-tool");
});
