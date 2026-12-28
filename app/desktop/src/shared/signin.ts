// A fleetd cloud workspace's sign-in as its owners and admins read it (`GET /accounts/v1/signin` on the workspace's
// own address): the sign-in method its admins and members must use, its email domains (added and verified on WorkOS's domain
// verification page, which the workspace's answer opens), whether people of its verified domains join by
// themselves, and the company's own sign-in (SAML or OIDC, through WorkOS), once fleetd's team has switched it on for
// the workspace. Shared by the desktop's main and page. Checked by hand, as billing.ts is: no dependency.

export const ACCOUNTS_SIGNIN_PATH = "/accounts/v1/signin";
/** POST `{}`: the page that adds and verifies a domain, `{ url }`, good for minutes: asked on each click. */
export const ACCOUNTS_SIGNIN_DOMAIN_PATH = "/accounts/v1/signin/domain";
/** POST `{}`: the page that connects the company's own sign-in, and the one that tests it: each `{ url }`, good for minutes. */
export const ACCOUNTS_SIGNIN_COMPANY_PATHS = { setup: "/accounts/v1/signin/company", test: "/accounts/v1/signin/company/test" } as const;
export type SigninCompanyPage = keyof typeof ACCOUNTS_SIGNIN_COMPANY_PATHS;

/** The one sign-in method admins and members must use; null: any. Owners are let in however they sign in. */
export type SigninRequire = "google" | "company" | null;

/** The company's own sign-in as the workspace answers it. */
export interface SigninCompany {
  /** off: fleetd's team hasn't switched it on; none: not connected; setup: begun and not finished; connected: people can use it. */
  readonly state: "off" | "none" | "setup" | "connected";
  /** The provider's name ("Okta"), once one is chosen. */
  readonly provider: string | null;
  /** When an admin's test last came through; null: never since it was connected. */
  readonly testedAt: string | null;
  /** Required: how long a sign-in lasts in a browser and in an app before the company's sign-in is asked again. */
  readonly webHours: number;
  readonly deviceDays: number;
  /** Admins and members whose email is on none of the verified domains: requiring it leaves them out. */
  readonly outside: number;
}

export interface SigninDomain {
  readonly domain: string;
  readonly state: "verified" | "pending" | "failed";
}

export interface SigninState {
  readonly domains: readonly SigninDomain[];
  readonly require: SigninRequire;
  /** People signing in with an email of a verified domain join as members. */
  readonly domainJoin: boolean;
  /** Absent: a cloud from before it, which the page then shows nothing of. */
  readonly company?: SigninCompany;
}

/** What a change asks: either or both. */
export interface SigninChange {
  readonly require?: SigninRequire;
  readonly domainJoin?: boolean;
}

const record = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

const domain = (v: unknown): SigninDomain | null => {
  const d = record(v);
  return d !== null && typeof d.domain === "string" && d.domain.length > 0 && d.domain.length <= 253 && (d.state === "verified" || d.state === "pending" || d.state === "failed")
    ? { domain: d.domain, state: d.state }
    : null;
};

const COMPANY_STATES: ReadonlySet<unknown> = new Set(["off", "none", "setup", "connected"]);
const count = (v: unknown, otherwise: number): number => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : otherwise);
const words = (v: unknown): string | null => (typeof v === "string" && v.length > 0 && v.length <= 200 ? v : null);

/** Its company part; null when there is none, or one this app doesn't know, so the rest of the page still reads. */
const company = (v: unknown): (SigninCompany & { readonly required: boolean }) | null => {
  const c = record(v);
  if (c === null || !COMPANY_STATES.has(c.state)) return null;
  return {
    state: c.state as SigninCompany["state"],
    provider: words(c.provider),
    testedAt: words(c.testedAt),
    webHours: count(c.webHours, 24),
    deviceDays: count(c.deviceDays, 7),
    outside: count(c.outside, 0),
    required: c.required === true,
  };
};

