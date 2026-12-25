// @vitest-environment happy-dom
// ⌘K finds what the bots made and said: reports, files and messages holding the words, each opening where it is; a
// workspace that can't search them is never asked, and a failed search says so.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FleetStatus, WorkspaceFindOutput } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { AT, live } from "../../src/data/fixtures.test-util";
import { createHubSet } from "../../src/data/hubs";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider, HubsProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { Palette } from "./Palette";
import { registerCommands } from "./registry";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "linux", fixture: null }));

const CLUB = { machineId: "devbox", projectId: "club" } as const;
const snapshot: HubFrame = {
  t: "snapshot",
  snapshot: {
    cursor: 1,
    attention: [],
    machines: [{ machineId: "devbox", name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: AT, tags: [] }],
    projects: [{ ...CLUB, title: "Swim club", workspaceRoot: "/home/dev/club", lastActivityAt: AT, threads: { running: 0, waiting: 0, idle: 1, failed: 0 } }],
  } satisfies FleetStatus,
};

const FOUND: WorkspaceFindOutput = {
  reports: [{ name: "hall-hire", projectRef: CLUB, title: "Hall hire", titleMarks: [], format: "md", version: 2, at: AT, line: { text: "what the landlord asks for", marks: [[9, 17]] } }],
  files: [{ projectRef: CLUB, file: { attachmentId: "F4", name: "landlord-slides.pptx", mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", bytes: 900, at: AT }, nameMarks: [[0, 8]] }],
  messages: [{ projectRef: CLUB, hit: { messageId: "m7", seq: 7, author: "lead", createdAt: AT, text: "The slides for the landlord are ready", marks: [[19, 27]] } }],
};

const calls: Record<string, unknown>[] = [];
let answer: () => unknown = () => ({ ok: true, output: FOUND });
let features: string[] = ["workspace_find"];
let host: HTMLDivElement;
let root: Root;
let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
const hub: HubApi = {
  call: (tool, input) => {
    if (tool !== "workspace_find") return Promise.resolve({ ok: true, output: {} } as never);
    calls.push(input as Record<string, unknown>);
    return Promise.resolve(answer() as never);
  },
  subscribe: (l) => ((send = l), () => undefined),
  resync: () => Promise.resolve(),
  focus: () => Promise.resolve(),
  chat: () => Promise.resolve(),
};

beforeEach(() => {
  calls.length = 0;
  features = ["workspace_find"];
  answer = () => ({ ok: true, output: FOUND });
  window.location.hash = "";
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

const open = async (query: string, wait = 200) => {
  const layer = createDataLayer(hub);
  act(() =>
    root.render(
      <UiProvider>
        <DataProvider layer={layer}>
          <Palette initialQuery={query} />
        </DataProvider>
      </UiProvider>,
    ),
  );
  act(() => {
    send(live(features));
    send(snapshot);
  });
  await act(() => new Promise((done) => setTimeout(done, wait)));
};
const rows = () => [...document.querySelectorAll<HTMLElement>("[role=option]")];

it("lists reports, files and messages holding the words, under their own names, with the words marked", async () => {
  await open("landlord");
  expect(calls).toEqual([{ words: "landlord", limit: 5 }]);
  expect([...document.querySelectorAll("[role=presentation]")].map((g) => g.textContent)).toEqual(["Reports", "Files", "Messages"]);
  expect(rows().map((r) => r.querySelector("mark")?.textContent)).toEqual(["landlord", "landlord", "landlord"]);
  expect(rows()[0]?.textContent).toContain("Swim club");
  expect(rows()[0]?.textContent).toContain("what the landlord asks for");
});

it.each([
  ["Hall hire", "#/project/devbox/club/artifacts/hall-hire"],
  ["landlord-slides.pptx", "#/project/devbox/club/artifacts/file/F4"],
  ["The slides for the landlord", "#/project/devbox/club?message=m7"],
])("opens %s where it is", async (title, hash) => {
  await open("landlord");
  act(() => rows().find((r) => r.textContent.includes(title))?.click());
  expect(window.location.hash).toBe(hash);
});

it("asks nothing of a workspace that can't search them, nor for one letter", async () => {
  features = [];
  await open("landlord");
  expect(calls).toEqual([]);
  expect(document.body.textContent).toContain("Nothing matches.");
  act(() => root.unmount());
  root = createRoot(host);
  features = ["workspace_find"];
  await open("l");
  expect(calls).toEqual([]);
});

it("asks on the key itself, without waiting for a pause", async () => {
  await open("landlord", 0);
  expect(calls).toHaveLength(1);
});

it("says so when the search fails, rather than that nothing matches", async () => {
  answer = () => ({ ok: false, error: { code: "INTERNAL", message: "down" } });
  await open("landlord");
  expect(document.body.textContent).toContain("Couldn’t search messages, files and reports.");
  expect(document.body.textContent).not.toContain("Nothing matches.");
});

// Words in a row, in one message of a bot; everything else holds them apart.
const message = (projectId: string, messageId: string, text: string): WorkspaceFindOutput["messages"][number] => ({ projectRef: { machineId: "devbox", projectId }, hit: { messageId, seq: 1, author: "lead", createdAt: AT, text, marks: [] } });
const LOOSE: WorkspaceFindOutput = {
  reports: [{ name: "spring", projectRef: { machineId: "devbox", projectId: "shop" }, title: "Festival stalls by lantern light", titleMarks: [], format: "md", version: 1, at: AT }],
  files: [],
  messages: [message("shop", "loose", "A festival with one lantern")],
};

it("puts the words in a row first, whatever kind holds them, so Enter opens that", async () => {
  window.location.hash = "#/project/devbox/club";
  answer = () => ({ ok: true, output: { ...LOOSE, messages: [message("shop", "theirs", "The lantern festival is off"), message("club", "ours", "Our lantern festival is on"), ...LOOSE.messages] } });
  await open("lantern festival");
  expect(calls).toEqual([{ words: "lantern festival", limit: 5, near: CLUB }]);
  expect([...document.querySelectorAll("[role=presentation]")].map((g) => g.textContent)).toEqual(["Messages", "Reports"]);
  expect(rows().map((r) => r.textContent.slice(0, 12))).toEqual(["Our lantern ", "The lantern ", "A festival w", "Festival sta"]);
  act(() => void document.querySelector("input")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(window.location.hash).toBe("#/project/devbox/club?message=ours");
});

it("runs the command just typed, not what the words before it found, while the answer is on its way", async () => {
  const run = vi.fn();
  const off = registerCommands([{ id: "go.settings", title: "Settings", group: "go-to", run }]);
  answer = () => {
    const messages = calls.at(-1)?.["words"] === "lantern festival" ? [message("club", "ours", "Our lantern festival is on")] : [];
    return new Promise((done) => setTimeout(() => done({ ok: true, output: { reports: [], files: [], messages } }), 180));
  };
  await open("lantern festival", 400);
  expect(rows()[0]?.textContent).toContain("Our lantern festival");
  const input = document.querySelector("input");
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "settings");
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });
  // The last answer is still listed, under the command.
  expect(rows().map((r) => r.textContent.slice(0, 12))).toEqual(["Settings", "Our lantern "]);
  act(() => void input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(run).toHaveBeenCalledOnce();
  off();
});

it("among equals, puts the open workspace's before another's", async () => {
  const asked: [string, unknown][] = [];
  const sends = new Map<string, Parameters<HubApi["subscribe"]>[0]>();
  const layerOf = (id: string) =>
    createDataLayer(
      {
        ...hub,
        call: (tool, input) => {
          if (tool !== "workspace_find") return Promise.resolve({ ok: true, output: {} } as never);
          asked.push([id, (input as { near?: unknown }).near]);
          return Promise.resolve({ ok: true, output: { reports: [], files: [], messages: [message("shop", id, `From ${id}: the lantern festival`), message("shop", `${id}-loose`, `Loose ${id}: a festival, a lantern`)] } } as never);
        },
        subscribe: (l) => (sends.set(id, l), () => undefined),
      },
      Date.now,
      id,
    );
  const list = ["home", "away"].map((id) => ({ id, label: id, hub: `https://${id}.example` }));
  const hubs = createHubSet({ hubs: { list: () => Promise.resolve([]), subscribe: () => () => undefined } } as unknown as Pick<Window["fleetd"], "hub" | "hubs">, list, layerOf);
  window.location.hash = "#/project/devbox/club?at=away";
  act(() =>
    root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(hub)}>
          <HubsProvider hubs={hubs}>
            <Palette initialQuery="lantern festival" />
          </HubsProvider>
        </DataProvider>
      </UiProvider>,
    ),
  );
  act(() => {
    for (const to of sends.values()) {
      to(live(["workspace_find"]));
      to(snapshot);
    }
  });
  await act(() => new Promise((done) => setTimeout(done, 200)));
  // Only the open workspace has the open bot.
  expect(asked).toEqual([["home", undefined], ["away", CLUB]]);
  expect(rows().map((r) => r.querySelector("[title]")?.getAttribute("title") ?? r.textContent.split(":")[0])).toEqual(["From away", "From home", "Loose away", "Loose home"]);
});
