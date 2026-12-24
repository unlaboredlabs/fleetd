// @vitest-environment happy-dom
// Settings › Bots: the count beside the search is the bots it lists, and a member who opens Bot defaults is told why
// there is nothing to change.
import { act } from "react";
import { expect, it, vi } from "vitest";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { domRoot, fakeHub, LIVE, settle } from "../dom.test-util";
import { projectSnapshot } from "./projectPage.test-util";
import { ProjectList } from "./ProjectList";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});
const dom = domRoot();

async function open(defaults: boolean) {
  const { hub, push } = fakeHub((tool) =>
    Promise.resolve({ ok: true, output: tool === "hub_info" ? { admin: false, me: { personId: "p-bea", name: "Bea", role: "member", createdAt: "2026-11-26T10:00:00.000Z" } } : {} }),
  );
  await dom.render(
    <UiProvider>
      <DataProvider layer={createDataLayer(hub)}>
        <ProjectList defaults={defaults} state={{ query: "", top: 0 }} remember={() => undefined} />
      </DataProvider>
    </UiProvider>,
  );
  const first = projectSnapshot({});
  if (first.t === "snapshot") first.snapshot.projects.push({ ...first.snapshot.projects[0], projectId: "p2", title: "old shop", archivedAt: "2026-11-01T10:00:00.000Z" } as never);
  await act(async () => {
    push(LIVE);
    push(first);
    await Promise.resolve();
  });
  await settle();
  await settle();
  return dom.host.textContent;
}

it("counts the bots it lists, not the archived ones", async () => {
  const text = await open(false);
  expect(text).toContain("old shop");
  expect(text).toContain("1 bot");
  expect(text).not.toContain("2 bots");
});

it("tells a member why Bot defaults shows nothing", async () => {
  const text = await open(true);
  expect(text).toContain("Bot defaults");
  expect(text).toContain("Only owners and admins");
  expect(text).not.toContain("storefront");
});
