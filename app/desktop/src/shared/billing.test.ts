import { describe, expect, it } from "vitest";
import { capFromInput, capToInput, freeLine, freeRunWord, freeSpent, readBilling, readCap, readPage, readLimit, readWarningsOn, type BillingState } from "./billing";
import { heldLine } from "./provided";
import { BILLING_SAMPLES, SAMPLE_NOW, type BillingSample } from "./billing.samples";

describe("the service's billing answer", () => {
  it("reads every state the page shows", () => {
    for (const name of Object.keys(BILLING_SAMPLES) as BillingSample[]) expect(readBilling(BILLING_SAMPLES[name]), name).not.toBeNull();
  });

  it("reads an answer from before the switch's fields as on, with nothing held, expiring or rated", () => {
    const { providedOn: _on, held: _held, rates: _rates, ...older } = BILLING_SAMPLES.plan;
    const read = readBilling({ ...older, credits: { leftCents: 500, capCents: null } });
    expect(read).toMatchObject({ providedOn: true, held: null, rates: [], credits: { leftCents: 500, capCents: null, capSpentCents: 0, expiring: null } });
  });

  it("reads a new workspace's free $1 and says quietly what is left of it, or that it is spent or ended", () => {
    const read = (s: unknown): BillingState => {
      const b = readBilling(s);
      if (b === null) throw new Error("sample doesn't read");
      return b;
    };
    const free = read(BILLING_SAMPLES.free);
    const given = { grantCents: 100, leftCents: 62, expires: "2026-11-18T10:30:00.000Z" };
    expect(free.free).toEqual(given);
    expect(freeLine(free, SAMPLE_NOW)).toBe("$0.62 of your free $1 left · ends Nov 18");
    expect(freeSpent(free)).toBe(false);
    expect(freeLine({ ...free, free: { ...given, leftCents: 100 } }, SAMPLE_NOW)).toBe("Free $1 of computer time · ends Nov 18");
    // Get started's run step: untouched, then what is left.
    expect(freeRunWord({ ...given, leftCents: 100 })).toBe("free $1 to start");
    expect(freeRunWord(given)).toBe("$0.62 of your free $1 left");
    const spent = { ...free, free: { ...given, leftCents: 0 } };
    expect(freeLine(spent, SAMPLE_NOW)).toBe("Your free $1 is used up");
    expect(freeSpent(spent)).toBe(true);
    expect(freeLine(spent, Date.parse("2026-11-19T00:00:00.000Z"))).toBe("Your free $1 has ended");
    // A cloud before it, a workspace that paid, or a malformed one: none, and credits read as ever.
    for (const v of [undefined, null, { grantCents: 100, leftCents: 120, expires: null }, { grantCents: "100", leftCents: 0, expires: null }]) {
      const other = read({ ...BILLING_SAMPLES.plan, free: v });
      expect(other.free).toBeNull();
      expect(freeLine(other, SAMPLE_NOW)).toBeNull();
      expect(freeSpent(other)).toBe(false);
    }
  });

  it("refuses what isn't an answer", () => {
    expect(readBilling(null)).toBeNull();
    expect(readBilling({ ...BILLING_SAMPLES.plan, credits: { leftCents: "4210", capCents: null } })).toBeNull();
    expect(readBilling({ ...BILLING_SAMPLES.plan, plan: { key: "team" } })).toBeNull();
    expect(readBilling({ ...BILLING_SAMPLES.plan, plans: [{ key: "solo", name: "Solo", priceCents: -1, creditsCents: 0 }] })).toBeNull();
    expect(readBilling({ ...BILLING_SAMPLES.plan, providedOn: "yes" })).toBeNull();
  });

  it("opens only an https page, and reads the cap back", () => {
    expect(readPage({ url: "https://checkout.stripe.com/c/pay/cs_test_a1" })).toBe("https://checkout.stripe.com/c/pay/cs_test_a1");
    expect(readPage({ url: "http://checkout.stripe.com/x" })).toBeNull();
    expect(readPage({ url: "javascript:alert(1)" })).toBeNull();
    expect([readCap({ capCents: 5000 }), readCap({ capCents: null }), readCap({ capCents: -1 })]).toEqual([5000, null, undefined]);
  });
});

describe("the page's figures", () => {

  it("says why fleetd's computers are held in the reason's own words: the cap reached is not a lack of credits", () => {
    const read = (s: unknown): BillingState => {
      const b = readBilling(s);
      if (b === null) throw new Error("sample doesn't read");
      return b;
    };
    expect(heldLine(read(BILLING_SAMPLES.cap))).toContain("spend cap");
    expect(heldLine(read(BILLING_SAMPLES.cap))).not.toContain("credits");
    expect(heldLine(read(BILLING_SAMPLES.none))).toBe("Bots on your own machines are free: this workspace has no plan and no credits for fleetd's computers. To run bots on fleetd's computers, pick a plan or buy credits.");
    expect(heldLine({ ...read(BILLING_SAMPLES.plan), notice: null, held: "empty", credits: { ...read(BILLING_SAMPLES.plan).credits, leftCents: 0 } })).toBe(
      "No credits left, so bots on fleetd's computers are stopped. Add credits or pick a plan.",
    );
  });

  it("reads the cap as typed", () => {
    expect([capFromInput(""), capFromInput(" 50 "), capFromInput("$12.5"), capFromInput("1,000"), capFromInput("12.345"), capFromInput("ten")]).toEqual([null, 5000, 1250, 100_000, undefined, undefined]);
    expect([capToInput(null), capToInput(5000), capToInput(1250)]).toEqual(["", "50", "12.50"]);
  });
});

describe("spend warnings and limits", () => {

  it("refuses an answer whose limits or warnings aren't theirs", () => {
    const bad = (more: Record<string, unknown>) => readBilling({ ...BILLING_SAMPLES.plan, ...more });
    expect(bad({ limits: { members: [{ personId: "p1", name: "A", limitCents: -1, spentCents: 0, stopped: false }], bots: [] } })).toBeNull();
    expect(bad({ limits: { members: [] } })).toBeNull();
    expect(bad({ warnings: { on: "yes", percents: [50], lowCredits: true } })).toBeNull();
    expect(bad({ warnings: { on: true, percents: [150], lowCredits: true } })).toBeNull();
    // A warning this app doesn't know is no warning.
    expect(bad({ warned: { kind: "other" } })?.warned).toBeNull();
  });

  it("reads a limit set for the one asked about, and the warnings' switch", () => {
    const row = { personId: "p1", limitCents: 500, spentCents: 120, stopped: false };
    expect(readLimit(row, { personId: "p1" })).toEqual({ limitCents: 500, spentCents: 120, stopped: false });
    expect(readLimit(row, { personId: "p2" })).toBeNull();
    expect(readLimit({ projectId: "b1", limitCents: null, spentCents: 0, stopped: false }, { projectId: "b1" })).toEqual({ limitCents: null, spentCents: 0, stopped: false });
    expect([readWarningsOn({ on: false }), readWarningsOn({ on: "no" })]).toEqual([false, undefined]);
  });
});
