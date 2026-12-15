// @vitest-environment happy-dom
// Get started's Start, on a self-hosted workspace: it makes the bot whatever its repo (none, here), its lead on the
// workspace's own pick (Start pins no model), and a bot that wasn't made says why, with Try again.
import { act, useEffect } from "react";
import { expect, it, vi } from "vitest";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { domRoot, fakeHub, LIVE, settle, type Call } from "../dom.test-util";
import { addUi, useAddUi } from "../projects/store";
import { writeKept } from "./kept";
import { useStart } from "./state";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const AT = "2026-12-09T10:00:00.000Z";
const SAM = { personId: "p_aaaaaaaa", name: "Sam" };

const dom = domRoot({
  before: () => vi.stubGlobal("fleetd", { platform: "linux", fixture: null, openExternal: () => undefined, system: { hostName: () => Promise.resolve("devbox") } }),
  after: () => vi.unstubAllGlobals(),
});

/** The owner's workspace, `fleetd init`'s machine online; project_add answers `added`. */
const answerWith = (added: () => ReturnType<Parameters<typeof fakeHub>[0]>) => (tool: string) => {
  const ok = (output: unknown) => Promise.resolve({ ok: true as const, output });
  switch (tool) {
    case "hub_info":
      return ok({ version: "0.9.0", protocol: 1, busy: [], admin: true, me: { ...SAM, role: "owner", createdAt: AT } });
    case "profiles_list":
      return ok({ profiles: [{ id: 1, name: "high", model: "claude-opus-5-5", effort: "high", fast: false, default: true, updatedAt: AT }], models: [{ id: "claude-opus-5-5" }, { id: "gpt-6.2-sol" }] });
    case "project_discover":
      return ok({ machines: [], github: { repos: [] } });
    case "project_add":
      return added();
    default:
      return Promise.resolve({ ok: false as const, error: { code: "not_found", message: `${tool} isn't faked` } });
  }
};

/** What Get started's hook says, as each render leaves it. */
const seen: { start?: ReturnType<typeof useStart> } = {};
function Probe() {
  const start = useStart(true, useAddUi());
  useEffect(() => {
    seen.start = start;
  });
  return null;
}

const render = async (added: () => ReturnType<Parameters<typeof fakeHub>[0]>, calls: Call[]) => {
  const fake = fakeHub(answerWith(added), calls);
  const layer = createDataLayer(fake.hub);
  // "No repo" picked: the bot starts in a folder of its own.
  writeKept(layer.hub, { repo: "" });
  await act(async () => {
    dom.root.render(
      <DataProvider layer={layer}>
        <Probe />
      </DataProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    fake.push(LIVE);
    fake.push({
      t: "snapshot",
      snapshot: { cursor: 1, attention: [], machines: [{ machineId: "devbox", name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: AT, tags: [] }], projects: [] },
    } as never);
    await Promise.resolve();
  });
  for (let i = 0; i < 4; i++) await settle();
};

const owner = () => {
  const view = seen.start?.view;
  if (view?.who !== "owner") throw new Error(`not the owner's view: ${view?.who ?? "none"}`);
  return view;
};

it("makes a bot with no repo, pins no model, and says why it wasn't made, with Try again making it", async () => {
  const calls: Call[] = [];
  let answer: () => ReturnType<Parameters<typeof fakeHub>[0]> = () =>
    Promise.resolve({ ok: false as const, error: { code: "internal", message: "The disk is full", fix: "Free some space on devbox." } });
  await render(() => answer(), calls);
  expect(owner().start).toEqual({ at: "todo" });

  act(() => {
    seen.start?.actions.onPick?.("sam-dev/notes");
    seen.start?.actions.onMerges?.("fleetd");
  });
  act(() => seen.start?.actions.onPick?.(null));
  await act(async () => {
    seen.start?.actions.onStart?.();
    await Promise.resolve();
  });
  for (let i = 0; i < 4; i++) await settle();
  const adds = calls.filter((c) => c.tool === "project_add");
  expect(adds).toHaveLength(1);
  // Made where the hub places it, on the workspace's own pick: no machine named, no lead profile, no profile changed.
  expect(adds[0]?.input).toMatchObject({ create: true, title: "first-bot" });
  expect(adds[0]?.input).not.toHaveProperty("machineId");
  expect(adds[0]?.input).not.toHaveProperty("leadProfile");
  expect(addUi().merges).toBeUndefined();
  expect(calls.some((c) => c.tool === "profile_create" || c.tool === "profile_update")).toBe(false);
  expect(owner().start).toEqual({ at: "todo", error: "The disk is full. Free some space on devbox." });

  // Try again: the error goes while it works.
  answer = () => new Promise(() => undefined);
  await act(async () => {
    seen.start?.actions.onStart?.();
    await Promise.resolve();
  });
  await settle();
  expect(calls.filter((c) => c.tool === "project_add")).toHaveLength(2);
  expect(owner().start).toEqual({ at: "adding", what: "first-bot" });
});
