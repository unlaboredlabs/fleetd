// @vitest-environment happy-dom
// A fleetd cloud workspace's Sign-in page and its spend warnings and limits, as an owner sees them and as a member
// does. Sign-in: the method members must use, the domains with their state, joining by domain only once one is
// verified, and the page that adds a domain asked for on each press; none of it on a self-hosted workspace. Billing:
// a spend warning is a warning line with Raise cap, the warnings switch, and the limits set listed; a cloud from before
// them shows neither. People: each person's spend this month, and Spend limit… sets theirs. A bot's settings: its
// limit for an admin, nothing for a member. Account: a member's own limit, and no line without one.
import { act, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { BILLING_SAMPLES } from "../../../shared/billing.samples";
import { readBilling, type BillingState, type LimitOf } from "../../../shared/billing";
import type { SigninChange, SigninCompany, SigninState } from "../../../shared/signin";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider, HubScope, useDataLayer } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { click, domRoot, settle } from "../dom.test-util";
import { chooseFromRow } from "../settings/rowMenu.testing";
import { BotLimitSetting } from "./Limits";
import { People } from "./People";
import { Signin } from "./Signin";

vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-09-01T08:00:00.000Z";
const sam = { personId: "p_aaaaaaaa", name: "Sam Rivera", role: "owner" as const, createdAt: AT };
const alice = { personId: "p_bbbbbbbb", name: "Alice Chen", role: "admin" as const, createdAt: AT };
const bob = { personId: "p_cccccccc", name: "Bob Okafor", role: "member" as const, createdAt: AT };

const read = (sample: unknown): BillingState => {
  const b = readBilling(sample);
  if (b === null) throw new Error("sample doesn't read");
  return b;
};

let billing: BillingState;
let signin: SigninState;
let asked: { signin: SigninChange[]; domain: number; company: string[]; limits: Array<{ of: LimitOf; cents: number | null }>; warnings: boolean[]; signinReads: number };

const dom = domRoot({
  before: () => {
    billing = read(BILLING_SAMPLES.warned);
    signin = { require: "google", domainJoin: true, domains: [{ domain: "acme.com", state: "verified" }, { domain: "acme.io", state: "pending" }] };
    asked = { signin: [], domain: 0, company: [], limits: [], warnings: [], signinReads: 0 };
    (globalThis as { fleetd?: unknown }).fleetd = {
      platform: "linux",
      cloud: {
        billing: () => Promise.resolve({ ok: true, billing }),
        billingWarnings: (_hub: string, on: boolean) => {
          asked.warnings.push(on);
          if (billing.warnings !== null) billing = { ...billing, warnings: { ...billing.warnings, on } };
          return Promise.resolve({ ok: true, on });
        },
        billingLimit: (_hub: string, of: LimitOf, cents: number | null) => {
          asked.limits.push({ of, cents });
          return Promise.resolve({ ok: true, limit: { limitCents: cents, spentCents: 0, stopped: false } });
        },
        signin: () => {
          asked.signinReads++;
          return Promise.resolve({ ok: true, signin });
        },
        signinSet: (_hub: string, change: SigninChange) => {
          asked.signin.push(change);
          if (change.domainJoin === true && !signin.domains.some((d) => d.state === "verified")) {
            return Promise.resolve({ ok: false, failure: { code: "no_domain", message: "Verify an email domain first." } });
          }
          signin = { ...signin, ...change };
          return Promise.resolve({ ok: true, signin });
        },
        signinDomain: () => {
          asked.domain++;
          return Promise.resolve({ ok: true });
        },
        signinCompany: (_hub: string, page: string) => {
          asked.company.push(page);
          return Promise.resolve({ ok: true });
        },
      },
    };
  },
  after: () => {
    document.body.innerHTML = "";
    window.location.hash = "";
  },
});

function Scoped({ cloud, children }: { cloud: boolean; children: ReactNode }) {
  const layer = useDataLayer();
  return <HubScope hub={{ id: layer.hub, label: "acme", layer, ...(cloud ? { cloud: true as const } : {}) }}>{children}</HubScope>;
}

