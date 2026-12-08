// @vitest-environment happy-dom
// Settings › Accounts › OpenAI: a sign-in whose link never comes ends in a plain reason and Try again, never a row
// left on its waiting words; Try again starts the same sign-in, and its link shows.
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ModelAccountsGetOutput } from "../../../shared/contracts";
import type { CallOutcome, HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider, HubScope, useDataLayer } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { ModelAccountSettings } from "./ModelAccount";
import { click, domRoot, settle } from "../dom.test-util";
import { chooseFromRow, menuItems, openRowMenu } from "./rowMenu.testing";
import { WHY_COMPUTER } from "../../../shared/signInWait";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-12-08T10:00:00.000Z";
const LINK = "https://auth.openai.com/oauth/authorize?client_id=devbox";
const notConnected: ModelAccountsGetOutput = {
  provider: "openai",
  settings: { membersUseHubApi: true },
  leadsRunOn: { kind: "account", account: { kind: "hub" } },
  me: { person: { personId: "p_cccccccc", name: "Bob Okafor" }, mayUseHubApi: false, runsOn: { kind: "machine_login" } },
};

/** Bob, signed in with ChatGPT Plus on devbox. */
const connected: ModelAccountsGetOutput = {
  ...notConnected,
  me: {
    person: { personId: "p_cccccccc", name: "Bob Okafor" },
    mayUseHubApi: false,
    subscription: { connectedAt: AT, plan: "ChatGPT Plus", sealedOn: [{ machineId: "devbox", fingerprint: "5d0c2e91" }] },
    runsOn: { kind: "account", account: { kind: "person", personId: "p_cccccccc" } },
  },
};

let accounts: ModelAccountsGetOutput;
let signIns: unknown[];
/** model_signin's answers, in turn; one left unresolved holds the row on its waiting words. */
let answers: Array<(resolve: (o: CallOutcome) => void) => void>;

beforeEach(() => {
  signIns = [];
  answers = [];
  accounts = notConnected;
  vi.stubGlobal("fleetd", { platform: "linux", fixture: null });
});
afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});
const dom = domRoot();

/** The row on a fleetd cloud workspace, as the web app has it. */
function OnCloud() {
  const layer = useDataLayer();
  return (
    <HubScope hub={{ id: layer.hub, label: "acme", layer, cloud: true }}>
      <ModelAccountSettings provider="openai" reveal="openai" />
    </HubScope>
  );
}

const DEVBOX = { machineId: "devbox", name: "devbox", nodeVersion: "1", status: "online" as const, lastSeenAt: AT, tags: [] };
/** fleetd's computers, as a cloud workspace's hub lists them. */
const RUNNER = { ...DEVBOX, machineId: "hosted", name: "fleetd's computers", runner: true };

/** `cloud`: on a fleetd cloud workspace, whose machines are `machines`. */
const render = async (cloud = false, machines: unknown[] = [DEVBOX]) => {
  let listener: (frame: HubFrame) => void = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      if (tool === "model_signin") {
        signIns.push(input);
        const next = answers.shift();
        return new Promise((resolve) => next?.(resolve));
      }
      return Promise.resolve({ ok: true, output: tool === "model_accounts_get" ? accounts : {} });
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(hub)}>
          {cloud ? <OnCloud /> : <ModelAccountSettings provider="openai" reveal="openai" />}
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    listener({ t: "state", state: { phase: "live", hub: "devbox:4790", protocol: 1 } });
    listener({
      t: "snapshot",
      snapshot: { cursor: 1, attention: [], projects: [], machines } as never,
    });
    await new Promise((r) => setTimeout(r, 0));
  });
  for (let i = 0; i < 3; i++) await settle();
};

const button = (text: string) => {
  const b = [...document.querySelectorAll("button")].find((x) => x.textContent.trim() === text);
  if (b === undefined) throw new Error(`no button ${text}`);
  return b;
};

it("ends a sign-in whose link never came in its reason and Try again, which starts it again", async () => {
  let timeOut: (o: CallOutcome) => void = () => undefined;
  answers.push((resolve) => (timeOut = resolve));
  answers.push((resolve) => resolve({ ok: true, output: { loginUrl: LINK } }));
  await render();

  await click(button("Connect subscription"));
  // devbox, a machine of the workspace's own: no computer starts, so the wait opens OpenAI's sign-in straight away.
  expect(dom.host.querySelector("[role='status']")?.textContent).toBe("Opening OpenAI's sign-in…");
  expect(dom.host.querySelector("[role='progressbar']")).not.toBeNull();

  // The app's own wait ran out (the main process answers `timeout`).
  await act(async () => {
    timeOut({ ok: false, error: { code: "timeout", message: "The workspace didn't answer model_signin within 130 s." } });
    await Promise.resolve();
  });
  await settle();
  expect(dom.host.querySelector("[role='status']")).toBeNull();
  expect(dom.host.querySelector("[role='progressbar']")).toBeNull();
  expect(dom.host.querySelector("[role='alert']")?.textContent).toBe("OpenAI's sign-in link didn't come in time.");
  expect(dom.host.textContent).not.toContain("model_signin");
  expect([...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "Connect subscription")).toBe(false);

  await click(button("Try again"));
  for (let i = 0; i < 2; i++) await settle();
  expect(signIns).toEqual([{ provider: "openai" }, { provider: "openai" }]);
  expect(dom.host.querySelector("[role='alert']")).toBeNull();
  expect(dom.host.textContent).toContain(LINK);
});

it("keeps a signed-in row's menu beside Try again when signing in again failed", async () => {
  accounts = connected;
  answers.push((resolve) => resolve({ ok: false, error: { code: "timeout", message: "The workspace didn't answer model_signin within 130 s." } }));
  await render();

  await chooseFromRow("OpenAI", "Sign in again");
  for (let i = 0; i < 2; i++) await settle();
  expect(dom.host.querySelector("[role='alert']")?.textContent).toBe("OpenAI's sign-in link didn't come in time.");
  expect(button("Try again")).toBeDefined();
  openRowMenu("OpenAI");
  expect(menuItems()).toEqual(["Sign in again", "Sign in on devbox", "Disconnect"]);
});

it("never says a computer starts for OpenAI's sign-in on a cloud workspace, whose server makes the link", async () => {
  // Asked of no machine, the cloud's own server answers OpenAI's link in about a second, beside the team's machines too.
  answers.push(() => undefined);
  await render(true, [DEVBOX, RUNNER]);

  await click(button("Connect subscription"));
  expect(dom.host.querySelector("[role='status']")?.textContent).toBe("Getting OpenAI's sign-in link…");
  expect(dom.host.textContent).not.toContain(WHY_COMPUTER);
});
