// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import { AT, project } from "../../src/data/fixtures.test-util";
import { domRoot } from "../dom.test-util";
import { BotRelay } from "./BotRelay";
import { fromOf } from "./FromLabel";
import type { Row } from "./model";
import { BotRelayWaiting } from "./RelayLabel";

vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "darwin", fixture: null }));

const dom = domRoot();

it.each([{ to: "Shop" }, { from: "Shop" }])("a text between bots draws the same line while its chunk loads as after (%o)", (way) => {
  const message = { messageId: "m1", projectRef: project, seq: 1, author: "lead", state: "final", text: "Hi", createdAt: AT, ...("to" in way ? { lead: way } : { by: way.from, lead: {} }) };
  const row = { kind: "message", item: { id: "m1", author: "lead", state: "sent", message } } as unknown as Extract<Row, { kind: "message" }>;
  const line = () => {
    const toggle = dom.host.querySelector("[data-line] > div > *");
    return { words: dom.host.textContent, classes: [toggle?.parentElement?.parentElement, toggle?.parentElement, toggle].map((el) => el?.className.trim()) };
  };
  act(() => dom.root.render(<BotRelayWaiting {...fromOf(row.item.message)} />));
  const waiting = line();
  act(() => dom.root.render(<BotRelay row={row} project={project} enter={{}} copyText="Hi">Hi</BotRelay>));
  expect(dom.host.querySelector("button")).not.toBeNull();
  expect(waiting.words).toContain("to" in way ? "Message to" : "Message from");
  expect(line()).toEqual(waiting);
});
