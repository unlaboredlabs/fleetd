// A sign-in form's rules and words (request_sign_in), with no store behind them, so the hosted cloud uses the same:
// which fields a call asks for, the card's line, what the opened box must hold, which vault login fills with no ask,
// which one a "Save to Vault" updates, and what the agent hears. sign_in.ts keeps the form as a request.
// The person may add the login's authenticator secret (`totp`, base32 or an otpauth:// link): the workspace makes the
// code from it when they typed none, it never goes on to the node, and "Save to Vault" keeps it in the login, so the
// next code fills by itself.
import { type Connect, CONNECTS, connectFor } from "../../../../app/desktop/src/shared/contracts/connect.ts";
import type { SecureInputSite, SignInField } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { SIGN_IN_HELD_MINUTES } from "../../shared/node_link.ts";
import { totpCode, totpParams } from "../vault/fields.ts";
import { onAny } from "../vault/fill.ts";
import type { ItemRow } from "../vault/item.ts";
import { clip } from "./text.ts";

/** The key a sign-in form's secret request goes by: never a variable, only a name for the request. */
export const SIGN_IN_KEY = "browser.sign_in";

/** The fields in the order they fill: a two-step page asks for them one call at a time. */
export const SIGN_IN_FIELDS: readonly SignInField[] = ["username", "password", "otp"];

/** A field's longest value: no login or code is longer. */
export const SIGN_IN_VALUE_MAX = 1000;

/** A `request_sign_in` as the node sends it: the site, each field's selector, and why. */
export type SignInInput = { site: SecureInputSite; why: string } & Partial<Record<SignInField, string>>;

/** The fields `input` gives a selector for, in fill order. */
export const fieldsOf = (input: Partial<Record<SignInField, unknown>>): SignInField[] =>
  SIGN_IN_FIELDS.filter((f) => typeof input[f] === "string" && input[f] !== "");

/** Whether the form asks only for a one-time code: the step after a password. */
export const codeOnly = (fields: readonly SignInField[]) => fields.length === 1 && fields[0] === "otp";

/** The card's title: "Sign in to Example", or "Code for Example" for a code alone. */
export const signInLabel = (site: SecureInputSite, fields: readonly SignInField[]) =>
  clip(codeOnly(fields) ? `Code for ${site.name}` : `Sign in to ${site.name}`, 120);

/** The request's line. */
export const signInText = (input: { site: SecureInputSite; why: string }, fields: readonly SignInField[]) =>
  codeOnly(fields)
    ? `Enter the code ${input.site.name} sent you (${input.site.domain}): ${input.why}`
    : `Sign in to ${input.site.name} (${input.site.domain}): ${input.why}`;

/** Why a call opens no form: no field, or not a lead's or task's. */
export function signInCallRefusal(input: Partial<Record<SignInField, unknown>>): ToolError | undefined {
  if (fieldsOf(input).length === 0) {
    return new ToolError("invalid", "Give the selector of at least one field: username, password or otp.", "check them with agent-browser snapshot -i");
  }
  return undefined;
}

/** Who opens a sign-in form: a live bot's lead or one of its tasks. */
export function signInCallerRefusal(kind: string, liveProject: boolean): ToolError | undefined {
  if ((kind !== "lead" && kind !== "task") || !liveProject) {
    return new ToolError("forbidden", "Only a bot's lead or its agents ask for a sign-in, and this session is none.", "tell the person what you wanted to sign in to");
  }
  return undefined;
}

/**
 * Why no form opens on a page of a service fleetd connects (contracts/connect.ts): the person presses its Connect
 * button and gives no password. `tools`: the names of the servers this bot reaches it by, none while it isn't connected.
 */