/** The service's answer to `GET` (and `POST`) ACCOUNTS_SIGNIN_PATH, checked; null when it isn't one. */
export const readSignin = (json: unknown): SigninState | null => {
  const o = record(json);
  if (o === null || typeof o.domainJoin !== "boolean" || !(o.require === null || o.require === undefined || o.require === "google")) return null;
  if (!Array.isArray(o.domains) || o.domains.length > 50) return null;
  const domains = (o.domains as unknown[]).map(domain);
  if (domains.some((d) => d === null)) return null;
  // The requirement comes as `company.required`, beside `require: null`, so an app from before it still reads the answer.
  const read: SigninState = { domains: domains as SigninDomain[], require: o.require ?? null, domainJoin: o.domainJoin };
  const theirs = company(o.company);
  if (theirs === null) return read;
  const { required, ...rest } = theirs;
  return { ...read, ...(required ? { require: "company" as const } : {}), company: rest };
};

// ── The page's words ──────────────────────────────────────────────────────────────────────────────────────────

const andList = (items: readonly string[]): string => (items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1] ?? ""}`);

/** The workspace's verified domains, by name. */
export const verifiedDomains = (state: SigninState): string[] => state.domains.filter((d) => d.state === "verified").map((d) => d.domain);

/** A domain's state as its line says it. */
export const domainWord = (d: SigninDomain): string => (d.state === "verified" ? "Verified" : d.state === "pending" ? "Waiting for its DNS record" : "Not verified");

/** "@acme.com", "@acme.com and @acme.io": the domains the join switch names. */
export const atDomains = (domains: readonly string[]): string => andList(domains.map((d) => `@${d}`));

type RequireChoice = { readonly value: "any" | "google" | "company"; readonly label: string };

/** The method's choices, in the order the picker lists them: the company's own only once it is connected (or required now). */
export const requireChoices = (state: SigninState): readonly RequireChoice[] => [
  { value: "any", label: "Any method" },
  { value: "google", label: "Google only" },
  ...(state.company?.state === "connected" || state.require === "company" ? [{ value: "company", label: "Your company's sign-in only" } as const] : []),
];

/** The picker's value for a requirement, and back. */
export const requireChoice = (r: SigninRequire): RequireChoice["value"] => r ?? "any";
export const requireOf = (choice: string): SigninRequire => (choice === "google" || choice === "company" ? choice : null);

const anyMethod = "Everyone signs in with Google, GitHub, Apple or an emailed code.";
const times = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

/**
 * Who may sign in now, that owners always may, and when a change applies, said under the method. A required company
 * sign-in is asked again on a clock, so it says that instead of "stays signed in".
 */
export const requireLine = (state: SigninState): string =>
  state.require === "company" && state.company !== undefined
    ? `Admins and members sign in through your company only, and again every ${times(state.company.webHours, "hour")} in a browser and every ${times(state.company.deviceDays, "day")} in the apps. Owners can still sign in another way, and the audit log records it.`
    : `${state.require === "google" ? "Admins and members sign in with their Google account only; any other way is refused." : state.company?.state === "connected" ? "Everyone signs in with Google, GitHub, Apple, an emailed code or your company's sign-in." : anyMethod} Owners are let in however they sign in, so nobody gets locked out. A change applies from each person's next sign-in; anyone already signed in stays signed in.`;

/** The connection as its row says it. Off: where to ask, as fleetd's team switches it on for each workspace. */
export const companyLine = (state: SigninState, company: SigninCompany, day: (iso: string) => string): string => {
  if (company.state === "off") return "To use Okta, Microsoft Entra or another SAML or OIDC provider, write to support@fleetd.dev.";
  if (company.state === "connected") return company.testedAt === null ? "Connected. Test it before you require it." : `Connected, tested ${day(company.testedAt)}`;
  if (state.require === "company") return "Required but not connected, so only owners can sign in.";
  if (company.state === "setup") return "Being set up";
  return verifiedDomains(state).length === 0 ? "Needs a verified email domain." : "Not connected";
};

/** Said when requiring the company's sign-in leaves people out: those whose email is on none of the verified domains. */
export const outsideLine = (state: SigninState): string | null => {
  const n = state.company?.state === "connected" ? state.company.outside : 0;
  if (n === 0) return null;
  const who = n === 1 ? "1 admin or member has" : `${n} admins and members have`;
  return `${who} an email outside ${atDomains(verifiedDomains(state))}. They can't use your company's sign-in${state.require === "company" ? " and are left out." : ", so requiring it leaves them out."}`;
};
