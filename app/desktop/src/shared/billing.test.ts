import { describe, expect, it } from "vitest";
import { capFromInput, capToInput, readBilling, readCap, readPage } from "./billing";
import { BILLING_SAMPLES } from "./billing.samples";
import { hoursWord, rateWord } from "./billingWords";

describe("the service's billing answer", () => {
  it("reads an answer from before the switch's fields as on, with nothing held, expiring or rated", () => {
    const { providedOn: _on, held: _held, rates: _rates, ...older } = BILLING_SAMPLES.plan;
    const read = readBilling({ ...older, credits: { leftCents: 500, capCents: null } });
    expect(read).toMatchObject({ providedOn: true, held: null, rates: [], credits: { leftCents: 500, capCents: null, capSpentCents: 0, expiring: null } });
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
  it("shows each hourly rate and the hours each plan buys on the smallest computer", () => {
    const { plans, rates, currency } = BILLING_SAMPLES.plan;
    expect(rates.map((r) => rateWord(r.centsPerHour, currency))).toEqual(["$0.03 an hour", "$0.06 an hour", "$0.12 an hour", "$0.30 an hour"]);
    expect(plans.map((p) => hoursWord(p.creditsCents, rates))).toEqual(["666 hours", "1,666 hours", "6,666 hours"]);
    expect(hoursWord(260_00, rates)).toBe("8,666 hours");
  });

  it("prices each sample's computer time at its size's rate", () => {
    for (const { usage, rates } of Object.values(BILLING_SAMPLES)) {
      let total = 0;
      for (const row of usage.bySize) {
        const rate = rates.find((r) => r.cpu === row.cpu && r.memGb === row.memGb);
        expect(rate?.centsPerHour).toBe(row.cents / (row.seconds / 3600));
        total += row.cents;
      }
      expect(usage.cents).toBe(total);
    }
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
});
