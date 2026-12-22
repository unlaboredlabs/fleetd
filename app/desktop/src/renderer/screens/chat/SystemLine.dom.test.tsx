// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import { AT, project } from "../../src/data/fixtures.test-util";
import { button, click, domRoot } from "../dom.test-util";
import { EventBody, SystemLine } from "./SystemLine";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const retry = vi.hoisted(() => Promise.withResolvers<undefined>());
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "darwin", fixture: null }));
vi.mock("./EventBody", () => { throw new TypeError("Failed to fetch dynamically imported module"); });
vi.mock("http://localhost:3000/assets/EventBody-test.js?retry", async () => {
  await retry.promise;
  return { EventBody: () => <div>Keep receipts in English.</div> };
});

const row = domRoot();

it("shows progress and opens the clicked line after a failed first download", async () => {
  const link = document.createElement("link");
  link.rel = "modulepreload";
  link.href = `${location.origin}/assets/EventBody-test.js`;
  document.head.append(link);
  const message = { messageId: "m1", projectRef: project, seq: 1, author: "system", state: "final", text: "", createdAt: AT } as const;
  await row.render(
    <SystemLine id="m1" entry="event" label="Remembered">
      <EventBody project={project} message={message} />
    </SystemLine>,
  );
  await click(button("Remembered"));
  expect(row.host.textContent).toContain("Loading details…");
  await act(async () => {
    retry.resolve(undefined);
    await retry.promise;
  });
  await vi.waitFor(() => expect(row.host.textContent).toContain("Keep receipts in English."));
  link.remove();
});