/** `page` on the workspace acme, as `me`; cloud unless said. */
const render = async (page: ReactNode, me: { personId: string; name: string; role: "owner" | "admin" | "member" } = sam, cloud = true) => {
  let listener: (frame: HubFrame) => void = () => undefined;
  const hub: HubApi = {
    call: (tool) => {
      if (tool === "hub_info") return Promise.resolve({ ok: true, output: { version: "1", protocol: 1, busy: [], admin: me.role !== "member", me } });
      if (tool === "people_list") return Promise.resolve({ ok: true, output: { people: [sam, alice, bob], devices: [], invites: [], me: me.personId } });
      return Promise.resolve({ ok: true, output: {} });
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  await dom.render(
    <UiProvider>
      <DataProvider layer={createDataLayer(hub)}>
        <Scoped cloud={cloud}>{page}</Scoped>
      </DataProvider>
    </UiProvider>,
  );
  await act(async () => {
    listener({ t: "state", state: { phase: "live", hub: "acme.fleetd.dev", protocol: 1 } });
    listener({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [], chats: [] } });
    await new Promise((r) => setTimeout(r, 0));
  });
  await settle();
  await settle();
};

const button = (name: string) => {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent.trim() === name);
  if (found === undefined) throw new Error(`no button ${name}`);
  return found;
};

const pick = async (label: string, option: string) => {
  const trigger = dom.host.querySelector<HTMLElement>(`[role='combobox'][aria-label='${label}']`);
  if (trigger === null) throw new Error(`no picker ${label}`);
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await Promise.resolve();
  });
  await settle();
  const found = [...document.querySelectorAll<HTMLElement>("[role='option']")].find((o) => o.textContent === option);
  if (found === undefined) throw new Error(`no option ${option}`);
  await click(found);
};

const type = async (input: HTMLInputElement, text: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
};

const toggle = (data: string) => dom.host.querySelector<HTMLElement>(`[${data}] button[role='switch']`);

it("shows the workspace's sign-in to an owner, and changes the method and the domain join", async () => {
  await render(<Signin />);
  expect(dom.host.querySelector("[data-screen='settings.hub.signin']")).not.toBeNull();
  expect(dom.host.querySelector("[data-require='google']")).not.toBeNull();
  expect(dom.host.textContent).toContain("Owners are let in however they sign in, so nobody gets locked out.");
  expect(dom.host.textContent).toContain("A change applies from each person's next sign-in; anyone already signed in stays signed in.");
  expect(dom.host.querySelector("[data-domain='verified']")?.textContent).toContain("acme.com");
  expect(dom.host.querySelector("[data-domain='pending']")?.textContent).toContain("Waiting for its DNS record");
  expect(dom.host.textContent).toContain("People with @acme.com join automatically");
  await pick("Sign in with", "Any method");
  expect(asked.signin).toEqual([{ require: null }]);
  expect(dom.host.querySelector("[data-require='any']")).not.toBeNull();
  expect(dom.host.textContent).toContain("Everyone signs in with Google, GitHub, Apple or an emailed code.");
  const join = toggle("data-domain-join");
  if (join === null) throw new Error("no join switch");
  await click(join);
  expect(asked.signin).toEqual([{ require: null }, { domainJoin: false }]);
  // One Manage domains for the section, none on a domain's row.
  expect(dom.host.querySelector("[data-domain='verified'] button")).toBeNull();
  await click(button("Manage domains"));
  expect(asked.domain).toBe(1);
});

it("keeps joining by domain off until a domain is verified, with Add domain", async () => {
  signin = { require: null, domainJoin: false, domains: [] };
  await render(<Signin />);
  expect(dom.host.querySelector("[data-domain='none']")?.textContent).toContain("None yet");
  expect(dom.host.textContent).toContain("Join by email domain");
  expect(dom.host.textContent).toContain("Needs a verified email domain.");
  expect(toggle("data-domain-join")?.hasAttribute("disabled")).toBe(true);
  await click(button("Add domain"));
  expect(asked.domain).toBe(1);
});

const company = (over: Partial<SigninCompany>): SigninCompany => ({ state: "none", provider: null, testedAt: null, webHours: 24, deviceDays: 7, outside: 0, ...over });
const companyRow = () => dom.host.querySelector<HTMLElement>("[data-company-signin]");