export function signInConnectRefusal(domain: string, kind: string, tools: (service: Connect) => readonly string[]): ToolError | undefined {
  const service = connectFor(domain);
  if (service === undefined) return undefined;
  const { label } = CONNECTS[service];
  const names = tools(service);
  const rest = `For a page of its that the connection doesn't reach, or a site that signs in with ${label}, use request_takeover.`;
  if (names.length > 0) return new ToolError("invalid", `${label} is connected: no password is asked for.`, `Use its tools (${names.map((n) => `mcp__${n}__*`).join(", ")}). ${rest}`);
  const ask = `{"v":1,"kind":"ask","connect":"${service}","question":"<what you need it for>"}`;
  return new ToolError(
    "invalid",
    `fleetd connects ${label} itself: no password is asked for.`,
    kind === "lead"
      ? `Send this fleetd-block in the chat: ${ask}. It shows a Connect ${label} button, and you're woken with its tools once it is connected. ${rest}`
      : `Tell your lead with ask_lead that this needs ${label} connected: its chat shows the person a Connect ${label} button. ${rest}`,
  );
}

/** What the person's box may hold: the page's fields, and the login's authenticator secret. */
export type SignInBox = Partial<Record<SignInField | "totp", string>>;

const BOX_FIELDS: readonly string[] = [...SIGN_IN_FIELDS, "totp"];

/**
 * What the person's box held, checked: each asked field given (a code may be left out when the authenticator secret
 * is there to make it), nothing but those fields and the secret, text within bounds, a secret that makes codes.
 */
export function signInValues(raw: unknown, fields: readonly SignInField[]): SignInBox {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new ToolError("invalid", "The sign-in form's box isn't a JSON object of fields.");
  const out: SignInBox = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!BOX_FIELDS.includes(k)) throw new ToolError("invalid", `A sign-in form has no field ${k}.`, "Send username, password, otp and totp only.");
    if (v === undefined || v === null || v === "") continue;
    if (typeof v !== "string" || [...v].length > SIGN_IN_VALUE_MAX || v.includes("\u0000")) {
      throw new ToolError("invalid", `The field ${k} isn't text of at most ${SIGN_IN_VALUE_MAX} characters.`);
    }
    if (k === "totp") {
      // As the vault keeps it (Settings › Vault does the same): no spaces, the way sites print a key in groups.
      const secret = v.replace(/\s/gu, "");
      if (secret === "") continue;
      totpParams(secret).key.fill(0);
      out.totp = secret;
    } else out[k as SignInField] = k === "otp" ? v.trim() : v;
  }
  for (const f of fields) {
    if (out[f] === undefined && !(f === "otp" && out.totp !== undefined)) {
      throw new ToolError("invalid", `The sign-in form needs the ${f === "otp" ? "code" : f}.`, "Fill it in, then submit again.");
    }
  }
  return out;
}

/**
 * What the node fills from a checked box: the page's fields only, never the authenticator secret; an asked code the
 * person left out is made from the secret, as the vault makes one (RFC 6238), at `nowMs`.
 */
export function signInFill(values: SignInBox, fields: readonly SignInField[], nowMs: number): Partial<Record<SignInField, string>> {
  const out: Partial<Record<SignInField, string>> = {};
  for (const f of SIGN_IN_FIELDS) if (values[f] !== undefined) out[f] = values[f];
  if (fields.includes("otp") && out.otp === undefined && values.totp !== undefined) out.otp = totpCode(values.totp, nowMs);
  return out;
}

/** A vault field a sign-in field fills from: a one-time code comes from the login's TOTP secret. */
const vaultField = (f: SignInField) => (f === "otp" ? "totp" : f);

/**
 * The team vault login that fills the form with no ask: on the site, holding every asked field; the most recently
 * changed of several. `rows` are the usable items (any kind).
 */
export function vaultLogin(rows: readonly ItemRow[], domain: string, fields: readonly SignInField[]): ItemRow | undefined {
  return rows
    .filter((r) => r.kind === "login" && r.deletedMs === undefined && onAny(domain, r.meta.sites) && fields.every((f) => r.meta.fields?.includes(vaultField(f))))
    .sort((a, b) => b.updatedMs - a.updatedMs)[0];
}

export function pickedItemId(raw: unknown): string | undefined {
  return raw && typeof raw === "object" && "onePasswordItemId" in raw && typeof raw.onePasswordItemId === "string" ? raw.onePasswordItemId : undefined;
}

const pickedCode = (raw: unknown) => (raw && typeof raw === "object" && "otp" in raw && typeof raw.otp === "string" ? raw.otp.trim() : "");

