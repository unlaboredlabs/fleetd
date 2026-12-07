import { describe, expect, it } from "vitest";
import type { PairStart } from "../../../shared/pairing";
import { initialForm, reduce } from "./form";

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

  it("tries app-pair.json once, so refocusing the window never resends a used code", () => {
    const tried = reduce(reduce(initialForm(unpaired, {}), { type: "started", start: fresh }), { type: "submitting" });
    const failed = reduce(tried, { type: "failed", failure: { code: "pair_code_invalid", message: "That pairing code is unknown or was already used." } });
    expect(reduce(failed, { type: "started", start: fresh }).autoPending).toBe(false);
  });
});

describe("a link whose code failed", () => {
  const linked = initialForm(unpaired, { hub: "http://devbox:4790", code: "WXYZ-6789" });

  it("ignores a late answer while another attempt runs", () => {
    const busy = reduce(linked, { type: "submitting" });
    expect(reduce(busy, { type: "linkChecked", before: { packaged: false, handler: false }, after: { packaged: false, handler: false } })).toBe(busy);
  });
});
