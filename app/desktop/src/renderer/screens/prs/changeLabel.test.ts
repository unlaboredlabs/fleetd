// Tests for changeLabel, C-numbers, fleetd:// change addresses, and change event invalidation across desktop & web.
import { describe, expect, it } from "vitest";
import { changeLabel, changeRef, isOwn, isWebUrl, ownNumber, parsePrUrl, repoChangeRef, shortChangeRef } from "../../../shared/gitHost";
import { prLinks } from "../chat/format";
import { heardWords } from "../chat/heard";
import { mergeName, prList } from "../factory/model";
import { doingWords } from "../live/strip";
import { ciWaitsIn, ciWaitWords, mergeWords, waitWords } from "../live/waits";
import { describe as describeLane } from "../live/words";
import { prChoices, openingLine } from "../sessions/pickScreen";
import { waitLine } from "../sessions/model";
import { prOf } from "../checklist/model";
import { latestOf } from "../shell/latest";
import { laneName, NO_NAMES } from "../time/format";
import { effectsOf } from "../../src/data/effects";
import { checksDetail, checksShort, checksWord } from "./words";

const C12 = ownNumber(12);
const REPO = "acme/cloud";
const REPO_KEY = `github.com/${REPO}`;
const C12_URL = `fleetd://github.com/${REPO}/pull/${C12}`;

describe("changeLabel and shared address helpers", () => {
  it("formats pull requests as #N and fleetd changes as CN", () => {
    expect(changeLabel(3726)).toBe("#3726");
    expect(changeLabel(C12)).toBe("C12");
    expect(isOwn(3726)).toBe(false);
    expect(isOwn(C12)).toBe(true);
    expect(repoChangeRef(REPO, 3726)).toBe("acme/cloud#3726");
    expect(repoChangeRef(REPO, C12)).toBe("acme/cloud C12");
    expect(shortChangeRef(REPO, 3726)).toBe("cloud#3726");
    expect(shortChangeRef(REPO, C12)).toBe("cloud C12");
    expect(isWebUrl("https://github.com/acme/cloud/pull/3726")).toBe(true);
    expect(isWebUrl(C12_URL)).toBe(false);
    expect(parsePrUrl(C12_URL)).toEqual({ repo: REPO, number: C12 });
    expect(changeRef("C12", [REPO])).toEqual({ repo: REPO, number: C12 });
  });
});

describe("chat, spoken, and notifications formatting", () => {
  it("links #N, C12, and fleetd:// URLs without ever exposing fleetd:// text", () => {
    const out = prLinks(`See #3726, C12, and ${C12_URL}`, (p) => `pr:${p.repo ?? ""}:${p.number}`);
    expect(out).toContain("[#3726](pr::3726)");
    expect(out).toContain(`[C12](pr::${C12})`);
    expect(out).toContain(`[C12](pr:${REPO}:${C12})`);
    expect(out).not.toContain("fleetd://");
  });

  it("uses changeLabel in spoken chat previews and sidebar latest previews", () => {
    expect(heardWords("", [{ kind: "block", block: { kind: "pr", v: 1, repo: REPO, number: C12 } } as never])).toContain("C12");
    expect(heardWords("", [{ kind: "block", block: { kind: "pr", v: 1, repo: REPO, number: 3726 } } as never])).toContain("#3726");
    const last = latestOf([
      {
        id: "m1",
        author: "lead",
        state: "sent",
        text: "",
        createdAt: "2026-12-30T10:00:00.000Z",
        parts: [{ kind: "block", start: 0, end: 0, block: { kind: "pr", v: 1, repo: REPO, number: C12, title: "Fix train" } }],
      },
    ] as never);
    expect(last.text).toContain("C12");
    expect(last.text).not.toContain("#1000000012");
  });
});

