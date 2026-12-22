// A login page the vault can't fill (request_sign_in, W915), for a lead's session or a task's: the person gets a secure
// sign-in form in the chat instead of a takeover.
// - `requestSignIn`: on the page, the node checks it is on the site and each field is there, then opens the form on
//   the hub (`sign_in_open`). A vault login for the site answers instead: it fills here at once, field by field, the
//   way fill_credential does (credentials.ts), and nobody is asked. Else the session waits for the person.
// - `deliverSignIn`: the person's fields, sealed by the hub to this node, typed into that site (the page or its frames),
//   hidden, the session sealed against reading them back first. The node finds each field itself: by the agent's
//   selector, else by the standard hints, a code's row of one-digit boxes by its shape (secure_input.ts).
// - held: what the person gave while the page couldn't take it (no field for it showing, the page off the site, a
//   code's page not come after the password's) is never handed back to them to type again, nor to paste in the chat.
//   The node keeps it, sealed as a filled value is, and answers the hub `held` with why: the agent is woken, and its
//   next request_sign_in for those fields on that site fills them at once, nobody asked (`fillHeld`), within HELD_MS.
//   Only for a workspace that reads `held` (the delivery's `hold`): to another the node answers an error and leaves
//   the form open, as it did before.
// Either way a login fills a page at a time (`steps`), whatever its shape: one page with every field; an email page,
// then a password page (Google, Microsoft, Okta); a password alone for a remembered user; a code on a later page. Each
// step fills the fields the page shows now and submits, then waits, bounded, for the next page's field.
import { ToolError } from "../../shared/errors.ts";
import { fingerprintOf, parseSecretSink } from "../secrets/sink.ts";
import { CardError, notTyped, WAIT_ON_PERSON_MS } from "./cards.ts";
import { fillCredential, pageUrl, seal } from "./credentials.ts";
import type { BrowserBroker as Broker } from "./broker.ts";
import { hostOf } from "./logins.ts";
import { findFields, type Found, type Held, onSite, type SecretDeliver, type SignInTargets, typeAt, type Waiting, waitingKey } from "./secure_input.ts";
import { PAUSED, type Session } from "./session.ts";
import { type SecretResult, SIGN_IN_HELD_MINUTES } from "../../shared/node_link.ts";

type Field = keyof SignInTargets;
const FIELDS: Field[] = ["username", "password", "otp"];
const SAID: Record<Field, string> = { username: "username", password: "password", otp: "one-time code" };

/** How long the node keeps what the person gave for the agent's next request_sign_in. */
const HELD_MS = SIGN_IN_HELD_MINUTES * 60_000;

