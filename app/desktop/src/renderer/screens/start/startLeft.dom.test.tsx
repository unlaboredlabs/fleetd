// @vitest-environment happy-dom
// The steps left, as the workspace menu asks them of every workspace on each open: the model's first provider alone
// while it is connected, every one when it isn't, and always the count the whole read gives.
import { act } from "react";
import { expect, it, vi } from "vitest";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { domRoot, fakeHub, LIVE, settle, type Call } from "../dom.test-util";
import { readKept, writeKept } from "./kept";
import { stepsLeft } from "./model";
import { useStart, useStartLeft } from "./state";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-12-09T10:00:00.000Z";
const SAM = { personId: "p_aaaaaaaa", name: "Sam" };
const NOBODY = { person: SAM, mayUseHubApi: false, runsOn: { kind: "machine_login" } };
const KEY = { updatedAt: AT, sealedOn: [], lastTest: { at: AT, machineId: "devbox", ok: true } };
const MODEL_READS = ["claude_accounts_get", "antigravity_status", "openai_status", "xai_status", "model_accounts_get", "ai_chip_catalog", "profiles_list"];

const dom = domRoot({
  before: () => vi.stubGlobal("fleetd", { platform: "linux", fixture: null, openExternal: () => undefined }),
  after: () => {
    window.localStorage.clear();
    vi.unstubAllGlobals();
  },
});

interface Has {
  readonly claude?: true;
  readonly openai?: true;
  readonly endpoint?: true;
  /** The default profile's model; none: no profile. */
  readonly runs?: string;
}

/** What `use` says on a self-hosted workspace that has these, and the model's reads it made. */
const ask = async (has: Has, use: () => number | null) => {
  const calls: Call[] = [];
  const answer = (tool: string, input: unknown) => {
    const ok = (output: unknown) => Promise.resolve({ ok: true as const, output });
    switch (tool) {
      case "hub_info":
        return ok({ version: "0.9.0", protocol: 1, busy: [], admin: true, me: { ...SAM, role: "owner", createdAt: AT } });
      case "claude_accounts_get":
        return ok({ leadsRunOn: { kind: "machine_login" }, settings: { membersUseHubApi: true }, me: NOBODY, people: [], ...(has.claude ? { hubApi: KEY } : {}) });
      case "model_accounts_get":
        return ok({ provider: (input as { provider: string }).provider, leadsRunOn: { kind: "machine_login" }, settings: { membersUseHubApi: true }, me: NOBODY });
      case "antigravity_status":
        return ok({ machines: [], keyIn: [] });
      case "openai_status":
        return ok({ keyIn: [], ...(has.openai ? { teamKey: KEY } : {}) });
      case "xai_status":
        return ok({ keyIn: [] });
      case "ai_chip_catalog":
        return ok({ models: has.endpoint ? [{ model: "@a1b2c3d4/kimi-k3", name: "Kimi K3", efforts: ["high"], speeds: [], connection: { id: "a1b2c3d4", name: "Acme", model: "kimi-k3" } }] : [] });
      case "profiles_list":
        return ok({ profiles: has.runs === undefined ? [] : [{ name: "default", model: has.runs, default: true }] });
      default:
        return Promise.resolve({ ok: false as const, error: { code: "not_found", message: `${tool} isn't faked` } });
    }
  };
  const seen: { left: number | null } = { left: null };
  function Ask() {
    seen.left = use();
    return null;
  }
  const fake = fakeHub(answer, calls);
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider key={Math.random()} layer={createDataLayer(fake.hub)}>
          <Ask />
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    fake.push(LIVE);
    fake.push({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [] } } as never);
    await Promise.resolve();
  });
  for (let i = 0; i < 10; i++) await settle();
  return { left: seen.left, reads: calls.map((c) => c.tool).filter((t) => MODEL_READS.includes(t)).sort() };
};

const useWhole = () => {
  const { view } = useStart(true);
  return view === null ? null : stepsLeft(view);
};

it("asks only the provider the workspace runs on while that is connected", async () => {
  expect(await ask({ claude: true, runs: "claude-opus-5-6" }, useStartLeft)).toEqual({ left: 2, reads: ["claude_accounts_get", "profiles_list"] });
  expect(await ask({ openai: true, runs: "gpt-6.3-astra" }, useStartLeft)).toEqual({ left: 2, reads: ["model_accounts_get", "openai_status", "profiles_list"] });
});

it("asks every one when that isn't connected, all at once the next time, and the first alone once it is", async () => {
  const hub = "hub";
  expect((await ask({ runs: "claude-opus-5-6" }, useStartLeft)).left).toBe(3);
  const kept = Object.keys(window.localStorage).filter((k) => k.startsWith("fleetd.start."));
  expect(kept).toHaveLength(1);
  const id = (kept[0] ?? hub).slice("fleetd.start.".length);
  expect(readKept(id).modelAll).toBe(true);
  // Connected since: told from every read, then forgotten, so the next one asks the first alone again.
  expect((await ask({ claude: true, runs: "claude-opus-5-6" }, useStartLeft)).left).toBe(2);
  expect(readKept(id).modelAll).toBeUndefined();
  expect((await ask({ claude: true, runs: "claude-opus-5-6" }, useStartLeft)).reads).toHaveLength(2);
  // A provider picked on Get started is the one asked.
  writeKept(id, { model: "openai" });
  expect((await ask({ claude: true, openai: true, runs: "claude-opus-5-6" }, useStartLeft)).reads).toContain("openai_status");
});

it.each<Has>([
  {},
  { claude: true },
  { openai: true },
  { endpoint: true },
  { claude: true, openai: true },
  { claude: true, runs: "gpt-6.3-astra" },
  { openai: true, runs: "claude-opus-5-6" },
  { claude: true, openai: true, runs: "gemini-4-neon" },
  { endpoint: true, runs: "claude-opus-5-6" },
])("counts what the whole read counts: %o", async (has) => {
  const brief = await ask(has, useStartLeft);
  window.localStorage.clear();
  const whole = await ask(has, useWhole);
  expect(whole.left).not.toBeNull();
  expect(brief.left).toBe(whole.left);
});
