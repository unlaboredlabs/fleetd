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

const DEVBOX = { machineId: "devbox", name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: AT, tags: [], boxPubKey: "k" };

/** The page over the workspace's own state, and the view it shows. `login`: an online machine's Claude login, as the
 * workspace says it. */
const open = async (offered: object[], openaiKey: boolean, login?: "in" | "out") => {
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
      case "ai_models_get":
        return ok({ canEdit: true, companies: login === undefined ? [] : [{ company: "claude", connected: login === "in", models: [], source: "fallback" }] });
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
    fake.push({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: login === undefined ? [] : [DEVBOX], projects: [] } } as never);
    await Promise.resolve();
  });
  for (let i = 0; i < 6; i++) await settle();
  const view = () => {
    if (seen.now?.who !== "owner") throw new Error("not the owner's page");
    return seen.now;
  };
  /** The pickers' list changes, and the hub says so with `type`. */
  const change = async (now: object[], type: string) => {
    models = now;
    await act(async () => {
      fake.push({ t: "event", event: { seq: ++seq, at: AT, type, summary: "Changed", ...(type.startsWith("machine.") ? { machineId: "devbox" } : {}) } } as never);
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
  ["an added endpoint alone", [KIMI], false, undefined, true, "Acme"],
  ["an endpoint with no model the pickers offer", [], false, undefined, false, "Claude"],
  ["a provider alone", [GPT], true, undefined, true, "OpenAI · Workspace key"],
  // Its machine is online with no Claude login, which nothing there needs.
  ["an added endpoint alone, on a machine logged out of Claude", [KIMI], false, "out", true, "Acme"],
  ["no model on, on a machine logged out of Claude", [], false, "out", false, "Claude"],
  ["a machine's Claude login alone", [], false, "in", true, "Claude · Logged in on devbox"],
] as const)("the model step with %s", async (_name, models, key, login, done, what) => {
  const page = await open([...models], key, login);
  expect(modelDone(page.model())).toBe(done);
  expect(modelWhat(page.model())).toBe(what);
});

it.each(["machine.offline", "ai_connections.changed"])("the step follows the endpoint while the page is open: %s", async (type) => {
  const page = await open([KIMI], false, "out");
  expect(modelDone(page.model())).toBe(true);
  await page.change([], type);
  expect(modelDone(page.model())).toBe(false);
  await page.change([KIMI], type === "machine.offline" ? "machine.online" : type);
  expect(modelDone(page.model())).toBe(true);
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