it("says where to ask for the company's sign-in while it is off, with nothing to press and no choice for it", async () => {
  signin = { ...signin, company: company({ state: "off" }) };
  await render(<Signin />);
  expect(companyRow()?.textContent).toContain("write to support@fleetd.dev");
  expect(companyRow()?.querySelector("button")).toBeNull();
  await expect(pick("Sign in with", "Your company's sign-in only")).rejects.toThrow("no option");
});

it("shows nothing of it on a cloud from before it", async () => {
  await render(<Signin />);
  expect(companyRow()).toBeNull();
  expect(dom.host.textContent).not.toContain("Company sign-in");
});

it("connects the company's sign-in once a domain is verified, tests it and requires it", async () => {
  signin = { require: null, domainJoin: false, domains: [], company: company({}) };
  await render(<Signin />);
  expect(companyRow()?.textContent).toContain("Needs a verified email domain.");
  expect(companyRow()?.querySelector("button")).toBeNull();

  dom.remount();
  signin = { ...signin, domains: [{ domain: "acme.com", state: "verified" }] };
  await render(<Signin />);
  await click(button("Connect"));
  dom.remount();
  signin = { ...signin, company: company({ state: "connected", provider: "Okta", outside: 2 }) };
  await render(<Signin />);
  expect(dom.host.textContent).toContain("Everyone signs in with Google, GitHub, Apple, an emailed code or your company's sign-in.");
  expect(companyRow()?.textContent).toContain("Connected. Test it before you require it.");
  expect(companyRow()?.textContent).toContain("2 admins and members have an email outside @acme.com");
  await click(button("Test"));
  await click(button("Manage"));
  expect(asked.company).toEqual(["setup", "test", "setup"]);

  await pick("Sign in with", "Your company's sign-in only");
  expect(asked.signin).toEqual([{ require: "company" }]);
  // Someone already signed in doesn't stay so: the hint says how often they are asked again.
  expect(dom.host.textContent).toContain("again every 24 hours in a browser and every 7 days in the apps");
  expect(dom.host.textContent).not.toContain("anyone already signed in stays signed in");
});

it("says only owners get in when the required company's sign-in is gone", async () => {
  signin = { ...signin, require: "company", company: company({}) };
  await render(<Signin />);
  expect(companyRow()?.querySelector("[role='alert']")?.textContent).toContain("only owners can sign in");
  expect(button("Connect")).toBeDefined();
});

it("says each person's spend on People, and sets a limit from their row", async () => {
  window.location.hash = "#/settings/hub/people";
  await render(<People me={sam} />);
  expect(dom.host.querySelector("[data-spend='none']")?.textContent).toContain("spent $14.40 this month");
  expect(dom.host.querySelector("[data-spend='2500']")?.textContent).toContain("spent $6.80 of $25 this month");
  expect(dom.host.textContent).toContain("Reached their spend limit.");
  await chooseFromRow("Alice Chen", "Spend limit…");
  await settle();
  const field = document.querySelector<HTMLInputElement>("input[aria-label='Monthly limit']");
  if (field === null) throw new Error("no limit field");
  expect(field.value).toBe("25");
  await type(field, "40");
  await click(button("Save"));
  expect(asked.limits).toEqual([{ of: { personId: "p_bbbbbbbb" }, cents: 40_00 }]);
  await chooseFromRow("Bob Okafor", "Spend limit…");
  await settle();
  await click(button("Remove limit"));
  expect(asked.limits[1]).toEqual({ of: { personId: "p_cccccccc" }, cents: null });
});

it("gives an admin a bot's limit in its settings, and a member nothing", async () => {
  await render(<BotLimitSetting projectId="storefront" administers />);
  const row = dom.host.querySelector<HTMLElement>("[data-limit='4000']");
  expect(row?.textContent).toContain("$18.70 of $40 this month");
  const field = row?.querySelector<HTMLInputElement>("input");
  if (field === undefined || field === null) throw new Error("no limit field");
  await type(field, "60");
  await click(button("Save"));
  expect(asked.limits).toEqual([{ of: { projectId: "storefront" }, cents: 60_00 }]);
  dom.remount();
  await render(<BotLimitSetting projectId="storefront" administers={false} />, bob);
  expect(dom.host.querySelector("[data-limit]")).toBeNull();
  // A bot on the workspace's own machines has no limit to set.
  dom.remount();
  await render(<BotLimitSetting projectId="laptop-bot" administers />);
  expect(dom.host.querySelector("[data-limit]")).toBeNull();
});
