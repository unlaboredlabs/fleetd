// The caps on a team's previews: the usual ones where nobody answers `previewCaps`, another's own where it answers well.
import { afterEach, expect, spyOn, test } from "bun:test";
import type { Duplex } from "node:stream";
import type { Service } from "../../src/area.ts";
import { type PreviewCaps, previewCaps } from "../../src/plugs.ts";
import { caps, Previews } from "../../src/share_links/limits.ts";

const USUAL: PreviewCaps = { requestsPerMinute: 3000, connections: 64, bytesPerHour: 2_147_483_648, requestBytes: 52_428_800 };
const NONE: PreviewCaps = { requestsPerMinute: Infinity, connections: Infinity, bytesPerHour: Infinity, requestBytes: Infinity };
/** What a setup answers wrongly, whatever its type says. */
const answer = (given: unknown) => previewCaps.fill(() => given as PreviewCaps);

afterEach(() => previewCaps.fill((usual) => usual));

const START = Date.UTC(2026, 0, 1, 12);
const open = () => ({ once() {} }) as unknown as Duplex;
/** What a team gets through at once: requests in one minute, connections open together, and whether it may still ask after `bytes`. */
function taken(bytes: number) {
  const p = new Previews({ clock: { now: () => START } } as Service);
  let requests = 0;
  while (requests < 4000 && p.request("a") === undefined) requests++;
  let connections = 0;
  for (; connections < 100 && p.connects("a"); connections++) p.hold("a", open());
  p.counted("b", bytes);
  return { requests, connections, after: p.request("b")?.why };
}
const SPENT = "This workspace's previews used all the traffic they get this hour.";

test("where nobody answers, the usual four caps hold", async () => {
  // As another test may have filled the one of this process.
  const file = "../../src/plugs.ts?unfilled";
  const { previewCaps: unfilled } = (await import(file)) as { previewCaps: typeof previewCaps };
  expect(unfilled.filled()).toBe(false);
  expect(unfilled(USUAL)).toEqual(USUAL);
  expect(caps()).toEqual(USUAL);
  expect(taken(USUAL.bytesPerHour - 1)).toEqual({ requests: 3000, connections: 64, after: undefined });
  expect(taken(USUAL.bytesPerHour)).toEqual({ requests: 3000, connections: 64, after: SPENT });
});

test("a refused request says when to try again", () => {
  answer({ ...NONE, requestsPerMinute: 1, bytesPerHour: 10 });
  const p = new Previews({ clock: { now: () => START + 15_000 } } as Service);
  expect(p.request("a")).toBeUndefined();
  expect(p.request("a")).toEqual({ why: "This workspace's previews are getting too many requests.", retryAfter: 45 });
  p.counted("a", 10);
  expect(p.request("a")).toEqual({ why: SPENT, retryAfter: 3585 });
});

test("a setup's own caps hold instead, and Infinity is none", () => {
  answer(NONE);
  expect(caps()).toEqual(NONE);
  expect(taken(USUAL.bytesPerHour * 100)).toEqual({ requests: 4000, connections: 100, after: undefined });
  answer({ requestsPerMinute: 2, connections: 1, bytesPerHour: 5, requestBytes: 7 });
  expect(caps().requestBytes).toBe(7);
  expect(taken(5)).toEqual({ requests: 2, connections: 1, after: SPENT });
});

test("a missing or bad answer leaves the usual cap, never none", () => {
  for (const bad of [undefined, null, 7, "none", {}, [], Promise.resolve(NONE)]) {
    answer(bad);
    expect(caps()).toEqual(USUAL);
  }
  for (const bad of [undefined, null, Number.NaN, 0, -1, -Infinity, "Infinity", true, {}]) {
    answer({ requestsPerMinute: bad, connections: bad, bytesPerHour: bad, requestBytes: bad });
    expect(caps()).toEqual(USUAL);
    // One bad cap takes nothing from the others.
    answer({ ...NONE, connections: bad });
    expect(caps()).toEqual({ ...NONE, connections: 64 });
  }
  const said = spyOn(console, "error").mockImplementation(() => {});
  try {
    previewCaps.fill(() => {
      throw new Error("no answer");
    });
    expect(caps()).toEqual(USUAL);
    expect(said).toHaveBeenCalledTimes(1);
  } finally {
    said.mockRestore();
  }
  // An answer that writes over what it was given changes nothing for the next.
  previewCaps.fill((usual) => {
    Object.assign(usual, NONE);
    return undefined as unknown as PreviewCaps;
  });
  expect(caps()).toEqual(USUAL);
  expect(caps()).toEqual(USUAL);
});