export function pickedLogin(raw: unknown, rows: readonly ItemRow[], domain: string, fields: readonly SignInField[]): ItemRow {
  const id = pickedItemId(raw);
  const row = rows.find((item) => item.itemId === id);
  const needed = pickedCode(raw) ? fields.filter((field) => field !== "otp") : fields;
  if (!row || row.meta.source?.kind !== "1password" || !vaultLogin([row], domain, needed)) {
    throw new ToolError("invalid", "That 1Password login can't fill this form. Choose another login or enter it by hand.");
  }
  return row;
}

export function pickedValues(raw: unknown, loginFields: Readonly<Record<string, string | undefined>>, fields: readonly SignInField[]): SignInBox {
  const values: SignInBox = {};
  for (const field of fields) {
    if (field === "otp" && pickedCode(raw)) values.otp = pickedCode(raw);
    else {
      const key = vaultField(field);
      const value = loginFields[key];
      if (value !== undefined) values[key] = value;
    }
  }
  return signInValues(values, fields);
}

/**
 * Whether the vault's login is passed over for the person's form: asked again for a username or password this browser
 * session was already given for the site (from the vault, or from a form), the site refused it, so the person is
 * asked, and their "Save to Vault" replaces what was saved. A two-page sign-in (the username, then the password) asks
 * for a field not given yet, and fills from the vault; a code still fills from it too.
 */
export const vaultTried = (fields: readonly SignInField[], givenInSession: ReadonlySet<SignInField>) =>
  fields.some((f) => f !== "otp" && givenInSession.has(f));

/** A login a "Save to Vault" may update: its username (opened) and whether the person may change it. */
export type SaveCandidate = { row: ItemRow; username: string | undefined; canEdit: boolean };

/**
 * The login "Save to Vault" updates rather than adding another: one the person may change, for exactly this site,
 * with the same username (or none yet). Undefined: save a new one.
 */
export function loginTarget(candidates: readonly SaveCandidate[], domain: string, username: string | undefined): string | undefined {
  const same = (a: string | undefined, b: string | undefined) => (a ?? "").toLowerCase() === (b ?? "").toLowerCase();
  const mine = candidates.filter((c) => c.canEdit && c.row.kind === "login" && (c.row.meta.sites ?? []).some((s) => s.toLowerCase() === domain));
  return (mine.find((c) => same(c.username, username)) ?? mine.find((c) => c.username === undefined))?.row.itemId;
}

/** Where a "Save to Vault" of an authenticator secret alone goes: a login, a new one, or nowhere, and why. */
export type SecretTarget = { itemId: string } | { create: true } | { refuse: string };

/**
 * The login a "Save to Vault" of an authenticator secret alone (a code's form) adds it to: the one this browser session
 * signed in with on the site (`used`, its logins filled from the vault or saved from a form there, newest first), so a
 * second account's login never gets another's secret. A session that used none: the site's one login the person may
 * change, or a new login when there is none; with several, nothing is saved, as which account it is can't be told.
 */
export function secretTarget(candidates: readonly SaveCandidate[], domain: string, used: readonly string[]): SecretTarget {
  const onSite = candidates.filter((c) => c.row.kind === "login" && (c.row.meta.sites ?? []).some((s) => s.toLowerCase() === domain));
  const signedIn = used.flatMap((id) => onSite.filter((c) => c.row.itemId === id));
  if (signedIn.length > 0) {
    const mine = signedIn.find((c) => c.canEdit);
    return mine ? { itemId: mine.row.itemId } : { refuse: `the login this sign-in used, ${signedIn[0]!.row.label}, isn't yours to change; add the secret to it in the vault` };
  }
  const mine = onSite.filter((c) => c.canEdit);
  if (mine.length === 1) return { itemId: mine[0]!.row.itemId };
  if (mine.length === 0) return { create: true };
  return { refuse: `the vault has ${mine.length} logins for ${domain} and this sign-in used none of them; add the secret to the right one in the vault` };
}

/** Whether a box gives nothing to save but the authenticator secret: the secret goes into the site's login. */
export const secretOnly = (values: SignInBox) => values.totp !== undefined && values.username === undefined && values.password === undefined;