/** An agent's `request_sign_in`, a lead's or a task's. */
export async function requestSignIn(broker: Broker, thread: string, call: Record<string, unknown>): Promise<{ requestId?: string; message: string }> {
  const session = broker.live(thread);
  if (!session) throw broker.noSession(thread);
  if (session.control() === "human") throw new ToolError("invalid", PAUSED, "ask once they hand it back");
  const site = (call.site ?? {}) as { domain?: unknown; name?: unknown };
  const domain = String(site.domain ?? "").toLowerCase();
  const targets: SignInTargets = {};
  for (const f of FIELDS) if (typeof call[f] === "string" && call[f] !== "") targets[f] = call[f] as string;
  const fields = FIELDS.filter((f) => targets[f] !== undefined);
  if (fields.length === 0) {
    throw new ToolError("invalid", "Give the selector of at least one field: username, password or otp.", "check them with agent-browser snapshot -i");
  }
  // What the person gave for these already, held since the page couldn't take it: filled now, each field found as a
  // delivery finds it (the selector, else the hints), so a page that drew its fields again since still takes it.
  const kept = heldFor(broker, session, domain, fields);
  const have = kept ? fields.filter((f) => kept[1].held.values[f] !== undefined) : [];
  const fromHeld = () => {
    if (session.control() === "human") throw new ToolError("invalid", PAUSED, "ask once they hand it back");
    return fillHeld(broker, session, kept![0], kept![1], have, targets);
  };
  // All that is asked, or the part of it the page shows a field for now (a code, its page come since the password
  // went in): filled. A held part the page shows no field for may be of a sign-in the site turned down, its login
  // form back: the person is asked for the whole form anew, and only once that form is open is the hold dropped
  // (a page still loading shows neither, and the code stays for the ask that finds its field).
  if (kept && (have.length === fields.length || Object.keys((await nextPage(session, domain, have, targets, true, FIRST_WAIT_MS, undefined)).found).length > 0)) {
    return fromHeld();
  }
  const { found: shown, off } = await nextPage(session, domain, fields, targets, false, FIRST_WAIT_MS, undefined);
  if (session.control() === "human") throw new ToolError("invalid", PAUSED, "ask once they hand it back");
  if (off) throw new ToolError("forbidden", `Not asked: ${off}.`, "open the sign-in page first, then ask with its own domain");
  // The page shows one of them at least; the rest may come on a later page (a password after an email page).
  if (Object.keys(shown).length === 0) {
    const names = fields.map((f) => `${targets[f]} (the ${SAID[f]})`);
    throw new ToolError(
      "invalid",
      names.length === 1 ? `No field on the page matches ${names[0]}.` : `No field the page shows matches any of ${names.join(", ")}.`,
      "check the selector with agent-browser snapshot -i, then ask again",
    );
  }
  // The held field showed only now, as this waited for the others: filled, no new form for it.
  if (kept && have.some((f) => shown[f] !== undefined)) return fromHeld();
  const args = { site: domain, fields: fields.join(",") };
  const { op: _op, ...input } = call;
  const opened = await broker.inTurn(session, "sign_in_open", { sessionId: session.id, input });
  if (kept) broker.waiting.delete(kept[0]);
  const hit = opened.vault as { itemId?: unknown; label?: unknown } | undefined;
  if (hit && typeof hit.itemId === "string") {
    // The vault has it: filled here a page at a time, each page's last field submitting its form; nobody is asked.
    const did = await steps(session, domain, fields, targets, false, async (f, found, submit) => {
      await fillCredential(broker, thread, { item: hit.itemId, field: f, target: targets[f], submit }, undefined, found);
    });
    if (did.pages.length === 0) throw new ToolError("invalid", `Nothing was filled: the page no longer shows ${fields.map((f) => targets[f]).join(" or ")}.`, "check the page with agent-browser snapshot -i, then ask again");
    const message = `Filled ${filledWords(did, `the vault's ${String(hit.label ?? "login")}`)}; nobody was asked. This browser session now refuses reading filled values back. Look at the page: if it asks for a one-time code next, call request_sign_in with otp; if the site refused the login, call request_sign_in again: the person is asked, and what they give replaces the saved login.`;
    return { message: session.scrub().text(message) };
  }
  const id = String(opened.requestId ?? "");
  const label = `the sign-in for ${domain}`;
  broker.waiting.set(waitingKey(session.id, id), { requestId: id, domain, target: targets[fields[0]!]!, label, signIn: targets });
  session.holdForAnswer(WAIT_ON_PERSON_MS);
  session.stepAt("request_sign_in", args, true, undefined, 0);
  return {
    requestId: id,
    message: `${fields.length === 1 && fields[0] === "otp" ? `Asked the person for the code ${domain} sent them` : `Asked the person to sign in to ${domain}`}, in a secure form (${id}). Stay on this page and end your turn: once they submit it, fleetd fills what they give a page at a time (the fields each page shows, then its submit, then the next page's) and you are woken. You never see what they type; don't ask for it in the chat.`,
  };
}

/** What the session holds of the person's for one of `fields` at least on `domain`, not yet typed in (`Held`): its key
 * and its request. A form of which only the code is held is found by a call that names the whole form again, and by
 * one that names the code alone; the caller fills a part only on a page that shows it. What ran out of time goes
 * here. */
function heldFor(broker: Broker, session: Session, domain: string, fields: Field[]): [string, Waiting & { held: Held }] | undefined {
  for (const [key, w] of broker.waiting) {
    if (!key.startsWith(`${session.id}/`) || !w.held) continue;
    if (w.held.until <= Date.now()) broker.waiting.delete(key);
    else if (w.domain === domain && fields.some((f) => w.held!.values[f] !== undefined)) return [key, w as Waiting & { held: Held }];
  }
  return undefined;
}

