// @vitest-environment happy-dom
import { act } from "react";
import { beforeEach, describe, expect, it } from "vitest";
import type { ChatMessage, SetupChanged } from "../../../shared/contracts";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { SetupChangedLine } from "./SetupChanged";
import { domRoot } from "../dom.test-util";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const project = { machineId: "devbox", projectId: "shop" };
const line = (text: string, setupChanged: SetupChanged) =>
  ({ messageId: "m9", projectRef: project, seq: 9, author: "system", text, createdAt: "2026-11-11T10:00:00.000Z", state: "final", attachments: [], setupChanged }) as ChatMessage;

let calls: { tool: string; input: unknown }[];
let answer: Awaited<ReturnType<HubApi["call"]>>;

beforeEach(() => {
  calls = [];
  answer = { ok: true, output: { ok: true } };
  window.location.hash = "#/";
});
const dom = domRoot();

const render = async (message: ChatMessage) => {
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push({ tool, input });
      return Promise.resolve(answer);
    },
    subscribe: () => () => undefined,
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(hub)}>
          <SetupChangedLine project={project} message={message} changed={message.setupChanged ?? { kind: "title" }} />
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
};

const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === text);
const click = async (text: string) => {
  const b = button(text);
  if (b === undefined) throw new Error(`no button ${text}`);
  await act(async () => {
    b.click();
    await Promise.resolve();
  });
};

describe("a lead's setup change in the chat", () => {

  it("Undo asks the hub to put back what was there, for this line", async () => {
    await render(line("Renamed the bot to Storefront", { kind: "title" }));
    await click("Undo");
    expect(calls).toEqual([{ tool: "project_setup_undo", input: { projectRef: project, messageId: "m9" } }]);
  });
});
