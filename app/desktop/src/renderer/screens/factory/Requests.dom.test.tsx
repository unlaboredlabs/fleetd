// @vitest-environment happy-dom
// Request time on Factory: per-order median/p90, delta, still-open list longest-first, expandable completed list, and no internal IDs.
import { act } from "react";
import { expect, it } from "vitest";
import type { MetricsRequests, ProjectRef } from "../../../shared/contracts";
import { UiProvider } from "../../ui";
import { click, domRoot, settle } from "../dom.test-util";
import { toHash } from "../shell/routes";
import { Requests } from "./Requests";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const dom = domRoot();

const BOT: ProjectRef = { machineId: "devbox", projectId: "p1" };

const busy: MetricsRequests = {
  done: 2,
  fromOpened: 1,
  medianMs: 2 * 3_600_000,
  p90Ms: 3 * 3_600_000,
  previousDone: 3,
  previousMedianMs: 4 * 3_600_000,
  previousP90Ms: 6 * 3_600_000,
  open: 2,
  oldestOpenMs: 3 * 86_400_000,
  stopped: 1,
  automated: 2,
  betweenBots: 12,
  openOrders: [
    {
      workstreamId: "W31",
      title: "Investigate webhook retries",
      projectRef: BOT,
      requestedAt: "2026-11-12T12:00:00.000Z",
      requestedBasis: "opened",
      durationMs: 3 * 86_400_000,
    },
    {
      workstreamId: "W32",
      title: "Tighten export CSV spacing",
      projectRef: BOT,
      requestedAt: "2026-11-15T07:00:00.000Z",
      requestedBasis: "chat",
      messageId: "m7",
      durationMs: 5 * 3_600_000,
    },
  ],
  doneOrders: [
    {
      workstreamId: "W12",
      title: "Compare payment providers",
      projectRef: BOT,
      requestedAt: "2026-11-14T10:00:00.000Z",
      requestedBasis: "opened",
      doneAt: "2026-11-14T11:00:00.000Z",
      durationMs: 1 * 3_600_000,
    },
    {
      workstreamId: "W11",
      title: "Ship checkout redesign",
      projectRef: BOT,
      requestedAt: "2026-11-13T09:00:00.000Z",
      requestedBasis: "chat",
      doneAt: "2026-11-13T12:00:00.000Z",
      durationMs: 3 * 3_600_000,
    },
  ],
};

const empty: MetricsRequests = {
  done: 0,
  fromOpened: 0,
  previousDone: 0,
  open: 0,
  stopped: 0,
  automated: 0,
  doneOrders: [],
  openOrders: [],
};

it("shows median, p90, comparison, open orders longest first, expandable completed list, and no internal IDs", async () => {
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <Requests
          requests={busy}
          all
          orderTitle={() => undefined}
          projectTitle={() => "Shop"}
          chatHref={(project, message) => toHash({ id: "project", project, message: message ?? null })}
        />
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await settle();

  const text = dom.host.textContent;
  expect(text).toContain("Request time");
  expect(text).toContain("2h");
  expect(text).toContain("3h");
  expect(text).toContain("2h faster");
  expect(text).toContain("Oldest open 3d");
  expect(text).toContain("1 cancelled");
  expect(text).toContain("2 automated apart");
  expect(text).toContain("12 between bots");
  expect(text).toContain("Counts until the lead marked it done.");

  // Open orders are visible immediately, longest first, with no internal W-ids.
  const openRows = [...dom.host.querySelectorAll("tbody tr")];
  expect(openRows).toHaveLength(2);
  expect(openRows[0]?.textContent).toContain("Investigate webhook retries");
  expect(openRows[0]?.textContent).toContain("3d");
  expect(openRows[0]?.textContent).toContain("From opening");
  expect(openRows[0]?.querySelector("a")?.hash).toBe("#/project/devbox/p1");
  expect(openRows[1]?.querySelector("a")?.hash).toBe("#/project/devbox/p1?message=m7");
  expect(openRows[1]?.textContent).toContain("Tighten export CSV spacing");
  expect(openRows[1]?.textContent).toContain("5h");
  expect(text).not.toMatch(/\bW[1-9][0-9]*\b/);

  // Opening the Completed requests list shows the done orders behind the figure.
  const details = dom.host.querySelector("details");
  expect(details).not.toBeNull();
  await act(async () => {
    if (details) {
      details.open = true;
      details.dispatchEvent(new Event("toggle"));
    }
    await Promise.resolve();
  });
  const afterExpand = dom.host.textContent;
  expect(afterExpand).toContain("Compare payment providers");
  expect(details?.querySelector("tbody tr")?.textContent).toContain("From opening");
  expect(afterExpand).toContain("Ship checkout redesign");
  expect(afterExpand).not.toMatch(/\bW[1-9][0-9]*\b/);

  // "How it's measured" opens the explanation dialog.
  const howBtn = [...dom.host.querySelectorAll("button")].find((b) => b.textContent.includes("How it’s measured"));
  expect(howBtn).toBeDefined();
  if (howBtn) await click(howBtn);
  expect(document.body.textContent).toContain("unfinished work on archived bots");
  expect(document.body.textContent).toContain("Stored records do not show when a result was checked in the real product.");
});

it("renders cleanly for an empty period with no completed or open requests", async () => {
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <Requests
          requests={empty}
          all={false}
          orderTitle={() => undefined}
          projectTitle={() => "Shop"}
          chatHref={(r) => `#/project/${r.machineId}/${r.projectId}`}
        />
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await settle();

  const text = dom.host.textContent;
  expect(text).toContain("Request time");
  expect(text).toContain("No requests in this range");
  expect(text).toContain("No completed requests");
  expect(text).toContain("Nothing unfinished");
  expect(text).toContain("Counts until the lead marked it done.");
  expect(dom.host.querySelector("table")).toBeNull();
});
