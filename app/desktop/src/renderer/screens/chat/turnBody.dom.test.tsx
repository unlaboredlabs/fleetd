// @vitest-environment happy-dom
// "Done in … · 1 agent" opens to the agent it counts, never "It started no agents…" because tasks_list stayed cached
// from an earlier turn or because TurnBody dropped a QA review that ChatMessage.closed counted.
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { Task } from "../../../shared/contracts";
import { project, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { domRoot, fakeHub, LIVE } from "../dom.test-util";
import { TurnBody } from "./TurnBody";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "darwin", fixture: null }));

const root = domRoot();
const flush = () => act(() => new Promise<void>((r) => setTimeout(r, 150)));

const task = (over: Partial<Task> & Pick<Task, "taskId" | "workstreamId" | "title">): Task => ({
  projectRef: project,
  kind: "write",
  state: "done",
  prompt: over.title,
  attempt: 1,
  createdAt: "2026-12-25T22:00:10.000Z",
  startedAt: "2026-12-25T22:00:12.000Z",
  endedAt: "2026-12-25T22:01:50.000Z",
  ...over,
});

it("refetches tasks_list after a task runs so a closed order's stamp shows its agent", async () => {
  let tasks: Task[] = [];
  const fake = fakeHub((tool) => {
    if (tool === "tasks_list") return Promise.resolve({ ok: true, output: { tasks, next: "" } });
    return Promise.resolve({ ok: true, output: {} });
  });
  const layer = createDataLayer(fake.hub);
  const turn = { since: Date.parse("2026-12-25T22:00:00.000Z"), until: Date.parse("2026-12-25T22:02:00.000Z") };

  // Earlier turn opened before the agent existed: caches an empty tasks_list.
  await root.render(
    <DataProvider layer={layer}>
      <TurnBody turn={turn} order={undefined} project={project} onOpen={() => undefined} />
    </DataProvider>,
  );
  act(() => {
    fake.push(LIVE);
    fake.push(snapshot(1));
  });
  await flush();
  expect(root.host.textContent).toContain("It started no agents");

  // Unmount popover, then an agent runs and finishes on W1 while another request arrived.
  await root.render(<DataProvider layer={layer}><div /></DataProvider>);
  tasks = [task({ taskId: "T1", workstreamId: "W1", title: "Fix landing footer", result: { at: "2026-12-25T22:01:50.000Z", status: "done", tail: "", files: [{ path: "src/footer.tsx", additions: 5, deletions: 1 }] } })];
  act(() => {
    fake.push({
      t: "event",
      event: { seq: 2, at: "2026-12-25T22:01:50.000Z", type: "task.done", machineId: project.machineId, projectId: project.projectId, summary: "done", data: { taskId: "T1", workstreamId: "W1" } },
    });
  });
  await flush();

  // Opening the closed order's stamp ("Done in 1m 56s · 1 agent") shows the counted agent and its file.
  await root.render(
    <DataProvider layer={layer}>
      <TurnBody turn={turn} order="W1" project={project} onOpen={() => undefined} />
    </DataProvider>,
  );
  await flush();
  expect(root.host.textContent).toContain("Fix landing footer");
  expect(root.host.textContent).toContain("footer.tsx");
  expect(root.host.textContent).not.toContain("It started no agents");
});

it("shows QA reviews that ChatMessage.closed counts while keeping train reviews out", async () => {
  const tasks: Task[] = [
    task({ taskId: "T2", workstreamId: "W2", title: "Check signup flow", kind: "review", qa: true }),
    task({ taskId: "T3", workstreamId: "W2", title: "Train review #12", kind: "review" }),
  ];
  const fake = fakeHub((tool) => {
    if (tool === "tasks_list") return Promise.resolve({ ok: true, output: { tasks, next: "" } });
    return Promise.resolve({ ok: true, output: {} });
  });
  const layer = createDataLayer(fake.hub);
  const turn = { since: Date.parse("2026-12-25T22:00:00.000Z"), until: Date.parse("2026-12-25T22:02:00.000Z") };

  await root.render(
    <DataProvider layer={layer}>
      <TurnBody turn={turn} order="W2" project={project} onOpen={() => undefined} />
    </DataProvider>,
  );
  act(() => {
    fake.push(LIVE);
    fake.push(snapshot(1));
  });
  await flush();
  expect(root.host.textContent).toContain("Check signup flow");
  expect(root.host.textContent).not.toContain("Train review #12");
  expect(root.host.textContent).not.toContain("It started no agents");
});
