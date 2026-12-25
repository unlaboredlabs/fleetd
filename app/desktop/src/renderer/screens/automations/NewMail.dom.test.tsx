// @vitest-environment happy-dom
// New mail in a bot's Automations: made from the plus with nothing to fill in, changed to one sender, switched off and
// on, and what it says of a bot with no Google account, of an older hub and of who else reads the chat.
import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import type { Automation, AutomationListOutput, AutomationUpdateInput } from "../../../shared/contracts";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { button, type Call, click, domRoot, fakeHub, LIVE, settle } from "../dom.test-util";
import { ConnectionsSheet } from "../connections/sheet";
import { closeConnections, useConnectionsOpen } from "../connections/state";
import { DetailHost } from "../settings/ListDetail";
import { chooseFromAdd, chooseFromRow } from "../settings/rowMenu.testing";
import { Automations } from "./Automations";
import { MAIL_PROMPT } from "./mailModel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux", fixture: null };
});

const AT = "2026-10-26T10:00:00.000Z";
const BOT = { machineId: "devbox", projectId: "storefront" };
const ONE = [{ name: "google", account: "mara@example.com" }];
const ROW = { automationId: "au_mail01", projectRef: BOT, name: "New mail", prompt: MAIL_PROMPT, mail: { account: "google" }, createdAt: AT, updatedAt: AT } as unknown as Automation;

let calls: Call[];
let rows: Automation[];
beforeEach(() => {
  calls = [];
  rows = [];
});
const dom = domRoot({ after: closeConnections });
const Open = () => <output>{String(useConnectionsOpen())}</output>;
const sent = (tool: string) => calls.filter((c) => c.tool === tool).map((c) => c.input);

/** The bot's Automations on a hub that keeps what is made, changed and paused there. */
const render = async (accounts: AutomationListOutput["mailAccounts"]) => {
  const { hub, push } = fakeHub((tool, input) => {
    if (tool === "automation_create") {
      const { mail, name, prompt } = input as Automation;
      rows = [{ ...ROW, name, prompt, ...(mail === undefined ? {} : { mail }) }];
    }
    if (tool === "automation_update") rows = rows.map((r) => ({ ...r, ...(input as AutomationUpdateInput) }));
    if (tool === "automation_pause") rows = rows.map((r) => ({ ...r, paused: (input as { paused: boolean }).paused }));
    const output =
      tool === "automation_list"
        ? { automations: rows, watchable: [], ...(accounts === undefined ? {} : { mailAccounts: accounts }) }
        : tool === "hub_info"
          ? { version: "0.0.0", protocol: 1, busy: [], admin: true }
          : { automation: rows[0] };
    return Promise.resolve({ ok: true, output });
  }, calls);
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(hub)}>
          <DetailHost>
            <Automations route={{ tab: "automations", for: "devbox/storefront", prompt: null }} />
          </DetailHost>
          <Open />
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    push(LIVE);
    push({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [{ ...BOT, title: "Storefront", workspaceRoot: "/srv/storefront", threads: { running: 0, waiting: 0, idle: 0, failed: 0 }, lastActivityAt: AT }] } });
    await new Promise((r) => setTimeout(r, 0));
  });
  for (let i = 0; i < 3; i++) await settle();
};

const type = (placeholder: string, value: string) =>
  act(async () => {
    const field = document.querySelector<HTMLInputElement>(`input[placeholder^='${placeholder}']`);
    if (field === null) throw new Error(`no field ${placeholder}`);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
const theSwitch = () => {
  const el = document.querySelector<HTMLElement>("[role='switch'][aria-label='New mail']");
  if (el === null) throw new Error("no New mail switch");
  return el;
};

it("is made with the defaults, heard from one address after an edit, and switched off and on", async () => {
  await render(ONE);
  await chooseFromAdd("New automation", "New mail…");
  await click(button("Save"));
  await settle();
  expect(sent("automation_create")).toEqual([{ projectRef: BOT, name: "New mail", prompt: MAIL_PROMPT, mail: { account: "google" }, clientRequestId: expect.any(String) as string }]);
  expect(theSwitch().getAttribute("aria-checked")).toBe("true");
  expect(document.body.textContent).toContain("Primary inbox · mara@example.com");

  await chooseFromRow("New mail", "Edit");
  await click(button("Senders"));
  await click(button("Save"));
  // Nothing is saved until it says who.
  expect(document.body.textContent).toContain("Give at least one address or domain.");
  await type("anna@", "anna@example.com");
  await click(button("Save"));
  await settle();
  expect(sent("automation_update")).toEqual([{ automationId: "au_mail01", mail: { account: "google", from: ["anna@example.com"] } }]);
  expect(document.body.textContent).toContain("From anna@example.com");

  await click(theSwitch());
  await settle();
  expect(theSwitch().getAttribute("aria-checked")).toBe("false");
  await click(theSwitch());
  await settle();
  expect(theSwitch().getAttribute("aria-checked")).toBe("true");
  expect(sent("automation_pause")).toEqual([
    { automationId: "au_mail01", paused: true },
    { automationId: "au_mail01", paused: false },
  ]);
});

it("asks which account only when the bot has several", async () => {
  await render(ONE);
  await chooseFromAdd("New automation", "New mail…");
  expect(document.querySelector("[role='combobox']")).toBeNull();
  dom.remount();
  await render([...ONE, { name: "google-2", account: "hello@example.com" }]);
  await chooseFromAdd("New automation", "New mail…");
  expect(document.querySelector("[role='combobox']")?.textContent).toContain("mara@example.com");
});

it("sends a bot with no Google account to Connections, and an older hub offers none", async () => {
  await render([]);
  await chooseFromAdd("New automation", "New mail…");
  expect(document.body.textContent).toContain("This bot has no Google account to read.");
  expect([...document.querySelectorAll("button")].some((b) => b.textContent === "Save")).toBe(false);
  vi.spyOn(ConnectionsSheet, "preload").mockResolvedValue(undefined as never);
  const at = window.location.hash;
  await click(button("Open Connections"));
  // The sheet itself, over the page it was opened from.
  expect([document.querySelector("output")?.textContent, window.location.hash]).toEqual(["true", at]);
  dom.remount();
  await render(undefined);
  await expect(chooseFromAdd("New automation", "New mail…")).rejects.toThrow("no New mail…");
});

it("says why it stopped, in the row", async () => {
  rows = [{ ...ROW, paused: true, note: "Google was disconnected, so it hears about no mail. Switch it on once the account is back." }];
  await render(ONE);
  expect(document.body.textContent).toContain("Google was disconnected");
  expect(theSwitch().getAttribute("aria-checked")).toBe("false");
});
