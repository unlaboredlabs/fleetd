// @vitest-environment happy-dom
// A second repo's computer: a read that fails says so and is tried again, rather than the setting going missing.
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { CallOutcome } from "../../../shared/hub";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { snapshot } from "../../src/data/fixtures.test-util";
import { UiProvider } from "../../ui";
import { button, click, domRoot, fakeHub, LIVE, settle } from "../dom.test-util";
import { RepoComputer } from "./Computer";
import { SETTINGS } from "./projectPage.test-util";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});
const dom = domRoot();

async function open(answer: () => CallOutcome) {
  const { hub, push } = fakeHub((tool) => Promise.resolve(tool === "project_settings_get" ? answer() : { ok: true, output: {} }));
  await dom.render(
    <UiProvider>
      <DataProvider layer={createDataLayer(hub)}>
        <RepoComputer project={{ machineId: "devbox", projectId: "p1" }} repo={"site"} />
      </DataProvider>
    </UiProvider>,
  );
  await act(async () => {
    push(LIVE);
    push(snapshot(1));
    await Promise.resolve();
  });
  await settle();
  await settle();
}
const refused = (code: string, message: string) => ({ ok: false, error: { code, message } }) as CallOutcome;

it("says a repo's computer couldn't be read, and reads it again on Try again", async () => {
  let answer = refused("invalid_state", "devbox is offline");
  await open(() => answer);
  // A read that failed is asked again by itself first.
  await vi.waitFor(() => expect(dom.host.textContent).not.toBe(""), { timeout: 10_000 });
  expect(dom.host.textContent).toContain("Computer: site");
  expect(dom.host.textContent).toContain("Couldn't read this repo's computer: devbox is offline");
  answer = { ok: true, output: { settings: SETTINGS } };
  await click(button("Try again"));
  await settle();
  expect(dom.host.textContent).not.toContain("Couldn't read");
}, 15_000);

it("shows nothing for a repo the bot no longer has", async () => {
  await open(() => refused("not_found", "Bot p1 on devbox has no repo site."));
  expect(dom.host.textContent).toBe("");
});