/** The agent asked again for fields the person gave already (`fields`, each one `Held`): typed in now, a page at a
 * time, nobody asked. */
async function fillHeld(broker: Broker, session: Session, key: string, waiting: Waiting & { held: Held }, fields: Field[], targets: SignInTargets): Promise<{ message: string }> {
  const { values } = waiting.held;
  const started = performance.now();
  for (const f of fields) seal(broker, session, `${waiting.requestId} ${f}`, values[f]!);
  let typed = false;
  let did: Did;
  try {
    did = await steps(session, waiting.domain, fields, targets, true, async (f, found, submit) => {
      await typeAt(session, found, targets[f] ?? `the ${SAID[f]} field`, waiting.domain, values[f]!, submit, f === "otp");
      typed = true;
    });
    if (did.pages.length === 0) throw notTyped(did.off ?? `the page no longer shows ${fields.map((f) => targets[f]).join(" or ")}`);
  } catch (e) {
    const error = e instanceof CardError ? e : notTyped((e as Error).message);
    if (!typed && !error.typed) session.credentialsFilled -= fields.length;
    broker.filledMeta(session);
    const minutes = Math.max(1, Math.ceil((waiting.held.until - Date.now()) / 60_000));
    throw new ToolError(
      "invalid",
      `What the person gave for ${waiting.requestId} was not filled: ${session.scrub().text(error.message)}.`,
      `fleetd still holds it, sealed, for ${minutes} more min: open the page that asks for it, check the selector with agent-browser snapshot -i, then call request_sign_in again`,
    );
  }
  // Used once: what a later page may still ask for stays held until its time runs out.
  const used = new Set(did.pages.flat());
  const left = Object.fromEntries(Object.entries(values).filter(([f]) => !used.has(f as Field)));
  if (Object.keys(left).length === 0) broker.waiting.delete(key);
  else broker.waiting.set(key, { ...waiting, held: { ...waiting.held, values: left } });
  session.hold(undefined);
  broker.filledMeta(session);
  void broker.report(session, "live");
  const host = hostOf((await pageUrl(session)) ?? "") ?? waiting.domain;
  const words = filledWords(did, `the person (they gave it for ${waiting.requestId}, and fleetd kept it sealed until the page showed its field)`);
  session.queueCapture(session.stepAt("sign_in", { requestId: waiting.requestId, fields: did.pages.flat().join(",") }, true, `Filled ${filledWords(did, "the person")} on ${host}`, Math.round(performance.now() - started)));
  return {
    message: session.scrub().text(
      `Filled ${words}; nobody was asked again. This browser session now refuses reading filled values back. Look at the page: if it refused the code or asks for a new one, call request_sign_in again: the person is asked.`,
    ),
  };
}

/** The person's fields from the hub, typed into the waiting form, once; the last field typed submits it. What the page
 * couldn't take is held for the agent instead (`Held`), and the hub told so. */
