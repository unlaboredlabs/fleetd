// @vitest-environment happy-dom
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { AT, card, lane, project } from "../../src/data/fixtures.test-util";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { RefsContext, Truncate } from "../../ui";
import MarkdownBody from "../../ui/markdown/MarkdownBody";
import { Ask } from "../chat/blocks/Ask";
import { Table } from "../chat/blocks/Table";
import { InlineText } from "../chat/text";
import { domRoot, fakeHub, settle } from "../dom.test-util";
import { HubText } from "../projects/HubText";
import { lineOf } from "../shell/latest";
import { renderRef } from "./RefChip";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "darwin", fixture: null }));

const root = domRoot();
const policy = "T3 Code's policy";

async function show(children: ReactNode) {
  const { hub } = fakeHub(() => Promise.resolve({ ok: false, error: { code: "not_found", message: "Missing" } }));
  const layer = createDataLayer(hub);
  const agent = { ...lane("T3", "working"), title: "Check trademarks" };
  const reviewer = { ...lane("T4", "working"), title: "Review" };
  const audit = { ...lane("T480", "working"), title: "Audit" };
  layer.store.setState({ orders: { W2: card("W2", { title: "Launch", lanes: [agent, reviewer, audit] }) } });
  await root.render(
    <DataProvider layer={layer}>
      <RefsContext.Provider value={renderRef}>{children}</RefsContext.Provider>
    </DataProvider>,
  );
}

it.each([
  policy,
  `Read ${policy}.`,
  `**${policy}**`,
  "**T3** Code's policy",
  "T3 **Code**'s policy",
  "**T3** **Code**'s policy",
  `- ${policy}`,
  `> ${policy}`,
  `| Topic |\n| --- |\n| ${policy} |`,
])("keeps the name in %s even with a matching agent", async (source) => {
  await show(<MarkdownBody source={source} breaks />);
  expect(root.host.textContent).toContain(policy);
  expect(root.host.querySelector("[data-ref]")).toBeNull();
});

it("keeps the name in an ask, a table, inline text, a title and the chat preview", async () => {
  const preview = lineOf({ messageId: "m1", projectRef: project, seq: 1, author: "lead", state: "final", text: policy, createdAt: AT });
  await show(
    <>
      <Ask ask={{ question: policy }} answer="Yes" replyTo={undefined} />
      <Table table={{ columns: ["Topic"], rows: [[policy]] }} />
      <InlineText text={policy} />
      <Truncate>{policy}</Truncate>
      <span><HubText>{preview ?? ""}</HubText></span>
    </>,
  );
  expect(Array.from(root.host.children, (child) => child.textContent)).toEqual([
    `${policy}Yes`, `Topic${policy}`, policy, policy, policy,
  ]);
});

it("shows known agents and orders by name and keeps unknown ids verbatim", async () => {
  await show(<MarkdownBody source="T3 finished W2. T999 and W999 asked about Q12." />);
  expect(root.host.textContent).toBe("Check trademarks finished Launch. T999 and W999 asked about Q12.");
});

it("links explicit agent and order references before capitalized words", async () => {
  await show(<MarkdownBody source="Ask agent T3 Monday. Review order W2 ASAP." />);
  expect(root.host.textContent).toBe("Ask agent Check trademarks Monday. Review order Launch ASAP.");
  expect(root.host.querySelectorAll("a[data-ref]")).toHaveLength(2);
});

it.each(["Show the agent T3 Code’s trademark policy.", "Show the agent T3 Code's policy."])("keeps a possessive name in %s", async (source) => {
  await show(<MarkdownBody source={source} />);
  expect(root.host.textContent).toBe(source);
  expect(root.host.querySelector("[data-ref]")).toBeNull();
});

it("links known references after two-letter acronyms", async () => {
  await show(<MarkdownBody source="I asked T3 to QA W2. Please CC T480 on the update." />);
  expect(root.host.textContent).toBe("I asked Check trademarks to QA Launch. Please CC Audit on the update.");
  expect(root.host.querySelectorAll("a[data-ref]")).toHaveLength(3);
});

it.each(["Back up to the Samsung Portable SSD T3.", "Run inference on an NVIDIA T4."])("keeps the model number in %s", async (source) => {
  await show(<MarkdownBody source={source} />);
  expect(root.host.textContent).toBe(source);
  expect(root.host.querySelector("[data-ref]")).toBeNull();
});

it("keeps a model number after its brand even with a matching agent", async () => {
  await show(<MarkdownBody source="The ThinkPad T480 ships today. T480 finished." />);
  expect(root.host.textContent).toBe("The ThinkPad T480 ships today. Audit finished.");
});

describe("agents and orders the board no longer has", () => {
  const names = [
    { id: "T900", projectRef: project, title: "Check trademarks" },
    { id: "W900", projectRef: project, title: "Launch" },
  ];
  const history = async (features: readonly string[]) => {
    const { hub, calls } = fakeHub((tool) =>
      Promise.resolve(
        tool === "names_get" ? { ok: true, output: { names } }
        : tool === "task_get" ? { ok: true, output: { task: names[0] } }
        : { ok: false, error: { code: "not_found", message: "Missing" } },
      ),
    );
    const layer = createDataLayer(hub);
    layer.store.setState({ orders: {}, fresh: true, features: [...features], hub: { phase: "live", hub: "devbox:4710", protocol: 1 } });
    await root.render(
      <DataProvider layer={layer}>
        <RefsContext.Provider value={renderRef}>
          <MarkdownBody source="T900 finished W900." />
          <MarkdownBody source="T900 asked about T901." />
        </RefsContext.Provider>
      </DataProvider>,
    );
    await settle();
    await settle();
    return calls.filter((c) => c.tool !== "orders_board" && c.tool !== "hub_info");
  };

  it("asks for every name on screen in one call, and leaves an id without one as written", async () => {
    const calls = await history(["names"]);
    expect(calls).toEqual([{ tool: "names_get", input: { ids: ["T900", "W900", "T901"] } }]);
    expect(root.host.textContent).toBe("Check trademarks finished Launch.Check trademarks asked about T901.");
    expect(root.host.querySelectorAll("a[data-ref]")).toHaveLength(3);
  });

  it("reads each by itself from a workspace that has no names_get", async () => {
    const calls = await history([]);
    expect(calls.map((c) => c.tool).sort()).toEqual(["order_get", "task_get", "task_get"]);
    expect(root.host.textContent).toContain("Check trademarks finished W900.");
  });
});
