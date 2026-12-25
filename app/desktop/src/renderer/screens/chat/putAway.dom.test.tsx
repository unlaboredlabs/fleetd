// @vitest-environment happy-dom
// A bot archived or deleted while its chat is open: the message field gives way to who did it.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProjectSummary } from "../../../shared/contracts";
import { AT, event, live, project, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import { ChatScreen } from "./ChatScreen";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "darwin", fixture: null }));

const ASK = "Which shop first?";
const SAID = { messageId: "m1", projectRef: project, seq: 1, author: "lead", state: "final", text: "The sale is live", createdAt: AT };
const ASKED = { ...SAID, messageId: "m2", seq: 2, text: ASK, parts: [{ start: 0, end: ASK.length, block: { v: 1, kind: "ask", question: ASK, options: ["Berlin", "Paris"] } }] };
const ADA = { personId: "p_ada", name: "Ada" };
const MAX = { personId: "p_max", name: "Max" };
let host: HTMLDivElement;
let root: Root;
let send: Parameters<HubApi["subscribe"]>[0];
let calls: Array<[string, unknown]>;
/** The hub forgot the bot: its chat reads back empty. */
let forgot: boolean;

beforeEach(async () => {
  calls = [];
  forgot = false;
  // Room for the list to draw its rows in.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 500));
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(500);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(500);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push([tool, input]);
      const output =
        tool === "chat_history"
          ? {
              messages: forgot ? [] : [SAID],
              moreBefore: false,
              moreAfter: false,
              state: { projectRef: project, needsYou: false, leadWorking: false, lastSeq: 1 },
            }
          : tool === "hub_info"
            ? { busy: [], me: { ...MAX, role: "member", createdAt: AT } }
            : tool === "project_archive"
              ? { project: listed({}) }
              : {};
      return Promise.resolve({ ok: true, output } as never);
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(hub);
  act(() => {
    root.render(
      <DataProvider layer={layer}>
        <TooltipProvider>
          <ChatScreen project={project} />
        </TooltipProvider>
      </DataProvider>,
    );
  });
  act(() => {
    send(live());
    send(shows({}));
    layer.chat.open("devbox/storefront");
  });
  await vi.waitFor(() => expect(host.querySelector("[data-composer] textarea")).not.toBeNull());
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const first = snapshot(1);
if (first.t !== "snapshot") throw new Error("expected a snapshot");
const { snapshot: base } = first;
const listed = (more: Partial<ProjectSummary>): ProjectSummary => ({ ...(base.projects[0] as ProjectSummary), ...more });
const shows = (more: Partial<ProjectSummary> | null) => ({ ...first, snapshot: { ...base, projects: more === null ? [] : [listed(more)] } });
const said = () => host.querySelector("[data-put-away]")?.textContent;

it("says who archived it, with the way back, and takes messages again once it is brought back", async () => {
  act(() => send(shows({ archivedAt: AT, archivedBy: ADA })));
  expect(said()).toBe("Ada archived this botBring back");
  expect(host.querySelector("[data-composer]")).toBeNull();
  await act(async () => {
    host.querySelector<HTMLButtonElement>("[data-put-away] button")?.click();
    await Promise.resolve();
  });
  expect(calls.find(([tool]) => tool === "project_archive")?.[1]).toEqual({ ...project, archived: false });
  act(() => send(shows({})));
  expect(host.querySelector("[data-composer] textarea")).not.toBeNull();
  // Its lead archives with no person to name; your own is yours.
  act(() => send(shows({ archivedAt: AT })));
  expect(said()).toContain("This bot is archived");
  act(() => send(shows({ archivedAt: AT, archivedBy: MAX })));
  await vi.waitFor(() => expect(said()).toContain("You archived this bot"));
});

it("says who deleted it, after the list loses it, in place of the message field", async () => {
  await vi.waitFor(() => expect(host.textContent).toContain("The sale is live"));
  forgot = true;
  act(() => send(event(2, "project.removed", { title: "storefront", by: ADA })));
  // The machine's own removal after it names nobody, and takes nothing back.
  act(() => send(event(3, "project.removed", { title: "storefront" })));
  await act(async () => {
    send(shows(null));
    await new Promise((r) => setTimeout(r, 20));
  });
  expect(said()).toBe("Ada deleted this botBack to bots");
  // What was said stays to be read.
  expect(host.textContent).toContain("The sale is live");
  expect(host.querySelector("[data-head]")?.textContent).toContain("storefront");
  expect(host.querySelector("[data-composer]")).toBeNull();
});

const labels = () => [...host.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")].map((b) => b.textContent);

it("asks for no words once it is put away: no starters, and its questions take no answer", async () => {
  const starter = "Draft a launch checklist.";
  await vi.waitFor(() => expect(labels()).toContain(starter));
  act(() => send(shows({ archivedAt: AT, archivedBy: ADA })));
  expect(labels()).not.toContain(starter);
  act(() => send(shows({})));
  expect(labels()).toContain(starter);
  // The hub's frames start over with each snapshot: its next event is 2.
  act(() => send(event(2, "chat.message", { ...ASKED, message: ASKED })));
  await vi.waitFor(() => expect(labels()).toEqual(expect.arrayContaining(["Berlin", "Paris", "Dismiss"])));
  act(() => send(shows({ archivedAt: AT, archivedBy: ADA })));
  expect(host.textContent).toContain(ASK);
  for (const gone of ["Berlin", "Paris", "Dismiss"]) expect(labels()).not.toContain(gone);
  expect(labels()).toContain("Bring back");
});
