// @vitest-environment happy-dom
// Opening a pull request while GitHub is slow: it says what the list already knows and claims nothing else, its row
// asks for it before the click, and Changes shows what was read ahead.
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { PrGetOutput, PrRow } from "../../../shared/contracts";
import type { CallOutcome } from "../../../shared/hub";
import { live, project, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import { domRoot, fakeHub, settle } from "../dom.test-util";
import { PrDetail, type PrTab } from "./PrDetail";
import { PrList } from "./PrList";
import { readChangesAhead } from "./ahead";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "darwin", fixture: null }));

const REPO = "acme/storefront";
const ROW: PrRow = {
  repo: REPO, number: 233, url: `https://github.com/${REPO}/pull/233`, title: "Stop charging twice on retry", branch: "fix-double-charge",
  state: "open", author: { role: "implementer", login: "acme-fleet" }, review: { state: "pending", done: 0, needed: 1 },
  checks: { state: "failing", passed: 4, failed: 1, pending: 0 }, createdAt: "2026-12-11T10:00:00.000Z", updatedAt: "2026-12-11T10:05:00.000Z",
};
const detail = (pr: PrRow): PrGetOutput => ({ pr, body: "Retries once.", checks: [], history: [], reviews: [], links: { pr: pr.url, checks: pr.url, files: pr.url } });
const files = { files: [{ path: "logo.png", status: "modified", additions: 0, deletions: 0 }, { path: "src/pay.ts", status: "modified", additions: 1, deletions: 0, diffLines: 2 }], total: 2 };
const diff = { lines: [{ kind: "hunk", text: "@@" }, { kind: "add", new: 1, text: "const paid = true;" }], total: 2 };

const root = domRoot();
afterEach(() => void vi.restoreAllMocks());

/** A workspace whose pr_get answers when the test says, and whose pr_files answers `filesAnswer`. */
function slow(pr: PrRow = ROW, filesAnswer: () => CallOutcome = () => ({ ok: true, output: files })) {
  let land!: (out: CallOutcome) => void;
  const got = new Promise<CallOutcome>((resolve) => (land = resolve));
  const { hub, calls, push } = fakeHub((tool) =>
    tool === "pr_get" ? got : tool === "pr_files" ? Promise.resolve(filesAnswer()) : Promise.resolve({ ok: true, output: tool === "pr_diff" ? diff : tool === "agents_list" ? { agents: [] } : {} }),
  );
  const layer = createDataLayer(hub);
  const connect = () => act(() => { push(live()); push(snapshot(1)); });
  const reads = () => calls.filter((c) => c.tool.startsWith("pr_")).map((c) => c.tool);
  const show = (row: PrRow | undefined, tab: PrTab = "overview") =>
    root.render(
      <DataProvider layer={layer}>
        <TooltipProvider>
          <PrDetail repo={REPO} number={233} row={row} nowMs={Date.parse(ROW.updatedAt)} tab={tab} onTab={() => undefined} onBack={() => undefined} githubSaid={false} />
        </TooltipProvider>
      </DataProvider>,
    );
  return { layer, calls, reads, connect, show, land: async (out: CallOutcome = { ok: true, output: detail(pr) }) => { land(out); await settle(); await settle(); } };
}
const text = () => root.host.textContent;

it("shows what the list knows while GitHub is asked, then the rest", async () => {
  const pr = slow();
  await pr.show(ROW);
  pr.connect();
  await settle();
  const summary = () => root.host.querySelector('[aria-label="Summary"]')?.textContent;
  const first = summary();
  expect(first).toContain("1 check failed");
  expect(first).toContain("A writer");
  expect(text()).toContain("Loading…");
  expect(text()).not.toContain("No description");
  await pr.land();
  // What it said stands: only the rest came in.
  expect(summary()).toBe(first);
  expect(text()).toContain("Retries once.");
  expect(text()).not.toContain("Loading…");
});

it("says nothing is missing that it hasn't read yet", async () => {
  const merged: PrRow = { ...ROW, state: "merged", checks: { state: "none", passed: 0, failed: 0, pending: 0 }, author: {}, review: { state: "none", done: 0, needed: 0 } };
  const pr = slow(merged);
  await pr.show(merged);
  pr.connect();
  await settle();
  for (const claim of ["No checks", "Not known", "None asked for", "Not recorded"]) expect(text()).not.toContain(claim);
  await pr.land();
  for (const claim of ["No checks", "Not known", "None asked for"]) expect(text()).toContain(claim);
});

it("offers Retry under what it knows when GitHub can't be asked", async () => {
  const pr = slow();
  await pr.show(ROW);
  pr.connect();
  await pr.land({ ok: false, error: { code: "invalid", message: "no" } });
  expect(text()).toContain("1 check failed");
  expect(text()).toContain("Couldn’t load the rest of #233.");
});

