// A desktop's screen peers end with the node's link: the picture is the box's own `box-frames` (served here against
// the stand-in X server), and the app's end a real WebRTC connection.
import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { RTCPeerConnection } from "werift";
import type { Recording } from "../../src/node/browser/recording.ts";
import { serve } from "../../src/node/desktop/box_frames.ts";
import { Desktops, start } from "../../src/node/desktop/index.ts";
import { openPicture } from "../../src/node/desktop/picture_link.ts";
import type { Lent } from "../../src/node/desktop/screen.ts";
import { X } from "../../src/node/desktop/x11.ts";
import type { BoxDisplay } from "../../src/node/place/box_screens.ts";
import { FakeX } from "../fake_x.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { testNode } from "../node_helpers.ts";

const until = (what: () => boolean) => waitFor(what, 8_000);

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

/** A node with one desktop open in a box, watched by the hub, and its link to let go of and take up again. */
async function watchedDesktop() {
  const dir = tempHome();
  cleanups.push(dir.done);
  const cookie = new Uint8Array(randomBytes(16));
  const socket = join(dir.dir, "X1");
  const x = new FakeX(cookie);
  await x.listen(socket);
  cleanups.push(() => x.close());
  const tn = testNode();
  cleanups.push(tn.done);
  const d = new Desktops(tn.node, { enabled: false });
  let pictures = 0;
  const display: Lent & { backend: string; connect(): Promise<X> } = {
    backend: "box",
    inBox: true,
    connect: () => X.connect(socket, cookie),
    launch: () => Promise.reject(new Error("nothing is launched here")),
    drop: async () => {},
    // As BoxDisplay's, with the box's side run here instead of in a box.
    picture: async ({ video, session }, on) => {
      const at = join(dir.dir, `frames-${++pictures}`);
      void serve({ socket, cookie, listen: at, video, peer: () => new RTCPeerConnection({}) });
      await until(() => existsSync(at));
      return openPicture(connect(at), cookie, session, on);
    },
  };
  d.inBox = () => ({}) as never;
  d.boxDisplay = async () => display as unknown as BoxDisplay;
  const recording: Recording = { append: () => {}, filled: () => {}, end: async () => ({ files: [] }) } as never;
  (d as unknown as { record: () => Promise<Recording> }).record = async () => recording;
  start(tn.node, d);
  cleanups.push(() => d.shutdown());
  const { sessionId } = (await d.sessionStart("t1", "/", "look")) as { sessionId: string };
  const sent = (t: string) => tn.link.sent.filter((f) => f.t === t) as Record<string, unknown>[];
  const watch = (relay: boolean) => tn.link.deliver({ t: "browser_watch", sessionId, on: true, ...(relay ? {} : { relay: false }) });
  watch(true);
  // The picture is the box's once it says so: before, the desktop takes no peer.
  await until(() => {
    x.paint(1, 2, 3);
    return pictures === 1 && sent("browser_frame").length > 0;
  });

  /** An app's screen peer, as the app makes one: offered, answered, its channels open unless `half`. */
  const app = async (peer: string, half = false) => {
    const pc = new RTCPeerConnection({});
    cleanups.push(() => pc.close().catch(() => {}));
    const frames = pc.createDataChannel("frames", { ordered: true });
    const input = pc.createDataChannel("input", { ordered: true });
    let got = 0;
    let closed = false;
    frames.onmessage = () => got++;
    frames.onclose = () => (closed = true);
    await pc.setLocalDescription(await pc.createOffer());
    tn.link.deliver({ t: "browser_rtc", sessionId, peer, offer: pc.localDescription!.sdp, input: true });
    if (!half) {
      const answer = () => sent("browser_rtc").find((f) => f.peer === peer && f.answer !== undefined)?.answer;
      await until(() => answer() !== undefined);
      await pc.setRemoteDescription({ type: "answer", sdp: String(answer()) });
      await until(() => frames.readyState === "open" && input.readyState === "open" && got > 0);
    }
    return { got: () => got, closed: () => closed };
  };
  return { node: tn.node, x, app, watch, sent, link: tn.link };
}

test("the link ends: every screen peer of a desktop ends with it, and a new one opens on the next link", async () => {
  const { node, x, app, watch, sent, link } = await watchedDesktop();
  const area = node.area("link");
  const first = await app("p1");
  const second = await app("p2");
  watch(false);
  // Still being answered as the link goes: it ends too.
  await app("p3", true);
  const up = { send: (f: Record<string, unknown>) => link.sent.push(f), hubCaps: [] } as never;
  area.linked(undefined);
  await until(() => first.closed() && second.closed());
  const seen = first.got() + second.got();
  link.sent.length = 0;

  // The next link: the peers from before get nothing more, the hub's watcher gets the screen again although it asked
  // for none while a peer served it, and a peer offered anew opens.
  area.linked(up);
  await until(() => {
    x.paint(4, 5, 6);
    return sent("browser_frame").length > 0;
  });
  expect(first.got() + second.got()).toBe(seen);
  const again = await app("p4");
  const had = again.got();
  await until(() => {
    x.paint(7, 8, 9);
    return again.got() > had;
  });
  expect(sent("browser_rtc").map((f) => f.peer)).not.toContain("p3");
  area.linked(undefined);
  await until(() => again.closed());
}, 30_000);
