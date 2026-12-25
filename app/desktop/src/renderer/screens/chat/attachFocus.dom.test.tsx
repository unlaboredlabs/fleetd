// @vitest-environment happy-dom
// After the paperclip's file window, chosen from or cancelled, the keyboard is in the message box: the next words are
// the message's, and a space doesn't open the file window again. The file can go with no words at all.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { live, project, snapshot } from "../../src/data/fixtures.test-util";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import { ChatScreen } from "./ChatScreen";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "darwin", fixture: null }));

let host: HTMLDivElement;
let root: Root | undefined;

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
  upload = undefined;
  vi.restoreAllMocks();
  host.remove();
});

let upload: Promise<unknown> | undefined;
const calls: { tool: string; input: Record<string, unknown> }[] = [];

const open = async () => {
  calls.length = 0;
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const page = { messages: [], moreBefore: false, moreAfter: false, state: { projectRef: project, needsYou: false, leadWorking: false, lastSeq: 0 } };
  const hub = {
    call: (tool: string, input: Record<string, unknown>) => {
      calls.push({ tool, input });
      if (tool === "attachment_put" && upload !== undefined) return upload as Promise<never>;
      // The send stays out: what the row shows is this app's own.
      if (tool === "chat_send") return new Promise<never>(() => undefined);
      return Promise.resolve({ ok: true, output: tool === "attachment_put" ? { attachmentId: "F1" } : tool === "chat_history" ? page : tool === "hub_info" ? { busy: [] } : tool === "requests_list" ? { requests: [] } : tool === "skills_list" ? { skills: [] } : {} } as never);
    },
    subscribe: (l: typeof send) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  } as unknown as HubApi;
  const layer = createDataLayer(hub);
  layer.start();
  layer.chat.open(`${project.machineId}/${project.projectId}`);
  await act(async () => {
    send(live());
    send(snapshot(5));
    await Promise.resolve();
  });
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
};

it.each(["cancel", "change"])("puts the keyboard back in the message box after %s", async (event) => {
  await open();
  const input = host.querySelector<HTMLInputElement>('input[type="file"]');
  const clip = host.querySelector<HTMLButtonElement>('button[aria-label^="Attach"]');
  const box = host.querySelector("textarea");
  expect(input).not.toBeNull();
  expect(clip).not.toBeNull();
  clip?.focus();
  expect(document.activeElement).toBe(clip);
  act(() => void input?.dispatchEvent(new Event(event, { bubbles: event === "change" })));
  expect(document.activeElement).toBe(box);
});

it("sends a file with no words", async () => {
  await open();
  const input = host.querySelector<HTMLInputElement>('input[type="file"]');
  const send = () => host.querySelector<HTMLButtonElement>('button[aria-label="Send"]');
  expect(send()?.disabled).toBe(true);
  Object.defineProperty(input, "files", { value: [new File(["notes"], "notes.txt", { type: "text/plain" })] });
  act(() => void input?.dispatchEvent(new Event("change", { bubbles: true })));
  await vi.waitFor(() => expect(calls.some((c) => c.tool === "attachment_put")).toBe(true));
  await act(() => new Promise((done) => setTimeout(done, 20)));
  expect(send()?.disabled).toBe(false);
  act(() => send()?.click());
  await vi.waitFor(() => expect(calls.find((c) => c.tool === "chat_send")?.input).toMatchObject({ text: "", attachments: ["F1"] }));
});

it("shows a file sent with no words by name, as sending, until it is up", async () => {
  // Rows draw only in a list with a size.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 500));
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(500);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(500);
  let finish: () => void = () => undefined;
  upload = new Promise((done) => (finish = () => done({ ok: true, output: { attachmentId: "F1" } })));
  await open();
  const input = host.querySelector<HTMLInputElement>('input[type="file"]');
  Object.defineProperty(input, "files", { value: [new File(["notes"], "notes.txt", { type: "text/plain" })] });
  act(() => void input?.dispatchEvent(new Event("change", { bubbles: true })));
  await vi.waitFor(() => expect(calls.some((c) => c.tool === "attachment_put")).toBe(true));
  act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.click());
  await act(() => new Promise((done) => setTimeout(done, 50)));
  const row = () => host.querySelector('[data-entry="message"]');
  expect(row()?.textContent).toContain("notes.txt");
  expect(row()?.querySelector('[aria-label^="Sending"]')).not.toBeNull();
  expect(calls.some((c) => c.tool === "chat_send")).toBe(false);
  finish();
  await vi.waitFor(() => expect(calls.find((c) => c.tool === "chat_send")?.input).toMatchObject({ text: "", attachments: ["F1"] }));
  await act(() => new Promise((done) => setTimeout(done, 50)));
  // The file's own card stands for it now, not its name in a bubble.
  expect(row()?.querySelector("[data-bubble]")).toBeNull();
  expect(row()?.textContent).toContain("notes.txt");
});
