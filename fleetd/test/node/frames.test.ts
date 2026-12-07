// One hub frame the node can't read is refused alone on a live link (Rust's link_frames): the frames around it still
// reach their handlers, a request among them is answered with an error in its own reply kind so the hub's wait ends,
// and only a flood of them within a minute drops the link.
import { expect, test } from "bun:test";
import { readHubFrame } from "../../src/node/link/frames.ts";
import { HUB_TO_NODE } from "../../src/shared/wire_tags.ts";

test("a frame that doesn't decode is known by its tag, its id and why, never its payload", () => {
  const bad = readHubFrame(JSON.stringify({ t: "cmd_check_v9", id: "r1", secret: "s3cret" }), HUB_TO_NODE);
  expect(bad).toEqual({ bad: { tag: "cmd_check_v9", id: "r1", error: "unknown variant `cmd_check_v9`" } });
  expect(readHubFrame("not json", HUB_TO_NODE)).toMatchObject({ bad: { tag: "(none)" } });
  expect(readHubFrame("[1]", HUB_TO_NODE)).toEqual({ bad: { tag: "(none)", error: "not a JSON object" } });
  const long = readHubFrame(JSON.stringify({ t: "x".repeat(500), id: "i".repeat(500) }), HUB_TO_NODE);
  expect("bad" in long && [long.bad.tag.length, long.bad.id]).toEqual([64, undefined]);
  expect(readHubFrame(JSON.stringify({ t: "spans_ack", upto: 1 }), HUB_TO_NODE)).toEqual({ frame: { t: "spans_ack", upto: 1 } });
});
