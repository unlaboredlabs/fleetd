// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { button, click } from "../dom.test-util";
import { projectPage, projectSnapshot } from "./projectPage.test-util";

vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});
const page = projectPage({
  answer: (tool) => tool === "hub_info" ? Promise.resolve({ ok: true, output: { admin: true, me: { role: "owner" } } }) : undefined,
});

const checkout = { machineId: "devbox", projectId: "p1" };
const repo = (key: string) => ({ name: "shop", repoId: "R1", checkout, repoKey: `${key}/acme/shop`, base: "main" });

for (const [key, host] of [["git.cafe", "GitCafe"], ["origin.cursor.com", "Origin"]] as const) {
  it(`opens a ${host} repo and explains why issues cannot start orders`, async () => {
    await page.render(projectSnapshot({ repos: [repo(key)], issueOrders: true }));
    expect(document.body.textContent).toContain(`acme/shop on ${host}`);
    expect(document.body.textContent).toContain("GitHub only for now.");
    expect(document.body.textContent).not.toContain("Start orders from GitHub issues");
    const open = document.querySelector<HTMLElement>('[aria-label="shop"] button');
    if (!open) throw new Error("Missing repo row");
    await click(open);
    expect(document.body.textContent).toContain("Pushes to");
  });

  it(`saves who merges for ${host} without offering batch modes`, async () => {
    await page.render(projectSnapshot({ repos: [repo(key)], merges: "fleetd" }), "rules");
    expect(document.body.textContent).toContain(`${host} has no way to test PRs together, so they merge one by one.`);
    expect(document.body.textContent).not.toContain("Merge, then verify");
    await click(button("You"));
    expect(page.sets()).toContainEqual({ ...checkout, merges: "people" });
  });
}

it("keeps merge modes for a GitHub repo alongside a serial repo", async () => {
  await page.render(projectSnapshot({ repos: [repo("git.cafe"), { ...repo("github.com"), repoId: "R2" }], merges: "fleetd" }), "rules");
  expect(document.body.textContent).toContain("Merge, then verify");
  expect(document.body.textContent).toContain("GitCafe has no way to test PRs together");
});
