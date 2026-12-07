import { describe, expect, it } from "vitest";
import type { HubError } from "./desktop";
import { memoryPins, Pins, type PinCall } from "./pins";
import { hubPinStore, parsePrefs, pinsOf, reducePrefs, type PrefsAction } from "./prefs";

const ref = (key: string) => ({ machineId: "m1", projectId: key.slice(3) });

/** A hub that holds each call until the test answers it. */
const fakeCalls = () => {
  const calls: Array<{ tool: string; input: unknown; answer: (r: unknown) => void }> = [];
  const call = ((tool: string, input: unknown) => new Promise<unknown>((answer) => calls.push({ tool, input, answer }))) as PinCall;
  const settle = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  /** Answers the oldest call still waiting. */
  const next = async (tool: string, r: { output: unknown } | { error: Partial<HubError> }) => {
    const c = calls.shift();
    expect(c?.tool).toBe(tool);
    c?.answer("output" in r ? { ok: true, output: r.output } : { ok: false, error: { message: "", fix: "", ...r.error } });
    await settle();
    return c?.input;
  };
  return { calls, call, next, settle };
};

/** Pins the hub has said its list for: `onHub`, which this phone's copy then is. */
const readPins = async (hub: ReturnType<typeof fakeCalls>, store = memoryPins(), onHub: string[] = []) => {
  const pins = new Pins(hub.call, store);
  void pins.read();
  await hub.next("chat_pins_get", { output: { pins: onHub.map(ref), set: true } });
  return pins;
};

describe("Pins", () => {

  it("keeps a pin made offline and sends it, over the hub's, when the link is back", async () => {
    const hub = fakeCalls();
    const store = memoryPins();
    const pins = await readPins(hub, store);
    void pins.change(() => ["m1/a"]);
    await hub.next("chat_pins_set", { error: { code: "offline" } });
    expect(store.saved()).toEqual(["m1/a"]);
    // The next live link sends it instead of reading.
    void pins.read();
    expect(await hub.next("chat_pins_set", { output: { pins: [ref("m1/a")] } })).toEqual({ pins: [ref("m1/a")] });
    expect(hub.calls).toHaveLength(0);
  });

  it("keeps each hub's pins and pending change apart, and never sends one hub's chats to another", async () => {
    // One phone's prefs, as an older build left them: pinned on hub A, before the hubs kept pins.
    let prefs = parsePrefs({ pinned: ["a/one", "a/two"] });
    const get = () => prefs;
    const dispatch = (action: PrefsAction) => {
      prefs = reducePrefs(prefs, action);
    };
    const A = "http://a:4790";
    const B = "http://b:4790";
    const isA = (key: string) => key.startsWith("a/");
    const isB = (key: string) => key.startsWith("b/");

    // Hub B never had pins: none of A's chats go to it, and it has nothing to claim.
    const b = fakeCalls();
    void new Pins(b.call, hubPinStore(get, dispatch, B), isB).read();
    await b.next("chat_pins_get", { output: { pins: [], set: false } });
    expect(b.calls).toHaveLength(0);
    // Pinned on B: B's own.
    void new Pins(b.call, hubPinStore(get, dispatch, B), isB).change(() => ["b/x"]);
    await b.next("chat_pins_get", { error: { code: "offline" } });
    expect(pinsOf(prefs, B)).toEqual(["b/x"]);
    expect(prefs.pinsPending).toEqual([B]);

    // Hub A claims its own from the older build's, and its pins stay apart from B's.
    const a = fakeCalls();
    void new Pins(a.call, hubPinStore(get, dispatch, A), isA).read();
    await a.next("chat_pins_get", { output: { pins: [], set: false } });
    expect(await a.next("chat_pins_set", { output: { pins: [] } })).toEqual({ pins: [{ machineId: "a", projectId: "one" }, { machineId: "a", projectId: "two" }] });
    expect(pinsOf(prefs, A)).toEqual(["a/one", "a/two"]);
    expect(prefs.pinsPending).toEqual([B]);

    // Back on B (a new session, as after switching or a restart): its pending pin goes, not A's.
    const back = fakeCalls();
    void new Pins(back.call, hubPinStore(get, dispatch, B), isB).read();
    expect(await back.next("chat_pins_set", { output: { pins: [] } })).toEqual({ pins: [{ machineId: "b", projectId: "x" }] });
    expect(prefs.pinsPending).toEqual([]);
  });
});

describe("A pin made before the hub has said what the pins are", () => {
  const pin = (key: string) => (keys: readonly string[]) => [...keys, key];

  it("is made only to the pins of this hub's chats, as the list shows them", async () => {
    const hub = fakeCalls();
    // An older build's pins, another hub's chat among them.
    const store = memoryPins(["m1/a", "m2/x"]);
    const pins = new Pins(hub.call, store, (key) => key.startsWith("m1/"));
    void pins.read();
    await hub.next("chat_pins_get", { error: { code: "not_found" } });
    void pins.change(pin("m1/c"));
    expect(store.saved()).toEqual(["m1/a", "m1/c"]);
  });
});
