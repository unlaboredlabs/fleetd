import { describe, expect, it } from "vitest";
import { cachedOf, parseCached } from "./cache";
import { UPLOAD_CUT, type ChatSend } from "./desktop";
import { initial } from "./store";

const HUB = "http://devbox:4790";
const hub = { phase: "connecting", hub: HUB, attempt: 0 } as const;
const row = (clientRequestId: string, state: ChatSend["state"]): ChatSend => ({ clientRequestId, text: "hi", attachments: [], at: "2026-10-28T10:00:00Z", state });

describe("the cache", () => {
  it("keeps a send that was on its way as one that may have reached the hub, and a failed one to try again", () => {
    const s = { ...initial(hub), sends: { "m1/inbox": [row("a", { t: "sending" }), row("b", { t: "failed", error: { code: "x", message: "No." } }), row("c", { t: "queued" })] } };
    expect(cachedOf(HUB, s).sends["m1/inbox"]?.map((r) => [r.clientRequestId, r.state.t, r.reached === true])).toEqual([
      ["a", "reconnecting", true],
      ["b", "failed", false],
      ["c", "queued", false],
    ]);
  });

  it("keeps a message still waiting for its files as not sent, with its words: the upload is gone with the app", () => {
    const s = { ...initial(hub), sends: { "m1/inbox": [{ ...row("a", { t: "sending" }), uploading: true as const }, row("b", { t: "queued" })], "m1/other": [{ ...row("c", { t: "sending" }), uploading: true as const }] } };
    const kept = cachedOf(HUB, s).sends;
    expect(kept["m1/inbox"]?.map((r) => [r.clientRequestId, r.text, r.state.t, r.uploading])).toEqual([
      ["a", "hi", "failed", undefined],
      ["b", "hi", "queued", undefined],
    ]);
    const cut = kept["m1/other"]?.[0]?.state;
    expect(cut?.t === "failed" ? [cut.error.code, cut.error.message] : cut).toEqual([UPLOAD_CUT, expect.stringMatching(/^the app closed before its files finished uploading\. Try again sends it with those that were up\.$/)]);
    // Read back as the app starts again, it is still there, not sent, never sent by itself.
    const back = parseCached(JSON.parse(JSON.stringify(cachedOf(HUB, s))), HUB);
    expect(back?.sends["m1/other"]?.map((r) => r.state.t)).toEqual(["failed"]);
  });

  it("reads back only this hub's, of the right shape", () => {
    const kept = JSON.parse(JSON.stringify(cachedOf(HUB, { ...initial(hub), projects: {} }))) as unknown;
    expect(parseCached(kept, HUB)).toMatchObject({ hub: HUB, projects: {} });
    expect(parseCached(kept, "http://lab:4790")).toBeNull();
    expect(parseCached("nonsense", HUB)).toBeNull();
    expect(parseCached({ hub: HUB, chatStates: {}, latest: { k: "x" }, sends: {} }, HUB)?.latest).toEqual({});
  });
});
