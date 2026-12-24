// @vitest-environment happy-dom
// An open pull request's Changes: an event reads its files again but its lines only once a new commit came, more files
// that fail to load say so with a Retry, and what merges now is all the list asks the train for.
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PrDiffOutput, PrFilesOutput } from "../../../shared/contracts";
import type { CallOutcome } from "../../../shared/hub";
import { event, live, project, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { button, click, domRoot, fakeHub, settle } from "../dom.test-util";
import { useMoving } from "../train/MergingNow";
import { DiffPane } from "./DiffPane";
import { when } from "./words";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "darwin", fixture: null }));

const REPO = "acme/storefront";
const PATHS = ["src/pay.ts", "src/retry.ts"];
const root = domRoot();
const text = () => root.host.textContent;

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
});
afterEach(() => void vi.restoreAllMocks());

/** Changes, open on a workspace that says which commit it read, or, an older one, doesn't. */
async function open(says: boolean) {
  const at = { head: "a".repeat(40), code: "const paid = true;" };
  const sha = () => (says ? { headSha: at.head } : {});
  const files = (): PrFilesOutput => ({ files: PATHS.map((path) => ({ path, status: "modified", additions: 1, deletions: 0, diffLines: 1 })), total: 2, ...sha() });
  const diff = (): PrDiffOutput => ({ lines: [{ kind: "add", new: 1, text: at.code }], total: 1, ...sha() });
  const { hub, calls, push } = fakeHub((tool) => Promise.resolve({ ok: true, output: tool === "pr_files" ? files() : tool === "pr_diff" ? diff() : {} }));
  await root.render(
    <DataProvider layer={createDataLayer(hub)}>
      <DiffPane repo={REPO} number={233} />
    </DataProvider>,
  );
  act(() => { push(live()); push(snapshot(1)); });
  const asked = () => calls.splice(0).filter((c) => c.tool.startsWith("pr_")).map((c) => c.tool).toSorted();
  await vi.waitFor(() => expect(calls.filter((c) => c.tool === "pr_diff")).toHaveLength(2));
  await vi.waitFor(() => expect(text()).toContain(at.code));
  asked();
  let seq = 1;
  return { at, asked, event: () => act(() => push(event(++seq, "change.state", { changeId: "X9", state: "ci" }))) };
}

it("reads the open lines again only when a new commit came", async () => {
  const pr = await open(true);
  pr.event();
  let asked: string[] = [];
  await vi.waitFor(() => expect((asked = [...asked, ...pr.asked()])).toContain("pr_files"));
  await settle();
  expect([...asked, ...pr.asked()]).toEqual(["pr_files"]);

  pr.at.head = "b".repeat(40);
  pr.at.code = "const paid = once();";
  pr.event();
  await vi.waitFor(() => expect(text()).toContain("const paid = once();"));
  expect(pr.asked()).toEqual(["pr_diff", "pr_diff", "pr_files"]);
});

it("reads them on every event of a workspace that doesn't say which commit it read", async () => {
  const pr = await open(false);
  pr.at.code = "const paid = once();";
  pr.event();
  await vi.waitFor(() => expect(text()).toContain("const paid = once();"));
  expect(pr.asked()).toEqual(["pr_diff", "pr_diff", "pr_files"]);
});

it("says when more files couldn't be loaded, and asks again only on Retry", async () => {
  let second: CallOutcome = { ok: false, error: { code: "invalid", message: "no" } };
  const page = (path: string) => ({ path, status: "modified" as const, additions: 0, deletions: 0 });
  const { hub, calls, push } = fakeHub((tool, input) =>
    Promise.resolve(tool !== "pr_files" ? { ok: true, output: {} } : (input as { offset?: number }).offset === undefined ? { ok: true, output: { files: [page("logo.png")], total: 3, nextOffset: 1 } } : second),
  );
  await root.render(
    <DataProvider layer={createDataLayer(hub)}>
      <DiffPane repo={REPO} number={233} />
    </DataProvider>,
  );
  act(() => { push(live()); push(snapshot(1)); });
  const more = () => calls.filter((c) => c.tool === "pr_files" && (c.input as { offset?: number }).offset === 1).length;
  await vi.waitFor(() => expect(text()).toContain("Couldn’t load 2 more files."));
  const tries = more();
  for (let i = 0; i < 5; i++) await settle();
  expect(more()).toBe(tries);
  expect(text()).not.toContain("Loading 2 more files…");

  second = { ok: true, output: { files: [page("a.png"), page("b.png")], total: 3 } };
  await click(button("Retry"));
  await vi.waitFor(() => expect(text()).toContain("b.png"));
  expect(more()).toBe(tries + 1);
  expect(text()).not.toContain("Couldn’t load");
});

it("asks the train only for what merges now", async () => {
  const { hub, calls, push } = fakeHub((tool) => Promise.resolve({ ok: true, output: tool === "changes_list" ? { changes: [] } : {} }));
  const List = () => useMoving(project, []).state;
  await root.render(
    <DataProvider layer={createDataLayer(hub)}>
      <List />
    </DataProvider>,
  );
  act(() => { push(live()); push(snapshot(1)); });
  await vi.waitFor(() => expect(text()).toBe("ready"));
  expect(calls.filter((c) => c.tool === "changes_list").map((c) => (c.input as { state: string }).state)).toEqual(["rebasing", "ci", "merging"]);
});

it("names the year of a day in another one", () => {
  const now = Date.parse("2026-12-24T12:00:00.000Z");
  expect(when("2026-10-12T10:00:00.000Z", now, "UTC")).not.toContain("2026");
  expect(when("2025-10-12T10:00:00.000Z", now, "UTC")).toContain("2025");
});