describe("lists, train, live strip, factory, sessions, checklist, and time", () => {
  it("formats C12 in factory mergeName and prList", () => {
    const m = { repo: REPO_KEY, prNumber: C12, mergedAt: "2026-12-30T10:00:00.000Z", route: "train" } as never;
    expect(mergeName(m, [])).toBe("acme/cloud C12");
    expect(prList([m])).toBe("C12");
  });

  it("formats C12 in live waits, strip, and lane words", () => {
    const waits = ciWaitsIn(`waiting on wait_ci for ${C12_URL} (until it merges)`);
    expect(waits).toHaveLength(1);
    expect(waits[0]?.pr).toBe(C12);
    expect(ciWaitWords(waits)).toBe("C12 to merge");
    expect(mergeWords(C12, { state: "reviewing" }).words).toBe("C12 in review");
    expect(waitWords({ status: "idle", pr: { number: C12 } }, { words: "waiting for its PR to merge" })).toBe("C12 to merge");
    expect(doingWords({ role: "reviewer", pr: { number: C12 } as never }, { words: "working", tone: "quiet", thinking: false })).toBe("reviewing C12");
    expect(describeLane({ laneId: "l1", role: "implementer", title: "Writer", status: "done", pr: { number: C12 } as never } as never).words).toBe("done · C12");
  });

  it("formats C12 in sessions, checklist, and time", () => {
    expect(prChoices([{ repo: REPO, number: C12, state: "open", title: "Train fix" } as never])[0]?.label).toBe("C12 Train fix");
    expect(openingLine("installing", C12, "devbox")).toContain("C12");
    expect(waitLine({ id: "w1", kind: "android", machineId: "m1", since: "", ahead: 0, stage: "installing", pr: C12 }, "devbox").place).toContain("C12");
    expect(prOf(C12_URL)).toEqual({ repo: REPO, number: C12 });
    const names = { ...NO_NAMES, changes: new Map([["X12", C12]]) };
    expect(laneName(names, { lane: "change:X12" } as never)).toBe("C12");
  });
});

describe("data event invalidations", () => {
  it("refreshes pr_list and pr_get (not pr_files/pr_diff) for change.edited, change.thread, and change.host_pr", () => {
    for (const type of ["change.edited", "change.thread", "change.host_pr"]) {
      const fx = effectsOf({ seq: 1, type, ts: "2026-12-30T10:00:00.000Z", data: { repo: REPO, prNumber: C12 } } as never);
      const tools = fx.invalidate.map((i) => i.tool);
      expect(tools).toContain("pr_list");
      expect(tools).toContain("pr_get");
      expect(tools).not.toContain("pr_files");
      expect(tools).not.toContain("pr_diff");
    }
  });

  it("refreshes project_settings_get on project.settings", () => {
    const fx = effectsOf({ seq: 2, type: "project.settings", ts: "2026-12-30T10:00:00.000Z", machineId: "devbox", projectId: "p1", data: {} } as never);
    expect(fx.invalidate.some((i) => i.tool === "project_settings_get")).toBe(true);
  });
});

describe("check summary wording with skipped checks and capped lists", () => {
  it("reports skipped-only checks as didn't run both before and after detail arrives", () => {
    const summary = { state: "none" as const, passed: 0, failed: 0, pending: 0, notRun: 1 };
    expect(checksShort(summary)).toEqual({ text: "1 didn’t run", tone: "working" });
    expect(checksWord(summary)).toEqual({ text: "1 check didn’t run", tone: "working" });
    expect(checksWord(summary, {}, [{ name: "job0", state: "passing", conclusion: "skipped" }])).toEqual({
      text: "1 check didn’t run",
      tone: "working",
    });
  });

  it("preserves failed, pending, and didn't-run checks beyond the 60-check detail cap", () => {
    const sixtyPassing = Array.from({ length: 60 }, (_, i) => ({
      name: `job${String(i)}`,
      state: "passing" as const,
      conclusion: "success",
    }));

    const withFailure = { state: "failing" as const, passed: 60, failed: 1, pending: 0 };
    expect(checksWord(withFailure, {}, sixtyPassing)).toEqual({ text: "1 check failed", tone: "failed" });
    expect(checksDetail(withFailure, sixtyPassing)).toBe("60 passed · 1 failed");

    const withPending = { state: "pending" as const, passed: 60, failed: 0, pending: 1 };
    expect(checksWord(withPending, {}, sixtyPassing)).toEqual({ text: "1 check running", tone: "working" });
    expect(checksDetail(withPending, sixtyPassing)).toBe("60 passed · 1 running");

    const withNotRun = { state: "passing" as const, passed: 60, failed: 0, pending: 0, notRun: 1 };
    expect(checksWord(withNotRun, {}, sixtyPassing)).toEqual({ text: "1 check didn’t run", tone: "working" });
    expect(checksDetail(withNotRun, sixtyPassing)).toBe("60 passed · 1 didn’t run");
  });
});
