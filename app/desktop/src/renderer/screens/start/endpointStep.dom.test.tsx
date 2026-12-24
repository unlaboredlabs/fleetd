// @vitest-environment happy-dom
// Get started's Connect a model on a self-hosted workspace with no bot yet: done with an added endpoint alone, by the
// models the pickers offer, as with a provider alone.
import { act } from "react";
import { expect, it, vi } from "vitest";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { domRoot, fakeHub, LIVE, settle } from "../dom.test-util";
import { modelDone, modelWhat } from "./model";
import { StartPage } from "./StartPage";
import { useStart } from "./state";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-12-09T10:00:00.000Z";
const SAM = { personId: "p_aaaaaaaa", name: "Sam" };
const NOBODY = { person: SAM, mayUseHubApi: false, runsOn: { kind: "machine_login" } };
const KIMI = { model: "@a1b2c3d4/moonshotai/kimi-k3", name: "Kimi K3", efforts: ["high"], speeds: [], connection: { id: "a1b2c3d4", name: "Acme", model: "moonshotai/kimi-k3" } };
const GPT = { model: "gpt-7", name: "GPT-7", efforts: ["high"], speeds: [] };

const dom = domRoot({
  before: () => vi.stubGlobal("fleetd", { platform: "linux", fixture: null, openExternal: () => undefined }),
  after: () => {
    window.localStorage.clear();
    vi.unstubAllGlobals();
  },
});

type Login = "logged_in" | "logged_out" | "unknown" | undefined;
/** An online machine and its own Claude login; undefined: not sent, as by an older workspace. */
const machine = (name: string, claudeLogin: Login) => ({ machineId: name, name, nodeVersion: "1", status: "online", lastSeenAt: AT, tags: [], boxPubKey: "k", ...(claudeLogin === undefined ? {} : { claudeLogin }) });
const OUT = machine("devbox", "logged_out");
const IN = machine("worker-2", "logged_in");
const UNKNOWN = machine("devbox", "unknown");
const UNSENT = machine("devbox", undefined);

/** The page over the workspace's own state, and the view it shows. */
const open = async (offered: object[], openaiKey: boolean, machines: readonly object[] = []) => {
  let models = offered;
  let seq = 1;
  const seen: { now: ReturnType<typeof useStart>["view"] } = { now: null };
  const answer = (tool: string, input: unknown) => {
    const ok = (output: unknown) => Promise.resolve({ ok: true as const, output });
    switch (tool) {
      case "hub_info":
        return ok({ version: "0.9.0", protocol: 1, busy: [], admin: true, me: { ...SAM, role: "owner", createdAt: AT } });
      case "claude_accounts_get":
        return ok({ leadsRunOn: { kind: "machine_login" }, settings: { membersUseHubApi: true }, me: NOBODY, people: [] });
      case "model_accounts_get":
        return ok({ provider: (input as { provider: string }).provider, leadsRunOn: { kind: "machine_login" }, settings: { membersUseHubApi: true }, me: NOBODY });
      case "antigravity_status":
        return ok({ machines: [], keyIn: [] });
      case "openai_status":
        return ok({ keyIn: [], ...(openaiKey ? { teamKey: { updatedAt: AT, sealedOn: [], lastTest: { at: AT, machineId: "devbox", ok: true } } } : {}) });
      case "xai_status":
        return ok({ keyIn: [] });
      case "ai_chip_catalog":
        return ok({ models });
      case "profiles_list":
        return ok({ profiles: [] });
      case "usage_status":
        return ok({ machines: [] });
      default:
        return Promise.resolve({ ok: false as const, error: { code: "not_found", message: `${tool} isn't faked` } });
    }
  };
  function Page() {
    const { view, actions } = useStart(true);
    seen.now = view;
    return view === null ? null : <StartPage view={view} actions={actions} />;
  }
  const fake = fakeHub(answer, []);
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(fake.hub)}>
          <Page />
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    fake.push(LIVE);
    fake.push({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines, projects: [] } } as never);
    await Promise.resolve();
  });
  for (let i = 0; i < 6; i++) await settle();
  const view = () => {
    if (seen.now?.who !== "owner") throw new Error("not the owner's page");
    return seen.now;
  };
  /** The hub says `type`, of `machineId`; `now`: the pickers' list from then on. */
  const change = async (type: string, { now = models, machineId = "devbox", data }: { now?: object[]; machineId?: string; data?: object } = {}) => {
    models = now;
    await act(async () => {
      fake.push({ t: "event", event: { seq: ++seq, at: AT, type, summary: "Changed", data, ...(type.startsWith("machine.") ? { machineId } : {}) } } as never);
      // Refetches go out in batches, a tenth of a second apart.
      await new Promise((r) => setTimeout(r, 300));
    });
  };
  return { change, model: () => view().model, act: (go: () => void) => act(async () => (go(), await Promise.resolve())) };
};

