// @vitest-environment happy-dom
// `$` in the message box lists the bot's skills over it, and Return writes the one picked.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { live, project, snapshot } from "../../src/data/fixtures.test-util";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import { ChatScreen } from "./ChatScreen";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "darwin", fixture: null }));

let host: HTMLDivElement;
let root: Root | undefined;

beforeAll(() => import("./SkillList"));
beforeEach(() => {
  window.localStorage.clear();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  host = document.createElement("div");
  document.body.appendChild(host);
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host.remove();
});

const open = async () => {
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const page = { messages: [], moreBefore: false, moreAfter: false, state: { projectRef: project, needsYou: false, leadWorking: false, lastSeq: 0 } };
  const hub = {
    call: (tool: string) => Promise.resolve({ ok: true, output: tool === "chat_history" ? page : tool === "hub_info" ? { busy: [] } : tool === "requests_list" ? { requests: [] } : tool === "skills_list" ? { skills: [{ name: "deploy", description: "Ships it" }, { name: "digest", description: "Sums up" }] } : {} } as never),
    subscribe: (l: typeof send) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
  } as unknown as HubApi;
  const layer = createDataLayer(hub);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <DataProvider layer={layer}>
        <TooltipProvider>
          <ChatScreen project={project} />
        </TooltipProvider>
      </DataProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    send(live());
    send(snapshot(5));
    await Promise.resolve();
  });
};

it("lists the skills that fit, moves with the arrows and writes the one picked", async () => {
  await open();
  const box = host.querySelector("textarea");
  if (box === null) throw new Error("no box");
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box, "$d");
    box.setSelectionRange(2, 2);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const shown = () => [...host.querySelectorAll('[role="listbox"][aria-label="Skills"] [role="option"]')].map((o) => [o.textContent, o.getAttribute("aria-selected")]);
  await act(() => new Promise<void>((r) => { setTimeout(r, 20); }));
  expect(shown()).toEqual([["$deployShips it", "true"], ["$digestSums up", "false"]]);
  const press = (key: string) => act(() => void box.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
  press("ArrowDown");
  expect(shown().map(([, on]) => on)).toEqual(["false", "true"]);
  press("Enter");
  expect(box.value).toBe("$digest ");
  expect(shown()).toEqual([]);
});
