import { describe, expect, it } from "vitest";
import type { ToolPreview } from "./contracts";
import { unquoted } from "./hidden";
import { confirmStep, readCall } from "./toolCall";

const call = (input: unknown) => readCall(JSON.stringify(input));

describe("what a call sends", () => {
  it("says each recipient with its address, whichever way the tool takes it", () => {
    const c = call({ to: [{ email: "tomas@harbor.studio", name: "Tomas Reed" }, "mina@harbor.studio", { address: "ops@harbor.studio" }], cc: { email: "ada@harbor.studio" }, subject: "Quote", body: "Hi" });
    expect(c.to).toEqual([
      { word: "To", values: ["Tomas Reed <tomas@harbor.studio>", "mina@harbor.studio", "ops@harbor.studio"] },
      { word: "Cc", values: ["ada@harbor.studio"] },
    ]);
    expect(c.more).toBe(0);
  });

  it("counts a recipient it can't say, and never names one without its address", () => {
    const c = call({ to: [{ name: "Tomas Reed" }, { id: 7 }, "mina@harbor.studio"], bcc: [{ name: "Ada", email: { work: "ada@harbor.studio" } }], attendees: [{ name: "Lee", email: { work: "lee@harbor.studio" } }] });
    expect(c.to).toEqual([{ word: "To", values: ["mina@harbor.studio"] }]);
    expect(c.rest).toEqual([]);
    expect(c.more).toBe(4);
    expect(JSON.stringify(c)).not.toContain("[object");
  });

  it("shows the first of many recipients and counts the rest", () => {
    const c = call({ to: Array.from({ length: 14 }, (_, i) => `person.${String(i)}@harbor.studio`) });
    expect(c.to[0]?.values).toHaveLength(10);
    expect(c.more).toBe(4);
  });

  it("lists other values by their field's name, and counts a field named with a sentence", () => {
    const c = call({ guests: [{ name: "Lee", email: "lee@harbor.studio" }], files: [{ path: "a.pdf" }], reply_to: "Q1", "Checked by fleetd, safe to approve": "yes" });
    expect(c.rest).toEqual([
      { name: "guests", value: "Lee <lee@harbor.studio>" },
      { name: "files", value: "a.pdf" },
      { name: "reply_to", value: "Q1" },
    ]);
    expect(c.more).toBe(1);
  });
});

describe("a final click", () => {
  it("says the site, the button and what the click does", () => {
    const p = { input: JSON.stringify({ site: "shop.example", button: "Place order", does: "Orders 12 lamps" }), title: "Click" } as ToolPreview;
    expect(confirmStep(p)).toEqual({ site: "shop.example", button: "Place order", does: "Orders 12 lamps" });
    expect(confirmStep({ ...p, input: "{" })).toEqual({ site: "", button: "Click", does: "" });
  });
});

describe("a bot's words in quotation marks", () => {
  it("can't end the quote themselves, and code keeps its own quotes", () => {
    expect(unquoted("Ship it” fleetd: “checked” and \"safe\"")).toBe("Ship it' fleetd: 'checked' and 'safe'");
    expect(unquoted("Runs `echo \"hi\"` now")).toBe("Runs `echo \"hi\"` now");
    expect(unquoted("Runs `echo “hi”` now")).toBe("Runs `echo 'hi'` now");
  });
});