it("asks for the changes with the pull request, before GitHub has answered it, and shows them without asking again", async () => {
  const pr = slow();
  await pr.show(ROW);
  expect(pr.reads()).toEqual([]);
  pr.connect();
  await settle();
  expect(pr.reads()).toEqual(["pr_get", "pr_files", "pr_diff"]);
  await pr.land();
  expect(pr.calls.filter((c) => c.tool === "pr_files" || c.tool === "pr_diff").map((c) => c.input)).toEqual([
    { repo: REPO, number: 233 },
    { repo: REPO, number: 233, path: "src/pay.ts", offset: 0, limit: 200 },
  ]);
  await pr.show(ROW, "changes");
  expect(text()).toContain("2 files");
  expect(text()).not.toContain("Loading the changes");
  expect(pr.reads()).toEqual(["pr_get", "pr_files", "pr_diff"]);
});

it("reads every page kept of a long pull request's files again, each at its own offset", async () => {
  const page = (offset = 0) => ({ files: [{ path: `file-${offset}`, status: "modified", additions: 1, deletions: 0 }], total: 101, ...(offset === 0 ? { nextOffset: 100 } : {}) });
  const { hub, calls, push } = fakeHub((tool, input) => Promise.resolve({ ok: true, output: tool === "pr_files" ? page((input as { offset?: number }).offset) : {} }));
  const layer = createDataLayer(hub);
  const stop = layer.start();
  push(live());
  push(snapshot(1));
  const { queryKey } = layer.toolQuery("pr_files", { repo: REPO, number: 233 });
  layer.queryClient.setQueryData(queryKey, { pages: [page(), page(100)], pageParams: [{}, { offset: 100 }] });
  await layer.queryClient.invalidateQueries({ queryKey });
  await readChangesAhead(layer, { repo: REPO, number: 233 });
  expect(layer.queryClient.getQueryData<{ pages: ReturnType<typeof page>[] }>(queryKey)?.pages.map((p) => p.files[0]?.path)).toEqual(["file-0", "file-100"]);
  expect(calls.filter((c) => c.tool === "pr_files")).toHaveLength(2);
  stop();
});

it("says GitHub isn't connected as soon as the workspace does, asks on behind it, and shows the files if they come", async () => {
  const why = "The workspace's GitHub App isn't installed on acme/storefront: an admin installs it there.";
  let answer: CallOutcome = { ok: false, error: { code: "failed", message: why } };
  const pr = slow(ROW, () => answer);
  await pr.show(ROW, "changes");
  pr.connect();
  // The first answer, with the later tries (a second on, and two) still to come.
  await vi.waitFor(() => expect(text()).toContain("Couldn’t load the changed files."), { timeout: 500 });
  expect(pr.reads().filter((tool) => tool === "pr_files")).toHaveLength(1);
  expect(text()).toContain(why);
  answer = { ok: true, output: files };
  const retry = [...root.host.querySelectorAll("button")].find((b) => b.textContent === "Retry");
  act(() => retry?.click());
  await vi.waitFor(() => expect(text()).toContain("2 files"), { timeout: 500 });
  expect(pr.reads().filter((tool) => tool === "pr_files")).toHaveLength(2);
  expect(text()).not.toContain(why);
});

it("keeps loading the changes when only the connection dropped", async () => {
  const pr = slow(ROW, () => ({ ok: false, error: { code: "disconnected", message: "gone" } }));
  await pr.show(ROW, "changes");
  pr.connect();
  await settle();
  expect(text()).toContain("Loading the changes…");
  expect(text()).not.toContain("Couldn’t load");
});

const BATCH = { repo: REPO, moving: { stage: "ci", since: ROW.updatedAt, prs: [233, 234].map((number) => ({ changeId: `X${number}`, repo: REPO, number, title: `Change ${number}`, at: ROW.updatedAt })) } } as const;

it.each([
  ["a row", false, ["pr_get"]],
  ["a row", true, ["pr_get", "pr_files", "pr_diff"]],
  ["one of what merges now", false, ["pr_get"]],
  ["one of what merges now", true, ["pr_get", "pr_files", "pr_diff"]],
] as const)("asks for a pull request as %s is pressed (its changes too: %s)", async (where, changes, asked) => {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
  const pr = slow();
  await root.render(
    <DataProvider layer={pr.layer}>
      <TooltipProvider>
        <div style={{ height: 600 }}>
          <PrList rows={where === "a row" ? [ROW] : []} more={undefined} train={{ state: "ready", moving: where === "a row" ? [] : [BATCH], retry: () => undefined }} project={project} nowMs={Date.parse(ROW.updatedAt)} changes={changes} />
        </div>
      </TooltipProvider>
    </DataProvider>,
  );
  pr.connect();
  await settle();
  const row = root.host.querySelector("[data-pr]");
  if (row === null) throw new Error(`no row in: ${root.host.innerHTML.slice(0, 400)}`);
  act(() => void row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 })));
  await settle();
  expect(pr.reads()).toEqual(asked);
  // Pressed again, or opened: what is on its way isn't asked twice.
  act(() => void row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 })));
  await settle();
  expect(pr.reads()).toEqual(asked);
});
