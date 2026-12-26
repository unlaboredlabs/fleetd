// @vitest-environment happy-dom
// A question's choices are read whole at any width, and one that asks for a service shows that service's Connect button
// until it is connected, in words or not.
import { expect, it, vi } from "vitest";
import type { ChatPart } from "../../../shared/contracts";
import type { ChatItem } from "../../src/data/chat";
import { project } from "../../src/data/fixtures.test-util";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { ConnectionsSheet } from "../connections/sheet";
import { closeConnections, useConnectionsOpen } from "../connections/state";
import { button, click, domRoot, fakeHub } from "../dom.test-util";
import { BubbleActionsContext } from "./actions";
import { Ask } from "./blocks/Ask";
// Its button is a chunk of its own: there already, so the test doesn't race it.
import "./blocks/ConnectAction";
import { askAnswer, bubblesOf, isWide } from "./bubbles";

vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "darwin", fixture: null }));

const root = domRoot({ after: closeConnections });
const Open = () => <output>{String(useConnectionsOpen())}</output>;
const replyTo = { messageId: "m1", part: 0 };
const show = (node: React.ReactNode) =>
  root.render(
    <DataProvider layer={createDataLayer(fakeHub(() => Promise.resolve({ ok: true, output: {} })).hub)}>
      <BubbleActionsContext.Provider value={{ project, send: () => undefined, reply: () => undefined, show: () => undefined }}>
        {node}
        <Open />
      </BubbleActionsContext.Provider>
    </DataProvider>,
  );

it("wraps a choice rather than cutting it", async () => {
  const choice = "Send it to the whole team now, with the numbers from last week (Recommended)";
  await show(<Ask ask={{ question: "Who gets it?", options: [choice, "Nobody"] }} answer={undefined} replyTo={replyTo} />);
  expect(button(choice).className).toContain("wrap");
  // The chat's whole width is a question's, and a preview's: beside a panel, a share of it breaks words in two.
  const wide = (block: object) => bubblesOf({ id: "m1", author: "lead", kind: "message", text: "x", state: "sent", message: { parts: [{ start: 0, end: 1, block }] } } as never).map(isWide);
  expect(wide({ v: 1, kind: "ask", question: "Who gets it?", options: [choice, "Nobody"] })).toEqual([true]);
  expect(wide({ v: 1, kind: "preview", name: "k7p2m4q9x3wd" })).toEqual([true]);
});

it("opens Connections at the service a bot asks for", async () => {
  vi.spyOn(ConnectionsSheet, "preload").mockResolvedValue(undefined as never);
  await show(<Ask ask={{ question: "To mail your report", connect: "google" }} answer={undefined} replyTo={replyTo} />);
  expect([...root.host.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Connect Google", "Dismiss"]);
  await click(button("Connect Google"));
  expect(root.host.querySelector("output")?.textContent).toBe("google");
});

it("keeps the button after words, and says once the service is connected", () => {
  const items = (part: Partial<ChatPart>, connect = "google"): ChatItem[] => [
    { id: "m1", author: "lead", kind: "message", text: "x", state: "sent", message: { parts: [{ start: 0, end: 1, block: { v: 1, kind: "ask", question: "To mail it", connect }, ...part }] } } as never,
    { id: "m2", author: "human", kind: "message", text: "ok", state: "sent" } as never,
  ];
  expect(askAnswer(items({}), 0, 0, undefined)).toBeUndefined();
  expect(askAnswer(items({ dismissed: true, connected: true }), 0, 0, undefined)).toBe("Google is connected");
  expect(askAnswer(items({ dismissed: true }), 0, 0, undefined)).toBe("Closed");
  // A service this build doesn't know has no button here: the card shows as its words.
  expect(bubblesOf(items({}, "later")[0] as ChatItem)[0]?.kind).toBe("text");
});