/** The new login a "Save to Vault" makes: the site's name, its host, and what the person gave (never a code). */
export const loginSpec = (site: SecureInputSite, values: SignInBox) => ({
  kind: "login" as const,
  label: clip(site.name, 120),
  sites: [site.domain],
  fields: {
    ...(values.username !== undefined ? { username: values.username } : {}),
    ...(values.password !== undefined ? { password: values.password } : {}),
    ...(values.totp !== undefined ? { totp: values.totp } : {}),
  },
});

/** Whether a submit saves: asked to, and it gave a password or an authenticator secret (a code alone is never kept). */
export const saves = (save: boolean, values: SignInBox) => save && (values.password !== undefined || values.totp !== undefined);

/** What the agent hears once the form filled: never a value. A code's form saved only the authenticator secret. */
export function signInFilledLine(fields: readonly SignInField[], site: SecureInputSite, saved: { label: string } | undefined, notSaved: string | undefined): string {
  const what = codeOnly(fields) ? "the code" : "the sign-in";
  const kept = saved
    ? codeOnly(fields)
      ? ` and saved its authenticator secret to the vault in ${saved.label}: the next code there fills by itself`
      : ` and saved it to the vault as ${saved.label}: the next sign-in there fills by itself`
    : notSaved
      ? `; not saved to the vault: ${notSaved}`
      : "";
  return `The person entered ${what} for ${site.domain}; fleetd filled it and submitted the form${kept}. You never see it. Look at the page: if it now asks for a code the site emailed, read it from a connected mail server's tools first; else call request_sign_in with otp.`;
}

/**
 * What a form's agent is told when the person gave it but the node could not type it in (`why`, the node's words):
 * the node holds it sealed, and the agent's next request_sign_in for those fields there fills it, nobody asked again.
 */
export function signInHeldLine(fields: readonly SignInField[], site: SecureInputSite, why: string, saved: { label: string } | undefined, notSaved: string | undefined): string {
  const what = codeOnly(fields) ? "the code" : "the sign-in";
  const kept = saved ? ` It is also saved to the vault${codeOnly(fields) ? ` (its authenticator secret, in ${saved.label})` : ` as ${saved.label}`}.` : notSaved ? ` Not saved to the vault: ${notSaved}.` : "";
  return (
    `The person entered ${what} for ${site.domain}, but fleetd did not fill it: ${why}. fleetd holds it, sealed, for ${SIGN_IN_HELD_MINUTES} minutes. ` +
    `Open the page that asks for it, then call request_sign_in again with the same site and fields: it is filled at once, and the person is not asked again.${kept} ` +
    "You never see it; don't ask for it in the chat."
  );
}

/** What the person reads on such a form once it is sent: nothing of theirs is left to do. */
export const signInHeldNext = (fields: readonly SignInField[], site: SecureInputSite) =>
  `${codeOnly(fields) ? "The code" : "The sign-in"} is with the agent: ${site.domain}'s page wasn't ready for it, so fleetd kept it sealed and woke the agent to fill it in. Nothing more to do; the agent never sees it.`;

/** Why the hub withdrew an open form: its browser session ended, so nothing can be filled there any more. */
export const SIGN_IN_SESSION_ENDED = "its browser session ended";

/** Why a form ended when the person dismissed it, kept as its evidence. */
export const signInDismissed = (name: string) => `dismissed by ${name}`;

/** What the agent hears once the person dismissed its form (`evidence` "dismissed by <name>"). */
export const signInDismissedLine = (evidence: string) =>
  `${evidence}: nothing was filled. Don't ask for it again; carry on without signing in, or say in the chat what you couldn't do`;

/** Why a secret or a secure input ended when the person skipped it, kept as its evidence. */
export const secretSkipped = (name: string) => `skipped by ${name}`;

/** What the lead hears once the person skipped it (`evidence` "skipped by <name>"). */
export const secretSkippedLine = (evidence: string) =>
  `${evidence}: they chose not to give it. Don't ask for it again, nor get it another way; carry on without it, or say in the chat what you couldn't do`;