export async function deliverSignIn(
  broker: Broker,
  frame: SecretDeliver,
  boxKey: { open(sealed: Uint8Array): Uint8Array | null },
  session: Session,
  key: string,
  waiting: Waiting,
): Promise<SecretResult> {
  const fail = (error: string): SecretResult => ({ id: frame.id, error: [...error].slice(0, 500).join("") });
  broker.waiting.delete(key);
  const giveBack = () => broker.waiting.set(key, waiting);
  if (!parseSecretSink(frame.sink)) {
    giveBack();
    return fail("the sink does not parse");
  }
  const plain = boxKey.open(Buffer.from(frame.sealed, "base64"));
  if (!plain) {
    giveBack();
    return fail("the sign-in was not sealed to this machine's current box key: submit it again");
  }
  let values: Partial<Record<Field, string>>;
  try {
    values = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain)) as Partial<Record<Field, string>>;
  } catch {
    plain.fill(0);
    giveBack();
    return fail("the sign-in is not what the workspace seals");
  }
  const fingerprint = fingerprintOf(plain);
  plain.fill(0);
  const targets = waiting.signIn ?? {};
  const order = FIELDS.filter((f) => typeof values[f] === "string" && values[f] !== "");
  if (order.length === 0) {
    giveBack();
    return fail("the form gave none of the fields the page asks for");
  }
  // Sealed before any of it is near the page: every answer to the driver is scrubbed of each value from here.
  for (const f of order) seal(broker, session, `${waiting.requestId} ${f}`, values[f]!);
  const started = performance.now();
  let typed = false;
  // The fields of the pages filled and sent so far, and of the page being filled.
  const sent: Field[] = [];
  const page: Field[] = [];
  let did: Did | undefined;
  let fault: CardError | undefined;
  try {
    did = await steps(session, waiting.domain, order, targets, true, async (f, found, submit) => {
      await typeAt(session, found, targets[f] ?? `the ${SAID[f]} field`, waiting.domain, values[f]!, submit, f === "otp");
      typed = true;
      page.push(f);
      if (submit) sent.push(...page.splice(0));
    });
    if (did.pages.length === 0) throw notTyped(did.off ?? `the page shows no field for the ${order.map((f) => SAID[f]).join(" or ")}`);
  } catch (e) {
    fault = e instanceof CardError ? e : notTyped((e as Error).message);
  }
  const part = typed || fault?.typed === true;
  if (fault && !part) session.credentialsFilled -= order.length;
  // What no page took: after a fault, all but the pages already sent (a field typed in is typed over); else the
  // fields no page showed after the last one filled (a code, its page not come in time after the password's).
  const rest = fault ? order.filter((f) => !sent.includes(f)) : did!.left;
  const the = (fields: Field[]) => `the ${fields.map((f) => SAID[f]).join(" and ")}`;
  const unsent = fault
    ? undefined
    : rest.length > 0
      ? `${the(did!.pages.flat())} went in and the form was sent, but no page then showed a field for ${the(rest)}${did!.off ? ` (${did!.off})` : ""}`
      : undefined;
  if (frame.hold !== true && (fault || unsent)) {
    // A workspace that reads no `held`: given back, so the person can submit it again; a field typed in already is
    // typed over, and a page that shows only the code by then takes the code alone. Never a fingerprint, which it
    // would read as all of it filled.
    giveBack();
    session.hold(undefined);
    broker.filledMeta(session);
    const why = session.scrub().text(fault?.message ?? unsent!);
    console.warn(`browser ${session.id}: sign-in ${waiting.requestId} on ${waiting.domain} not filled: ${why}`);
    return fail(`not filled: ${why}`);
  }
  if (fault || unsent) {
    // Never back to the person to type again: held for the agent, which the hub wakes with why.
    const held = Object.fromEntries(rest.map((f) => [f, values[f]!]));
    broker.waiting.set(key, { ...waiting, held: { values: held, fingerprint, until: Date.now() + HELD_MS } });
    session.holdForAnswer(HELD_MS);
    broker.filledMeta(session);
    const why = session.scrub().text(fault ? (part ? `it may be in the page, but ${fault.message}` : fault.message) : unsent!);
    console.warn(`browser ${session.id}: sign-in ${waiting.requestId} on ${waiting.domain} not filled, held for its agent: ${why}`);
    if (did && !fault) {
      void broker.report(session, "live");
      const host = hostOf((await pageUrl(session)) ?? "") ?? waiting.domain;
      session.queueCapture(session.stepAt("sign_in", { requestId: waiting.requestId, fields: did.pages.flat().join(",") }, true, `Filled ${filledWords(did, "the person")} on ${host}`, Math.round(performance.now() - started)));
    }
    return { id: frame.id, fingerprint, held: [...why].slice(0, 300).join("") };
  }
  const done = did!;
  session.hold(undefined);
  broker.filledMeta(session);
  void broker.report(session, "live");
  const host = hostOf((await pageUrl(session)) ?? "") ?? waiting.domain;
  // The page as the person's sign-in left it, in the DOM trace (scrubbed of it).
  session.queueCapture(
    session.stepAt(
      "sign_in",
      { requestId: waiting.requestId, fields: done.pages.flat().join(",") },
      true,
      `Filled ${filledWords(done, "the person")} on ${host}`,
      Math.round(performance.now() - started),
    ),
  );
  return { id: frame.id, fingerprint };
}

