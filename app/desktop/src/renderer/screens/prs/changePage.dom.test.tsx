// @vitest-environment happy-dom
// Unified change page: renders both pull-request (#3726) and fleetd-only (C12) changes through the same PrDetail
// and DiffPane components, gates every action strictly on `can`, handles hold/release, inline & whole-change
// comments, resolve/reopen, open on GitHub, withdraw, undo, durable ChangeRecord (with strict skipped/not_started
// check display), and preserves older-server behavior when new fields are absent.
import { act, type ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type {
  ChangeAct,
  ChangeHold,
  ChangeRecord,
  ChangeThread,
  PrDiffOutput,
  PrFilesOutput,
  PrGetOutput,
  PrRow,
} from "../../../shared/contracts";
import { ownNumber } from "../../../shared/gitHost";
import { live, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { preloadToasts, Toaster } from "../../ui/primitives/Toast";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import { domRoot, settle } from "../dom.test-util";
import { PrDetail } from "./PrDetail";

const REPO = "acme/cloud";
const NOW = Date.parse("2026-12-30T12:00:00.000Z");
const C12 = ownNumber(12);
const C12_URL = `fleetd://github.com/${REPO}/pull/${C12}`;
const PR_URL = `https://github.com/${REPO}/pull/3726`;
const HEAD_SHA = "1111111111111111111111111111111111111111";

let calls: { tool: string; input: unknown }[];
let opened: string[];
let detail: PrGetOutput;
let filesOut: PrFilesOutput;
let diffOut: PrDiffOutput;

beforeAll(async () => {
  await preloadToasts();
});

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(800);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const dom = domRoot({
  before: () => {
    calls = [];
    opened = [];
    filesOut = {
      files: [{ path: "src/train.ts", status: "modified", additions: 2, deletions: 1, diffLines: 5 }],
      total: 1,
      headSha: HEAD_SHA,
    };
    diffOut = {
      lines: [
        { kind: "hunk", text: "@@ -10,3 +10,4 @@" },
        { kind: "context", old: 10, new: 10, text: "export function ready(head: string) {" },
        { kind: "del", old: 11, text: "  return oldCheck(head);" },
        { kind: "add", new: 11, text: "  return allChecksPassed(head);" },
        { kind: "add", new: 12, text: "}" },
      ],
      total: 5,
      headSha: HEAD_SHA,
    };
    vi.stubGlobal("fleetd", {
      platform: "linux",
      openExternal: (url: string) => {
        opened.push(url);
        return Promise.resolve({ ok: true });
      },
      app: { logError: () => Promise.resolve() },
    });
  },
  after: () => {
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  },
});

const makeRow = (number: number, extra: Partial<PrRow> = {}): PrRow => ({
  repo: REPO,
  number,
  url: number >= ownNumber(1) ? `fleetd://github.com/${REPO}/pull/${number}` : `https://github.com/${REPO}/pull/${number}`,
  title: number >= ownNumber(1) ? "Skip skipped checks on the train" : "Keep retry idempotent",
  state: "open",
  author: { role: "implementer" },
  review: { state: "approved", done: 2, needed: 2 },
  checks: { state: "passing", passed: 4, failed: 0, pending: 0 },
  createdAt: "2026-12-30T10:00:00.000Z",
  updatedAt: "2026-12-30T11:30:00.000Z",
  ...extra,
});

const render = async (ui: ReactNode) => {
  let listener: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push({ tool, input });
      if (tool === "pr_get") return Promise.resolve({ ok: true, output: detail });
      if (tool === "pr_files") return Promise.resolve({ ok: true, output: filesOut });
      if (tool === "pr_diff") return Promise.resolve({ ok: true, output: diffOut });
      if (tool === "agents_list") return Promise.resolve({ ok: true, output: { agents: [], at: "2026-12-30T12:00:00.000Z" } });
      if (tool === "pr_open_on_host") {
        return Promise.resolve({ ok: true, output: { url: `https://github.com/${REPO}/pull/3801` } });
      }
      if (tool === "pr_undo") {
        return Promise.resolve({ ok: true, output: { repo: REPO, number: ownNumber(13) } });
      }
      return Promise.resolve({ ok: true, output: { ok: true } });
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  act(() =>
    dom.root.render(
      <DataProvider layer={createDataLayer(hub)}>
        <TooltipProvider>
          <Toaster>{ui}</Toaster>
        </TooltipProvider>
      </DataProvider>,
    ),
  );
  act(() => {
    listener(live());
    listener(snapshot(1));
  });
  for (let i = 0; i < 6; i++) await settle();
};

const findButton = (text: string) =>
  Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent.trim() === text || b.getAttribute("aria-label") === text);

const clickButton = async (text: string) => {
  const b = findButton(text);
  if (!b) throw new Error(`No button "${text}"`);
  act(() => b.click());
  for (let i = 0; i < 4; i++) await settle();
};

const setInput = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  act(() => {
    const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
};

it("renders a fleetd change (C12) with can-gated actions, record, strict checks, comments, and never exposes fleetd://", async () => {
  const record: ChangeRecord = {
    writtenBy: { person: { personId: "P2", name: "Dana" } },
    orderedBy: { personId: "P1", name: "Sam" },
    baseBranch: "main",
    reviewers: [
      { who: { agent: { role: "reviewer" } }, model: "gpt-6.3-astra", verdict: "approved", at: "2026-12-30T11:10:00.000Z", headSha: HEAD_SHA },
    ],
    checks: [
      { name: "unit", result: "success", sha: HEAD_SHA, url: "https://github.com/acme/cloud/actions/runs/91" },
      { name: "migrations", result: "skipped", sha: HEAD_SHA },
      { name: "smoke", result: "not_started", sha: HEAD_SHA },
    ],
    allowedBy: { at: "2026-12-30T11:15:00.000Z", rule: "merge train" },
    history: [
      { at: "2026-12-30T10:00:00.000Z", what: "opened", who: { person: { personId: "P2", name: "Dana" } }, text: "Opened C12" },
      { at: "2026-12-30T11:10:00.000Z", what: "review_passed", text: "Review passed" },
    ],
  };
  const threads: ChangeThread[] = [
    {
      id: "th-1",
      comments: [
        { id: "c-1", by: { person: { personId: "P1", name: "Sam" } }, at: "2026-12-30T11:20:00.000Z", text: "Double-check empty check lists too." },
      ],
    },
    {
      id: "th-2",
      path: "src/train.ts",
      line: 11,
      side: "new",
      comments: [
        { id: "c-2", by: { person: { personId: "P1", name: "Sam" } }, at: "2026-12-30T11:25:00.000Z", text: "Keep this helper pure." },
      ],
    },
  ];
  const can: ChangeAct[] = ["comment", "hold", "merge", "withdraw", "open_on_host", "urgent"];
  detail = {
    pr: makeRow(C12, {
      queue: { changeId: "X12", state: "ready", length: 1, heldFor: "person", canMerge: true },
    }),
    body: "Stops skipped checks from passing the train.",
    checks: [],
    history: [],
    reviews: [],
    links: { pr: C12_URL, checks: `${C12_URL}/checks`, files: `${C12_URL}/files` },
    can,
    threads,
    record,
  };

  await render(
    <PrDetail
      repo={REPO}
      number={C12}
      row={undefined}
      nowMs={NOW}
      tab="overview"
      onTab={() => undefined}
      onBack={() => undefined}
      githubSaid={false}
    />,
  );

  // Requests threads: true from PrDetail.
  expect(calls.find((c) => c.tool === "pr_get")?.input).toEqual({ repo: REPO, number: C12, threads: true });

  const text = dom.host.textContent;
  expect(text).toContain("C12");
  expect(text).not.toContain("fleetd://");
  expect(text).toContain("Dana");
  expect(text).toContain("Sam");
  // Routine allowedBy rule ("merge train") is omitted so it doesn't repeat Review and Checks.
  expect(text).not.toContain("Allowed by");
  // Strict checks: skipped and not_started are "didn’t run", never "failed" or "passed".
  expect(text).toContain("2 checks didn’t run");
  expect(text).not.toContain("failed");
  expect(text).toContain("migrations");
  expect(text).toContain("didn’t run");
  expect(text).toContain("Double-check empty check lists too.");
  // On fleetd-only changes, whole-change threads (without path) count toward the Comments open total.
  expect(dom.host.querySelector('section[aria-label="Comments"] h3')?.parentElement?.textContent).toContain("2 open");
  // No external link button on the header since pr.url is fleetd:// (not an https URL).
  expect(findButton("Open on GitHub")).toBeUndefined();

  // Hold button calls pr_hold with optional reason.
  await clickButton("Hold");
  const holdInput = document.querySelector<HTMLInputElement>('input[placeholder="Waiting for product sign-off"]');
  if (!holdInput) throw new Error("Missing hold input");
  setInput(holdInput, "Waiting on deploy window");
  const dialogHold = Array.from(document.querySelectorAll<HTMLButtonElement>('div[role="dialog"] button')).find((b) => b.textContent.trim() === "Hold");
  if (!dialogHold) throw new Error("Missing dialog Hold button");
  act(() => dialogHold.click());
  for (let i = 0; i < 4; i++) await settle();
  expect(calls.find((c) => c.tool === "pr_hold")?.input).toEqual({
    repo: REPO,
    number: C12,
    hold: true,
    why: "Waiting on deploy window",
  });

  // Post a whole-change comment via pr_comment.
  const commentBox = dom.host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Add a comment"]');
  if (!commentBox) throw new Error("Missing comment box");
  setInput(commentBox, "Looks ready once deploy finishes.");
  await clickButton("Comment");
  const posted = calls.find((c) => c.tool === "pr_comment")?.input as Record<string, unknown>;
  expect(posted).toMatchObject({ repo: REPO, number: C12, text: "Looks ready once deploy finishes." });
  expect(typeof posted["clientRequestId"]).toBe("string");

  // Resolve thread th-1 via pr_thread_resolve.
  await clickButton("Resolve");
  expect(calls.find((c) => c.tool === "pr_thread_resolve")?.input).toEqual({
    repo: REPO,
    number: C12,
    thread: "th-1",
    resolved: true,
  });

  // More actions menu is present when open_on_host / withdraw are in `can`.
  expect(findButton("More actions")).toBeDefined();
});

it("renders a held change and calls pr_hold { hold: false } on Release", async () => {
  const hold: ChangeHold = {
    by: { person: { personId: "P1", name: "Sam" } },
    at: "2026-12-30T11:40:00.000Z",
    why: "Wait until after lunch",
  };
  detail = {
    pr: makeRow(C12, { hold }),
    body: "Hold test",
    checks: [],
    history: [],
    reviews: [],
    links: { pr: C12_URL, checks: `${C12_URL}/checks`, files: `${C12_URL}/files` },
    can: ["release", "comment"],
  };

  await render(
    <PrDetail
      repo={REPO}
      number={C12}
      row={undefined}
      nowMs={NOW}
      tab="overview"
      onTab={() => undefined}
      onBack={() => undefined}
      githubSaid={false}
    />,
  );

  expect(dom.host.textContent).toContain("On hold");
  expect(dom.host.textContent).toContain("Wait until after lunch");
  expect(findButton("Hold")).toBeUndefined();
  expect(findButton("Merge")).toBeUndefined();

  await clickButton("Release");
  expect(calls.find((c) => c.tool === "pr_hold")?.input).toEqual({ repo: REPO, number: C12, hold: false });
});

it("renders a pull-request change (#3726) with the exact same page and opens GitHub when pr.url is https", async () => {
  detail = {
    pr: makeRow(3726, { state: "merged" }),
    body: "Idempotent retries.",
    checks: [],
    history: [],
    reviews: [],
    links: { pr: PR_URL, checks: `${PR_URL}/checks`, files: `${PR_URL}/files` },
    can: ["undo"],
    record: {
      writtenBy: { agent: { role: "implementer", title: "Retry writer" } },
      baseBranch: "main",
      reviewers: [],
      checks: [{ name: "ci", result: "success", sha: HEAD_SHA }],
      landed: { sha: "abcdef1234567890", at: "2026-12-30T11:50:00.000Z", undoneBy: ownNumber(14) },
      history: [{ at: "2026-12-30T11:50:00.000Z", what: "landed", text: "Landed on main" }],
    },
  };

  await render(
    <PrDetail
      repo={REPO}
      number={3726}
      row={undefined}
      nowMs={NOW}
      tab="overview"
      onTab={() => undefined}
      onBack={() => undefined}
      githubSaid={false}
      project={{ machineId: "devbox", projectId: "p1" }}
    />,
  );

  expect(dom.host.textContent).toContain("#3726");
  expect(dom.host.textContent).toContain("abcdef1");
  expect(dom.host.textContent).toContain("C14");
  expect(findButton("Hold")).toBeUndefined();
  expect(findButton("Merge")).toBeUndefined();
  // Header external link opens GitHub URL.
  await clickButton("Open on GitHub");
  expect(opened).toEqual([PR_URL]);
});

it("keeps older servers working when can, threads, record, hold, and hostPr are all absent", async () => {
  detail = {
    pr: makeRow(3726, {
      queue: { changeId: "X3726", state: "ready", length: 1, heldFor: "person", canMerge: true },
    }),
    body: "Older server body.",
    checks: [{ name: "build", state: "passing" }],
    history: [{ at: "2026-12-30T11:00:00.000Z", kind: "opened", text: "Opened pull request" } as never],
    reviews: [],
    links: { pr: PR_URL, checks: `${PR_URL}/checks`, files: `${PR_URL}/files` },
  };

  await render(
    <PrDetail
      repo={REPO}
      number={3726}
      row={undefined}
      nowMs={NOW}
      tab="overview"
      onTab={() => undefined}
      onBack={() => undefined}
      githubSaid={false}
    />,
  );

  expect(dom.host.textContent).toContain("#3726");
  expect(dom.host.textContent).toContain("Older server body.");
  expect(dom.host.textContent).toContain("build");
  expect(findButton("Merge")).toBeDefined();
  expect(findButton("Hold")).toBeUndefined();
  expect(findButton("More actions")).toBeUndefined();
  expect(dom.host.querySelector('textarea[aria-label="Add a comment"]')).toBeNull();
});

it.each([C12, 3726])("shows threads and anchors a new line comment on C12 opened through %i", async (number) => {
  const threads: ChangeThread[] = [
    {
      id: "th-open",
      path: "src/train.ts",
      line: 11,
      side: "new",
      comments: [
        { id: "c-10", by: { person: { personId: "P1", name: "Sam" } }, at: "2026-12-30T11:30:00.000Z", text: "Check empty array case." },
      ],
    },
    {
      id: "th-done",
      path: "src/train.ts",
      line: 12,
      side: "new",
      resolved: { at: "2026-12-30T11:20:00.000Z", by: { person: { personId: "P1", name: "Sam" } } },
      comments: [
        { id: "c-11", by: { person: { personId: "P1", name: "Sam" } }, at: "2026-12-30T11:15:00.000Z", text: "Already cleaned up." },
      ],
    },
  ];
  detail = {
    pr: makeRow(C12, { hostPr: { number: 3726, url: PR_URL } }),
    body: "",
    checks: [],
    history: [],
    reviews: [],
    links: { pr: C12_URL, checks: `${C12_URL}/checks`, files: `${C12_URL}/files` },
    can: ["comment"],
    threads,
  };

  await render(
    <PrDetail repo={REPO} number={number} row={undefined} nowMs={NOW} tab="changes" onTab={() => undefined} onBack={() => undefined} githubSaid={false} />,
  );
  await vi.waitFor(() => expect(dom.host.textContent).toContain("allChecksPassed"));

  // Open thread is visible; resolved thread is collapsed by default.
  expect(dom.host.textContent).toContain("Check empty array case.");
  expect(dom.host.textContent).not.toContain("Already cleaned up.");
  expect(dom.host.textContent).toContain("Resolved");

  // Click gutter "+" on line 10 to open an inline composer and post a comment.
  const gutterBtn = findButton("Comment on line 10");
  if (!gutterBtn) throw new Error("Missing gutter comment button");
  act(() => gutterBtn.click());
  await settle();

  const inlineBox = dom.host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment on src/train.ts line 10"]');
  if (!inlineBox) throw new Error("Missing inline comment box");
  setInput(inlineBox, "Nice and readable.");
  await clickButton("Comment");

  const posted = calls.find((c) => c.tool === "pr_comment")?.input as Record<string, unknown>;
  expect(posted).toMatchObject({
    repo: REPO,
    number: C12,
    path: "src/train.ts",
    line: 10,
    side: "new",
    headSha: HEAD_SHA,
    text: "Nice and readable.",
  });
});

it("merges recorded sign-offs into one Review section, uses model names instead of A writer/A reviewer, and shows skipped checks as didn't run", async () => {
  detail = {
    pr: makeRow(C12, {
      checks: { state: "failing", passed: 2, failed: 1, pending: 0 },
      council: {
        verdict: "approved",
        short: "Approved by 2 reviewers",
        line: "Approved by 2 reviewers.",
        round: 1,
        rounds: 3,
        current: true,
        lanes: [
          { taskId: "R1", company: "Anthropic", model: "Opus 5.5", effort: "high", verdict: "approved" },
          { taskId: "R2", company: "OpenAI", model: "GPT-6.3 Astra", effort: "high", verdict: "approved" },
        ],
        findings: [],
      },
    }),
    additions: 44,
    deletions: 9,
    changedFiles: 1,
    body: "Unifies review and check wording.",
    checks: [
      { name: "unit", state: "passing", conclusion: "success" },
      { name: "typecheck", state: "passing", conclusion: "success" },
      { name: "migrations", state: "failing", conclusion: "skipped" },
    ],
    history: [],
    reviews: [],
    links: { pr: C12_URL, checks: `${C12_URL}/checks`, files: `${C12_URL}/files` },
    can: ["comment", "hold", "merge"],
    threads: [
      {
        id: "th-m1",
        comments: [
          { id: "cm-1", by: { agent: { role: "reviewer", taskId: "R1" } }, at: "2026-12-30T11:18:00.000Z", text: "Looks good." },
        ],
      },
    ],
    record: {
      writtenBy: { agent: { role: "implementer", taskId: "W1" } },
      baseBranch: "main",
      reviewers: [
        { who: { agent: { role: "reviewer", taskId: "R1" } }, model: "Opus 5.5", verdict: "approved", at: "2026-12-30T11:10:00.000Z", headSha: HEAD_SHA },
        { who: { agent: { role: "reviewer", taskId: "R2" } }, model: "GPT-6.3 Astra", verdict: "approved", at: "2026-12-30T11:12:00.000Z", headSha: HEAD_SHA },
      ],
      checks: [],
      allowedBy: { at: "2026-12-30T11:15:00.000Z", rule: "Approved by 2 reviewers and all checks passed" },
      history: [
        { at: "2026-12-30T11:10:00.000Z", what: "reviewed", who: { agent: { role: "reviewer", taskId: "R2" } }, text: "Approved change" },
      ],
    },
  };

  await render(
    <PrDetail
      repo={REPO}
      number={C12}
      row={undefined}
      nowMs={NOW}
      tab="overview"
      onTab={() => undefined}
      onBack={() => undefined}
      githubSaid={false}
    />,
  );

  const text = dom.host.textContent;
  // Single Review section: no "Recorded sign-off", commit SHA shown on reviewer rows, each reviewer listed once.
  expect(text).not.toContain("Recorded sign-off");
  expect(text).toContain(HEAD_SHA.slice(0, 7));
  expect(dom.host.querySelectorAll('section[aria-label="Review"] li').length).toBe(2);
  // Model names, never "A reviewer" or "A writer".
  expect(text).not.toContain("A reviewer");
  expect(text).not.toContain("A writer");
  expect(text).toContain("Opus 5.5");
  expect(text).toContain("GPT-6.3 Astra");
  // Skipped check reads "1 check didn’t run", never "1 check failed", even when summary had failed: 1.
  expect(text).toContain("1 check didn’t run");
  expect(text).not.toContain("1 check failed");
  expect(text).toContain("2 passed · 1 didn’t run");
  // Routine Allowed by is hidden.
  expect(text).not.toContain("Allowed by");

  // Diff view shows +44 −9 only once (in header meta, not repeated in diff bar).
  await render(
    <PrDetail
      repo={REPO}
      number={C12}
      row={undefined}
      nowMs={NOW}
      tab="changes"
      onTab={() => undefined}
      onBack={() => undefined}
      githubSaid={false}
    />,
  );
  await vi.waitFor(() => expect(dom.host.textContent).toContain("1 file"));
  expect(dom.host.textContent.match(/\+44/gu)?.length).toBe(1);
});

it("shows Allowed by when a person let it land or a rule was waived", async () => {
  detail = {
    pr: makeRow(C12),
    body: "Manual approval.",
    checks: [],
    history: [],
    reviews: [],
    links: { pr: C12_URL, checks: `${C12_URL}/checks`, files: `${C12_URL}/files` },
    can: [],
    record: {
      writtenBy: { person: { personId: "P2", name: "Dana" } },
      baseBranch: "main",
      reviewers: [],
      checks: [],
      allowedBy: { at: "2026-12-30T11:45:00.000Z", person: { personId: "P1", name: "Sam" }, rule: "Waived migrations check" },
      history: [],
    },
  };

  await render(
    <PrDetail
      repo={REPO}
      number={C12}
      row={undefined}
      nowMs={NOW}
      tab="overview"
      onTab={() => undefined}
      onBack={() => undefined}
      githubSaid={false}
    />,
  );

  expect(dom.host.textContent).toContain("Allowed by");
  expect(dom.host.textContent).toContain("Sam · Waived migrations check");
});

it.each([3726, C12])("hides Reply and Resolve only on general GitHub comments on %i", async (PR_NUM) => {
  const PR_URL = `https://github.com/${REPO}/pull/${String(PR_NUM)}`;
  detail = {
    pr: makeRow(PR_NUM, { url: PR_URL }),
    body: "Pull request with general and inline comments.",
    checks: [],
    history: [],
    reviews: [],
    links: { pr: PR_URL, checks: `${PR_URL}/checks`, files: `${PR_URL}/files` },
    can: ["comment"],
    threads: [
      {
        id: "IC_general_1",
        comments: [
          { id: "IC_general_1", by: { login: "dana" }, at: "2026-12-30T11:15:00.000Z", text: "General PR comment." },
        ],
      },
      {
        id: "PRRT_review_1",
        path: "src/train.ts",
        line: 11,
        side: "new",
        comments: [
          { id: "PRRC_1", by: { login: "sam" }, at: "2026-12-30T11:20:00.000Z", text: "Inline review thread." },
        ],
      },
    ],
  };

  await render(
    <PrDetail
      repo={REPO}
      number={PR_NUM}
      row={undefined}
      nowMs={NOW}
      tab="overview"
      onTab={() => undefined}
      onBack={() => undefined}
      githubSaid={false}
    />,
  );

  // General GitHub PR comments are excluded from the open thread count: only the 1 open line thread counts.
  expect(dom.host.querySelector('section[aria-label="Comments"] h3')?.parentElement?.textContent).toContain("1 open");

  const generalEl = dom.host.querySelector('[data-thread="IC_general_1"]');
  const reviewEl = dom.host.querySelector('[data-thread="PRRT_review_1"]');
  if (!generalEl || !reviewEl) throw new Error("Missing rendered threads");

  // General GitHub PR comments are not review threads: no Reply or Resolve buttons.
  const generalButtons = [...generalEl.querySelectorAll("button")].map((b) => b.textContent.trim());
  expect(generalButtons).not.toContain("Reply");
  expect(generalButtons).not.toContain("Resolve");

  // Line review threads keep Reply and Resolve and call pr_comment / pr_thread_resolve.
  const reviewButtons = [...reviewEl.querySelectorAll("button")];
  const replyBtn = reviewButtons.find((b) => b.textContent.trim() === "Reply");
  const resolveBtn = reviewButtons.find((b) => b.textContent.trim() === "Resolve");
  if (!replyBtn || !resolveBtn) throw new Error("Missing Reply/Resolve on PR review thread");

  act(() => replyBtn.click());
  await settle();
  const replyBox = reviewEl.querySelector<HTMLTextAreaElement>('textarea[aria-label="Reply"]');
  if (!replyBox) throw new Error("Missing reply box");
  setInput(replyBox, "Handled in the latest push.");
  const postReplyBtn = [...reviewEl.querySelectorAll("button")].find((b) => b.textContent.trim() === "Reply");
  if (!postReplyBtn) throw new Error("Missing Reply submit button");
  act(() => postReplyBtn.click());
  for (let i = 0; i < 4; i++) await settle();

  const replyCall = calls.find((c) => c.tool === "pr_comment")?.input as Record<string, unknown>;
  expect(replyCall).toMatchObject({
    repo: REPO,
    number: PR_NUM,
    replyTo: "PRRT_review_1",
    text: "Handled in the latest push.",
  });
  expect(typeof replyCall["clientRequestId"]).toBe("string");

  const resolveAfter = [...reviewEl.querySelectorAll("button")].find((b) => b.textContent.trim() === "Resolve");
  if (!resolveAfter) throw new Error("Missing Resolve button after reply");
  act(() => resolveAfter.click());
  for (let i = 0; i < 4; i++) await settle();

  expect(calls.find((c) => c.tool === "pr_thread_resolve")?.input).toEqual({
    repo: REPO,
    number: PR_NUM,
    thread: "PRRT_review_1",
    resolved: true,
  });
});

it("omits Comments status when a GitHub PR has only general comments, and shows all resolved once line threads are resolved", async () => {
  const PR_NUM = 89;
  detail = {
    pr: makeRow(PR_NUM, { url: `https://github.com/${REPO}/pull/${PR_NUM}` }),
    body: "PR with general comments.",
    checks: [],
    history: [],
    reviews: [],
    links: {
      pr: `https://github.com/${REPO}/pull/${PR_NUM}`,
      checks: `https://github.com/${REPO}/pull/${PR_NUM}/checks`,
      files: `https://github.com/${REPO}/pull/${PR_NUM}/files`,
    },
    threads: [
      {
        id: "IC_only_general",
        comments: [
          { id: "IC_only_general", by: { login: "dana" }, at: "2026-12-30T11:10:00.000Z", text: "Looks good." },
        ],
      },
    ],
  };

  await render(
    <PrDetail
      repo={REPO}
      number={PR_NUM}
      row={undefined}
      nowMs={NOW}
      tab="overview"
      onTab={() => undefined}
      onBack={() => undefined}
      githubSaid={false}
    />,
  );

  // Only a general GitHub comment: omit open/resolved status from the Comments header.
  expect(dom.host.querySelector('section[aria-label="Comments"] h3')?.parentElement?.textContent).toBe("Comments");

  // With a general comment plus a resolved review thread, header shows "all resolved" (not "1 open").
  const PR_RESOLVED = 90;
  detail = {
    pr: makeRow(PR_RESOLVED, { url: `https://github.com/${REPO}/pull/${PR_RESOLVED}` }),
    body: "PR with a general comment and a resolved line thread.",
    checks: [],
    history: [],
    reviews: [],
    links: {
      pr: `https://github.com/${REPO}/pull/${PR_RESOLVED}`,
      checks: `https://github.com/${REPO}/pull/${PR_RESOLVED}/checks`,
      files: `https://github.com/${REPO}/pull/${PR_RESOLVED}/files`,
    },
    threads: [
      {
        id: "IC_only_general",
        comments: [
          { id: "IC_only_general", by: { login: "dana" }, at: "2026-12-30T11:10:00.000Z", text: "Looks good." },
        ],
      },
      {
        id: "PRRT_resolved_1",
        path: "src/train.ts",
        line: 11,
        side: "new",
        resolved: { by: { login: "sam" }, at: "2026-12-30T11:25:00.000Z" },
        comments: [
          { id: "PRRC_r1", by: { login: "sam" }, at: "2026-12-30T11:20:00.000Z", text: "Resolved inline thread." },
        ],
      },
    ],
  };

  await render(
    <PrDetail
      repo={REPO}
      number={PR_RESOLVED}
      row={undefined}
      nowMs={NOW}
      tab="overview"
      onTab={() => undefined}
      onBack={() => undefined}
      githubSaid={false}
    />,
  );

  expect(dom.host.querySelector('section[aria-label="Comments"] h3')?.parentElement?.textContent).toBe("Commentsall resolved");
});
