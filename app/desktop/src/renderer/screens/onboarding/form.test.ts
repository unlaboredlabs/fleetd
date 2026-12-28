import { describe, expect, it } from "vitest";
import type { PairStart } from "../../../shared/pairing";
import { initialForm, misplaced, reduce } from "./form";

const unpaired = { phase: "unpaired" } as const;
const answering = { answers: true, hub: "http://100.64.0.1:4790", version: "0.5.0", protocol: 1 } as const;
const fresh: PairStart = { appPair: { hub: "http://100.64.0.1:4790", expired: false }, problem: null, probe: answering };

describe("the connect form", () => {
  it("asks main to pair from a fresh app-pair.json on first run, and never holds its code", () => {
    const form = initialForm(unpaired, {});
    const started = reduce(form, { type: "started", start: fresh });
    expect(started).toMatchObject({ hub: "http://100.64.0.1:4790", code: "", autoPending: true });
    expect(reduce(started, { type: "submitting" }).autoPending).toBe(false);
    const refused = initialForm({ phase: "refused", hub: "http://127.0.0.1:4790", message: "Unknown agent key." }, {});
    expect(reduce(refused, { type: "started", start: fresh }).autoPending).toBe(false);
    expect(refused.error?.message).toBe("Unknown agent key.");
    expect(initialForm({ phase: "refused", hub: "http://127.0.0.1:4790", message: "Unknown agent key." }, { add: true, another: true }).error).toBeNull();
    const expired = { ...fresh, appPair: { hub: "http://100.64.0.1:4790", expired: true } };
    expect(reduce(form, { type: "started", start: expired })).toMatchObject({ hub: "http://100.64.0.1:4790", autoPending: false });
    const typing = reduce(form, { type: "edit", field: "code", value: "WX" });
    expect(reduce(typing, { type: "started", start: fresh }).autoPending).toBe(false);
  });

  it("never pairs from a link by itself, and a link beats app-pair.json", () => {
    const linked = initialForm(unpaired, { hub: "http://hub.example.ts.net:4790", code: "WXYZ-6789" });
    expect(linked.status).toContain("Check this is your workspace");
    expect(reduce(linked, { type: "started", start: fresh })).toBe(linked);
  });

  it("won't send a key to an address a link chose", () => {
    const linked = initialForm(unpaired, { hub: "http://elsewhere.example.com", code: "WXYZ-6789" });
    expect(reduce(linked, { type: "toggleKey" })).toMatchObject({ useKey: true, hub: "" });
    const typed = reduce(initialForm(unpaired, {}), { type: "edit", field: "hub", value: "http://devbox:4790" });
    expect(reduce(typed, { type: "toggleKey" }).hub).toBe("http://devbox:4790");
  });

  it("understands an address, a code or a whole link in either field", () => {
    const link = "fleetd://pair?hub=http%3A%2F%2F100.64.0.1%3A4790&code=ABCD-2345";
    const read = { link: { hub: "http://100.64.0.1:4790", code: "ABCD-2345" } };
    expect([misplaced("hub", link), misplaced("code", link)]).toEqual([read, read]);
    expect(misplaced("code", "http://devbox:4790")).toEqual({ to: "hub", value: "http://devbox:4790" });
    expect(misplaced("code", "lantern.fleetd.dev")).toEqual({ to: "hub", value: "lantern.fleetd.dev" });
    expect(misplaced("hub", "ABCD-2345")).toEqual({ to: "code", value: "ABCD-2345" });
    expect([misplaced("hub", "http://devbox:4790"), misplaced("code", "ABCD-2345")]).toEqual([null, null]);
    const typed = reduce(initialForm(unpaired, {}), { type: "edit", field: "code", value: "100.64.0.1" });
    expect(reduce(typed, { type: "moved", to: "hub", value: "100.64.0.1" })).toMatchObject({ hub: "100.64.0.1", code: "" });
  });
});