/** How long a step waits, by the browser's clock: for a first page still drawing its field; after a submit, for the
 * next page's field; less when only fields the agent didn't name are left (a remembered user's page has no username);
 * and, once the page's address changed, for its field to show. A step waits on the field, never a fixed sleep: it
 * moves on as soon as one shows. The whole sign-in ends within ALL_MS, well inside the person's wait for an answer
 * (the hub's 30 s for the node, the web app's 20 s for the hub). */
const FIRST_WAIT_MS = 5_000;
const NEXT_WAIT_MS = 10_000;
const EXTRA_WAIT_MS = 5_000;
const SETTLED_MS = 3_000;
const ALL_MS = 15_000;
const POLL_MS = 200;

/** What a sign-in filled: each page's fields, in order; what no page showed (after the last one filled); why it
 * stopped off the site. */
type Did = { pages: Field[][]; left: Field[]; off?: string };

/**
 * Fills a login a page at a time: the fields of `order` the page shows now (by `named`'s selector, else, with `hints`,
 * by the standard hints, see secure_input.ts), each `put` in turn, the step's last one submitting its form; then, for
 * the fields left after the step's (in login order), it waits for the next page to show one, bounded. It stops once
 * every field is in, or no page shows one in time, or the page is off `domain` (nothing fills there).
 */
export async function steps(
  session: Session,
  domain: string,
  order: Field[],
  named: SignInTargets,
  hints: boolean,
  put: (field: Field, found: Found, submit: boolean) => Promise<void>,
): Promise<Did> {
  const did: Did = { pages: [], left: [...order] };
  const end = performance.now() + ALL_MS;
  let wait = FIRST_WAIT_MS;
  let from: string | undefined;
  while (did.left.length > 0) {
    const next = await nextPage(session, domain, did.left, named, hints, Math.max(0, Math.min(wait, end - performance.now())), from);
    const here = did.left.filter((f) => next.found[f] !== undefined);
    if (here.length === 0) {
      if (next.off) did.off = next.off;
      break;
    }
    from = await pageUrl(session);
    for (const [i, f] of here.entries()) await put(f, next.found[f]!, i === here.length - 1);
    did.pages.push(here);
    // A login asks in its order: once a field is in, one before it is never asked on a later page (a remembered
    // user's password page has no username, and the page after it may well have an email box of its own).
    const last = Math.max(...here.map((f) => FIELDS.indexOf(f)));
    did.left = did.left.filter((f) => FIELDS.indexOf(f) > last);
    wait = did.left.some((f) => named[f] !== undefined) ? NEXT_WAIT_MS : EXTRA_WAIT_MS;
  }
  return did;
}

/** Waits up to `wait` for the page to show one of `left` on `domain`; `from`, the address the last step submitted on:
 * once the page moved off it, SETTLED_MS is enough. */
async function nextPage(
  session: Session,
  domain: string,
  left: Field[],
  named: SignInTargets,
  hints: boolean,
  wait: number,
  from: string | undefined,
): Promise<{ found: Partial<Record<Field, Found>>; off?: string }> {
  const start = performance.now();
  let moved: number | undefined;
  for (;;) {
    const found = await findFields(session, domain, left.map((f) => ({ field: f, selector: named[f] })), hints);
    if (Object.keys(found).length > 0) return { found };
    const now = performance.now();
    if (from !== undefined && moved === undefined && (await pageUrl(session)) !== from) moved = now;
    if (now - start >= wait || (moved !== undefined && now - moved >= SETTLED_MS)) {
      const off = await onSite(session, domain);
      return { found: {}, ...(off ? { off } : {}) };
    }
    await Bun.sleep(POLL_MS);
  }
}

/** What a sign-in filled from `source`, in words: "the username from the person, then the password on the next page,
 * submitting each page", and what no page asked for. */
function filledWords(did: Did, source: string): string {
  const pages = did.pages.map((p) => `the ${p.map((f) => SAID[f]).join(" and ")}`);
  const filled =
    pages.length === 0
      ? `nothing from ${source}`
      : pages.length === 1
        ? `${pages[0]} from ${source} and submitted the form`
        : `${pages[0]} from ${source}, then ${pages.slice(1).join(", then ")} on the next page, submitting each page`;
  const left = did.left.length > 0 ? `; no page showed a field for the ${did.left.map((f) => SAID[f]).join(" or ")}${did.off ? ` (${did.off})` : ""}` : "";
  return filled + left;
}
