// @vitest-environment happy-dom
// A part's list shows the time the part counts: a command that ran partly beside another isn't listed whole there.
import { act } from "react";
import { expect, it, vi } from "vitest";
import { domRoot } from "../dom.test-util";
import { NO_NAMES } from "./format";
import { LinkedSheet } from "./Sheets";
import type { Span } from "./types";

// The list draws the rows that fit, and happy-dom lays nothing out.
const dom = domRoot({
  before: () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
  },
  after: () => vi.restoreAllMocks(),
});

const build: Span = { id: 1, kind: "tool.bash", cat: "tools", lane: "thread:devbox/t", status: "ok", label: "bun build", startMs: 0, endMs: 60_000, exclMs: 30_000 };

const listed = async (own: boolean) => {
  await act(async () => {
    dom.root.render(<LinkedSheet title="Running commands" answer={{ ok: true, value: [build] }} names={NO_NAMES} nowMs={60_000} own={own} onClose={() => undefined} onSpan={() => undefined} />);
    await Promise.resolve();
  });
  const text = [...document.querySelectorAll("button")].find((b) => b.textContent.includes("bun build"))?.textContent;
  dom.remount();
  return text;
};

it("lists a partly overlapped command at the time its part counts, and a finding's at its whole length", async () => {
  expect(await listed(true)).toMatch(/30s.*bun build.*of 1m: the rest overlapped other steps, which count it/);
  expect(await listed(false)).toMatch(/1m.*bun build$/);
});
