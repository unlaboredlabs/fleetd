// @vitest-environment happy-dom
// A preview card whose server stopped: Open preview finds nothing on the port, the card says "Preview stopped" with
// Restart, and Restart starts the server again and opens the preview; one shared without its command says to ask the
// agent instead.
import { act } from "react";
import { beforeEach, expect, it } from "vitest";
import type { ShareLinkOpenInput, ShareLinkOpenOutput } from "../../../../shared/contracts";
import { createDataLayer, type HubApi } from "../../../src/data/queries";
import { DataProvider } from "../../../src/data/react";
import { UiProvider } from "../../../ui";
import { domRoot } from "../../dom.test-util";
import { PreviewCard } from "./PreviewCard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const opened: string[] = [];
(globalThis as { fleetd?: unknown }).fleetd = {
  platform: "linux",
  openExternal: (url: string) => (opened.push(url), Promise.resolve({ ok: true })),
};

const dom = domRoot();
const LINK = {
  name: "k7f3q9m2x8ab",
  port: 3917,
  machineId: "devbox",
  label: "The shop",
  url: "https://k7f3q9m2x8ab.preview.example.com",
  createdAt: "2026-12-11T10:00:00.000Z",
  expiresAt: "2026-12-11T12:00:00.000Z",
  createdBy: { kind: "agent", name: "An agent" },
};
let asked: ShareLinkOpenInput[] = [];
let answers: ShareLinkOpenOutput[] = [];
beforeEach(() => {
  asked = [];
  opened.length = 0;
});

const render = async () => {
  const hub: HubApi = {
    call: (tool: string, input: unknown) => {
      if (tool === "share_links_list") return Promise.resolve({ ok: true, output: { links: [LINK] } });
      if (tool === "share_link_open") {
        asked.push(input as ShareLinkOpenInput);
        return Promise.resolve({ ok: true, output: answers.shift() ?? {} });
      }
      return Promise.resolve({ ok: true, output: {} });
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
          <PreviewCard preview={{ name: LINK.name, port: LINK.port, label: LINK.label }} />
        </DataProvider>
      </UiProvider>,
    );
    await new Promise((r) => setTimeout(r, 0));
  });
};
const button = (text: string) => [...dom.host.querySelectorAll("button")].find((b) => b.textContent.trim() === text);
const click = async (text: string) => {
  const el = button(text);
  if (!el) throw new Error(`no ${text} button in: ${dom.host.textContent}`);
  await act(async () => {
    el.click();
    await new Promise((r) => setTimeout(r, 0));
  });
};

it("says the preview stopped instead of opening it, and Restart brings it back", async () => {
  answers = [{ stopped: true, restartable: true }, { url: `${LINK.url}/enter?code=one` }];
  await render();
  expect(dom.host.textContent).toContain("3917");
  await click("Open preview");
  expect(opened).toEqual([]);
  expect(dom.host.textContent).toContain("Preview stopped");
  expect(dom.host.querySelector("[data-stopped]")).not.toBeNull();
  await click("Restart");
  expect(asked).toEqual([{ name: LINK.name }, { name: LINK.name, restart: true }]);
  expect(opened).toEqual([`${LINK.url}/enter?code=one`]);
  expect(dom.host.textContent).not.toContain("Preview stopped");
  expect(button("Open preview")).toBeDefined();
});

it("says why a Restart didn't bring it back", async () => {
  answers = [{ stopped: true, restartable: true }, { stopped: true, restartable: true, why: "The command exited before its port answered." }];
  await render();
  await click("Open preview");
  await click("Restart");
  expect(dom.host.textContent).toContain("Preview stopped");
  expect(dom.host.textContent).toContain("The command exited before its port answered.");
  expect(button("Restart")).toBeDefined();
});

it("without the command that starts it, says to ask the agent", async () => {
  answers = [{ stopped: true, restartable: false }];
  await render();
  await click("Open preview");
  expect(dom.host.textContent).toContain("Preview stopped");
  expect(dom.host.textContent).toContain("Ask the agent to share it again");
  expect(button("Restart")).toBeUndefined();
  expect(asked).toEqual([{ name: LINK.name }]);
});