const press = (text: string) => {
  const b = [...dom.host.querySelectorAll("button")].find((x) => x.textContent.trim() === text);
  if (b === undefined) throw new Error(`no ${text}`);
  b.click();
};

it.each([
  ["an added endpoint alone", [KIMI], false, [], true, "Acme"],
  ["an endpoint with no model the pickers offer", [], false, [], false, "Claude"],
  ["a provider alone", [GPT], true, [], true, "OpenAI · Workspace key"],
  // Each thing said of a machine's own Claude login, with an endpoint's model on and with all of them off. The machine is
  // online whichever it is, as nothing there needs Claude.
  ["an endpoint's model on, a machine logged in to Claude", [KIMI], false, [IN], true, "Claude · Logged in on worker-2"],
  ["the endpoint's models off, a machine logged in to Claude", [], false, [IN], true, "Claude · Logged in on worker-2"],
  ["an endpoint's model on, a machine logged out of Claude", [KIMI], false, [OUT], true, "Acme"],
  ["the endpoint's models off, a machine logged out of Claude", [], false, [OUT], false, "Claude"],
  ["an endpoint's model on, a machine whose Claude couldn't be checked", [KIMI], false, [UNKNOWN], true, "Acme"],
  ["the endpoint's models off, a machine whose Claude couldn't be checked", [], false, [UNKNOWN], false, "Claude"],
  ["an endpoint's model on, a machine with no Claude login sent", [KIMI], false, [UNSENT], true, "Claude · Logged in on devbox"],
  ["the endpoint's models off, a machine with no Claude login sent", [], false, [UNSENT], true, "Claude · Logged in on devbox"],
  ["two machines, the second one logged in to Claude", [], false, [OUT, IN], true, "Claude · Logged in on worker-2"],
  ["a machine logged in after one with no Claude login sent", [], false, [UNSENT, IN], true, "Claude · Logged in on worker-2"],
] as const)("the model step with %s", async (_name, models, key, machines, done, what) => {
  const page = await open([...models], key, machines);
  expect(modelDone(page.model())).toBe(done);
  expect(modelWhat(page.model())).toBe(what);
});

it.each(["machine.offline", "ai_connections.changed"])("the step follows the endpoint while the page is open: %s", async (type) => {
  const page = await open([KIMI], false, [OUT]);
  expect(modelDone(page.model())).toBe(true);
  await page.change(type, { now: [] });
  expect(modelDone(page.model())).toBe(false);
  await page.change(type === "machine.offline" ? "machine.online" : type, { now: [KIMI] });
  expect(modelDone(page.model())).toBe(true);
});

it("the only machine logged in to Claude going offline leaves the step open, and back online ticks it", async () => {
  const page = await open([], false, [OUT, IN]);
  await page.change("machine.offline", { machineId: "worker-2" });
  expect(modelDone(page.model())).toBe(false);
  expect(modelWhat(page.model())).toBe("Claude");
  await page.change("machine.online", { machineId: "worker-2" });
  expect(modelWhat(page.model())).toBe("Claude · Logged in on worker-2");
});

it.each(["logged_out", "unknown"])("Claude's login going to %s and back while the page is open changes the step", async (claudeLogin) => {
  const page = await open([], false, [machine("devbox", "logged_in")]);
  expect(modelDone(page.model())).toBe(true);
  await page.change("machine.claude_login", { data: { claudeLogin } });
  expect(modelDone(page.model())).toBe(false);
  await page.change("machine.claude_login", { data: { claudeLogin: "logged_in" } });
  expect(modelWhat(page.model())).toBe("Claude · Logged in on devbox");
});

it("opened again with Change, an added endpoint alone goes on with Continue", async () => {
  const page = await open([KIMI], false);
  await page.act(() => press("Start without a repo"));
  // The repo's Change, then the model's.
  const changes = [...dom.host.querySelectorAll("button")].filter((b) => b.textContent.trim() === "Change");
  await page.act(() => changes.at(-1)?.click());
  expect(modelDone(page.model())).toBe(false);
  await page.act(() => press("Continue"));
  expect(modelDone(page.model())).toBe(true);
});
