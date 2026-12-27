// A project's secure input in its browser: something only the person
// may give.
// - `request`: on the page, the node checks it is on the site and the field is there (in the page or one of the
//   site's own frames), then opens the request on the hub. Typed by the person, the session waits for it.
// - `deliver`: the sealed value for a `fill:` sink, from the link: opened here, the session sealed as a login fill
//   seals it (credentials.ts), and typed into the field on that site, once.
// - `fillApproved`: a 1Password field (an Identity, Passport, Driver License or Social Security item's), once the
//   person approved it: claimed on the hub, read with the session's token and typed in the same way.
import { CARD_REPLY } from "../../shared/chat_markers.ts";
import { ToolError } from "../../shared/errors.ts";
import type { SecretDeliver as LinkDeliver, SecretResult } from "../../shared/node_link.ts";
import { fingerprintOf, parseSecretSink } from "../secrets/sink.ts";
import { CardError, docs, FILL_WINDOW_MINUTES, leadSession, notTyped, onDomain, oneLine, WAIT_ON_PERSON_MS } from "./cards.ts";
import { FORM_ACTION, hideField, insertField, movedOn, pageUrl, scrubbed, seal, sentItself, SUBMIT, WATCH } from "./credentials.ts";
import type { BrowserBroker as Broker } from "./broker.ts";
import { hostOf } from "./logins.ts";
import type { Session } from "./session.ts";
import { deliverSignIn } from "./sign_in.ts";

/** `secret_deliver` as the node reads it (../wire.ts). */
export type SecretDeliver = Omit<LinkDeliver, "sink"> & { sink: string };

/** A typed secure input its session waits for: where it fills; a sign-in form's, each field's selector (sign_in.ts),
 * and, once the person gave it while the page couldn't take it, what they gave, held for its agent (`Held`). */
export type Waiting = { requestId: string; domain: string; target: string; label: string; signIn?: SignInTargets; held?: Held };

/** A sign-in form's fields the person gave that weren't typed in: kept on the node, sealed as a filled value is, until
 * `until` (the node's clock, ms) for the agent's next request_sign_in on that site, which fills them with no ask. */
export type Held = { values: Partial<Record<LoginField, string>>; fingerprint: string; until: number };

/** A sign-in form's fields on the page: each one's selector, in fill order. */
export type SignInTargets = Partial<Record<"username" | "password" | "otp", string>>;

/** Where a typed secure input waits: by its browser session and its request, as a session may wait for several. */
export const waitingKey = (session: string, request: string) => `${session}/${request}`;

/** The session's page, or why the value can't go there. */
export async function onSite(session: Session, domain: string): Promise<string | undefined> {
  const host = hostOf((await pageUrl(session)) ?? "") ?? "";
  return onDomain(host, domain) ? undefined : `the page is on ${host || "no website"}, not ${domain}`;
}

/** A field found on the page: its document's CDP session, its browser target and the field's object. */
export type Found = { via: string; inTarget: string; object: string; embedded: boolean };

/** Runs `expression` in a world of the node's own in the page and each of its frames on `domain`, in turn, until one
 * answers an object: that document's answer. */
async function inDocs(session: Session, domain: string | ((url: string) => boolean), expression: string): Promise<Found | undefined> {
  const page = session.page();
  if (!page) return undefined;
  const allowed = (url: string) => {
    if (typeof domain === "function") return domain(url);
    const h = hostOf(url);
    return h !== undefined && onDomain(h, domain);
  };
  for (const doc of await docs(session, page[0], page[1], allowed)) {
    try {
      const world = await session.cdp.call(doc.session, "Page.createIsolatedWorld", { frameId: doc.frame, worldName: "fleetd input" });
      const context = world.executionContextId;
      if (typeof context !== "number") continue;
      const found = await session.cdp.call(doc.session, "Runtime.evaluate", {
        expression: `globalThis.origin !== 'null' && globalThis.origin === location.origin ? (${expression}) : null`,
        contextId: context,
        returnByValue: false,
      });
      const object = (found.result as { objectId?: unknown } | undefined)?.objectId;
      if (typeof object === "string") return { via: doc.session, inTarget: doc.target, object, embedded: doc.embedded };
    } catch {}
  }
  return undefined;
}

/** The field `target` matches in the page or one of its frames on `domain`. */
export const locate = (session: Session, target: string, domain: string | ((url: string) => boolean)): Promise<Found | undefined> =>
  inDocs(session, domain, `document.querySelector(${JSON.stringify(target)})`);

/** A login field's kind, and how to find it on a page when no selector names it: by the standard HTML hints sites give
 * a browser's password manager (autocomplete, type), then by common names. */
export type LoginField = "username" | "password" | "otp";
/** Not a selector: a code's row of one-character boxes, four to eight of them shown (Apple's six), found by its shape,
 * as such boxes carry no hint of their own. Its first box. */
const CODE_ROW_HINT = ":fleetd-code-row";
const notSecret = ':not([type="password" i]):not([type="hidden" i])';
const named = (words: string[], not = notSecret) => words.flatMap((w) => [`input[name*="${w}" i]${not}`, `input[id*="${w}" i]${not}`]);
/** A field the page tells the browser's autofill is a part of an address, a phone number or a card: never a one-time
 * code's, whatever its name holds (`postcode`, `countryCode`, `cc-code`). */
const notElsewhere = ["postal", "address", "country", "tel", "cc-"].map((w) => `:not([autocomplete*="${w}" i])`).join("");
/** What says outright which field it is: the standard HTML hints, and a code's row of boxes. */
const EXPLICIT: Record<LoginField, string[]> = {
  username: [`input[autocomplete~="username" i]${notSecret}`, 'input[type="email" i]', `input[autocomplete~="email" i]${notSecret}`],
  password: ['input[type="password" i][autocomplete~="current-password" i]', 'input[type="password" i]'],
  otp: ['input[autocomplete~="one-time-code" i]', CODE_ROW_HINT],
};
/** A guess from a field's name or id, after every explicit hint in the page and its frames. */
const BY_NAME: Record<LoginField, string[]> = {
  username: named(["user", "email", "login", "identifier"]),
  password: [],
  otp: named(["otp", "code", "token"], notSecret + notElsewhere),
};

/** Whether a person could type in the element: an input or a textarea, not hidden, not disabled, not aria-hidden or
 * inert, with a box on the page. */
const SHOWN = `(el) => {
    if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) return false;
    if (el.matches(':disabled') || el.readOnly || ['hidden','checkbox','radio','submit','button','file','image','reset','color','range'].includes(el.type)) return false;
    if (el.closest('[aria-hidden="true"], [inert], [hidden]')) return false;
    if (el.checkVisibility && !el.checkVisibility({ visibilityProperty: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 1 && r.height >= 1 && r.right + scrollX > 0 && r.bottom + scrollY > 0;
  }`;

/** Finds a login form's fields shown on a page, in one document: for each wanted field its own selector (`selector`)
 * first, then its hints. Only a field a person could type in counts (SHOWN: Google's sign-in keeps a hidden password
 * field on its email page). Every field found
 * sits in one form, the first found's, so a hint never lands in another form on the page (a newsletter's email). An
 * array, a field's element or null at its index. `need`, what the document must show for anything to be found in it:
 * 'selector', a field one of the selectors matches; 'explicit', one a selector or an explicit hint (`explicit`)
 * matches; 'any', nothing more. */
const FIND_FIELDS = `(want, need) => {
  const shown = ${SHOWN};
  const first = (selectors, anchor) => {
    for (const s of selectors) {
      if (s === ${JSON.stringify(CODE_ROW_HINT)}) {
        const row = Array.from(document.querySelectorAll('input')).filter((el) => el.maxLength === 1 && shown(el));
        if (row.length >= 4 && row.length <= 8 && (!anchor || row[0].form === anchor.form)) return row[0];
        continue;
      }
      let all;
      try { all = document.querySelectorAll(s); } catch (e) { continue; }
      for (const el of all) if (shown(el) && (!anchor || el.form === anchor.form)) return el;
    }
    return null;
  };
  const own = want.map((w) => (w.selector ? first([w.selector]) : null));
  let anchor = own.find(Boolean);
  if (need === 'selector' && !anchor) return [];
  if (need === 'explicit' && !anchor && !want.some((w) => first(w.explicit))) return [];
  const found = want.map((w, i) => {
    const el = own[i] || first(w.hints, anchor);
    anchor ||= el;
    return el;
  });
  return found.map((el, i) => found.indexOf(el) === i ? el : null);
}`;

export const locateLogin = (session: Session, target: string, allowed: (url: string) => boolean): Promise<Found | undefined> =>
  inDocs(session, allowed, `(${FIND_FIELDS})(${JSON.stringify([{ selector: target, explicit: [], hints: [] }])}, 'selector')[0]`);

/** Which of `want` the page shows now, in the page or the first of its frames on `domain` that shows any: each field
 * found, by its kind. `hints`: whether a field with no selector, or whose selector matches nothing shown, is looked
 * for by its hints. The page and its frames are gone through up to three times, for the first document that shows a
 * field by a selector, then by an explicit hint, then by a name: a code's own field in a frame is found before a
 * postcode field in the page around it. */
export async function findFields(
  session: Session,
  domain: string,
  want: { field: LoginField; selector?: string }[],
  hints = true,
): Promise<Partial<Record<LoginField, Found>>> {
  const asked = want.map((w) => ({ selector: w.selector ?? "", explicit: hints ? EXPLICIT[w.field] : [], hints: hints ? [...EXPLICIT[w.field], ...BY_NAME[w.field]] : [] }));
  // The document checks its own address too: the frame tree can still name the page a navigation is leaving.
  const site = JSON.stringify(domain.toLowerCase());
  const search = (need: "selector" | "explicit" | "any") => inDocs(
    session,
    domain,
    `(() => { const h = location.hostname.toLowerCase(); if (h !== ${site} && !h.endsWith('.' + ${site})) return null; const out = (${FIND_FIELDS})(${JSON.stringify(asked)}, '${need}'); return out.some(Boolean) ? out : null; })()`,
  );
  let array: Found | undefined;
  for (const need of [...(asked.some((w) => w.selector) ? (["selector"] as const) : []), ...(hints ? (["explicit", "any"] as const) : [])]) {
    array = await search(need);
    if (array) break;
  }
  if (!array) return {};
  const got: Partial<Record<LoginField, Found>> = {};
  try {
    const props = await session.cdp.call(array.via, "Runtime.getProperties", { objectId: array.object, ownProperties: true });
    for (const p of (props.result ?? []) as { name?: unknown; value?: { objectId?: unknown } }[]) {
      const i = Number(p.name);
      const object = p.value?.objectId;
      if (Number.isInteger(i) && want[i] && typeof object === "string") got[want[i]!.field] = { ...array, object };
    }
  } catch {}
  return got;
}

/** What the node reads of the field before it types: whether it takes text, how much of it, and its document's
 * address. */
const FIELD =
  "function() { const tag = this.tagName.toLowerCase(); const type = (this.type || '').toLowerCase(); const field = tag === 'textarea' || (tag === 'input' && !['hidden','checkbox','radio','submit','button','file','image','reset','color','range'].includes(type)); return { field, maxLength: this.maxLength, url: this.ownerDocument.location.href }; }";

/** The row of boxes a code of `length` characters goes in, a box of which is `this`: the shown inputs of its form (of
 * its document, in no form) that take as many characters as it does, from this box on, or from the row's first when
 * too few follow it; null when the row is too short for the code. */
const CODE_ROW = `function(length) {
  const shown = ${SHOWN};
  const size = this.maxLength;
  if (!(size > 0)) return null;
  const row = Array.from(Element.prototype.querySelectorAll.call(this.form ?? this.ownerDocument.documentElement, 'input')).filter((el) => el.maxLength === size && shown(el));
  const need = Math.ceil(length / size);
  const at = row.indexOf(this);
  const from = at >= 0 && row.length - at >= need ? at : 0;
  return row.length - from >= need ? row.slice(from, from + need) : null;
}`;

/** A code's row of boxes on the page (CODE_ROW), each as a field found; undefined when the page shows none for it. */
async function codeRow(session: Session, found: Found, length: number): Promise<Found[] | undefined> {
  try {
    const row = await session.cdp.call(found.via, "Runtime.callFunctionOn", { objectId: found.object, functionDeclaration: CODE_ROW, arguments: [{ value: length }], returnByValue: false });
    const array = (row.result as { objectId?: unknown } | undefined)?.objectId;
    if (typeof array !== "string") return undefined;
    const props = await session.cdp.call(found.via, "Runtime.getProperties", { objectId: array, ownProperties: true });
    const boxes: Found[] = [];
    for (const p of (props.result ?? []) as { name?: unknown; value?: { objectId?: unknown } }[]) {
      const i = Number(p.name);
      if (Number.isInteger(i) && typeof p.value?.objectId === "string") boxes[i] = { ...found, object: p.value.objectId };
    }
    return boxes.length > 0 && !boxes.includes(undefined as never) ? boxes : undefined;
  } catch {
    return undefined;
  }
}

/** Types `value` into the field `target` matches on `domain` (the page or one of its frames), over the node's own
 * connection, hidden as it is typed, then submits its form when `submit` (only to `domain`; Enter when it has none).
 * The session must be sealed first. */
export async function typeInto(session: Session, target: string, domain: string, value: string, submit = false): Promise<void> {
  const found = await locate(session, target, domain);
  if (!found) throw notTyped(`no field on the page matches ${target}`);
  await typeAt(session, found, target, domain, value, submit);
}

/**
 * `typeInto` a field found already; `target` names it in an error. `code`: the value is a one-time code, which a page
 * may take in a row of short boxes instead of one field (Apple's six one-digit boxes). A code longer than its field
 * takes goes in without the spaces and hyphens it was sent with, and then a box at a time along the row, each box
 * masked and typed as a field is, so the page's own script sees every digit arrive and moves on as it does for a
 * person. A row in no form is never sent by a blind Enter: such pages send the code themselves on its last digit, and
 * a second send would spend it.
 */
export async function typeAt(session: Session, found: Found, target: string, domain: string, value: string, submit = false, code = false): Promise<void> {
  const { via, inTarget } = found;
  const onBox = (box: Found) => (fn: string) => session.cdp.call(via, "Runtime.callFunctionOn", { objectId: box.object, functionDeclaration: fn, returnByValue: true });
  const on = onBox(found);
  let about: { field?: unknown; maxLength?: unknown; url?: unknown };
  try {
    about = ((await on(FIELD)).result as { value?: typeof about } | undefined)?.value ?? {};
  } catch (e) {
    throw notTyped((e as Error).message);
  }
  if (about.field !== true) throw notTyped(`${target} is not a text field`);
  const url = typeof about.url === "string" ? about.url : "";
  const host = hostOf(url);
  if (host === undefined || !onDomain(host, domain)) throw notTyped(`${target} is in a frame off ${domain}`);
  let parts: { box: Found; text: string }[] = [{ box: found, text: value }];
  const size = typeof about.maxLength === "number" ? about.maxLength : -1;
  if (code && size > 0 && value.length > size) {
    const bare = value.replace(/[\s-]/gu, "");
    if (bare.length <= size) parts = [{ box: found, text: bare }];
    else {
      const row = await codeRow(session, found, bare.length);
      if (!row) throw notTyped(`${target} takes ${size} of the code's ${bare.length} characters, and the page shows no row of boxes for the rest`);
      parts = row.map((box, i) => ({ box, text: bare.slice(i * size, (i + 1) * size) }));
    }
  }
  try {
    // From here the driver may read or write none of them: a box holds a digit of the code.
    for (const { box } of parts) {
      const described = await session.cdp.call(via, "DOM.describeNode", { objectId: box.object });
      const backend = (described.node as { backendNodeId?: unknown } | undefined)?.backendNodeId;
      if (typeof backend !== "number") throw new Error("the browser could not identify the field");
      session.filledField(inTarget, host, backend);
    }
    await hideField(on);
    if (submit) await on(WATCH);
  } catch (e) {
    throw notTyped((e as Error).message);
  }
  // The one copy of the value the node makes for the page.
  let last = false;
  try {
    for (const [i, { box, text }] of parts.entries()) {
      if (i > 0) await hideField(onBox(box));
      last = i === parts.length - 1;
      await insertField(session, box, text);
    }
  } catch (e) {
    // The page took the code and left as its last box filled: it has it. A row the page drew again before its last
    // box has only a part of it, which is no code: not typed in, for the caller to keep.
    if (submit && parts.length > 1 && last && (await movedOn(session, on))) return;
    throw new CardError(last || parts.length === 1 ? (e as Error).message : `the page changed its row of boxes before the whole code was in (${(e as Error).message})`, true);
  }
  if (!submit) return;
  // A page that sends its form by itself once the value is in (GitHub's code field, on its sixth digit) has it: the
  // node never presses submit on a page already on its way out, which would send the code a second time.
  if (await sentItself(session, on)) return;
  try {
    const action = String(((await on(FORM_ACTION)).result as { value?: unknown } | undefined)?.value ?? "");
    const to = hostOf(action);
    if (action && (to === undefined || !onDomain(to, domain))) throw new CardError(`its form sends to ${to ?? "another address"}, not to ${domain}`, true);
    const sent = ((await on(SUBMIT)).result as { value?: unknown } | undefined)?.value === true;
    if (!sent && parts.length === 1) {
      for (const type of ["keyDown", "keyUp"]) {
        await session.cdp.call(via, "Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, ...(type === "keyDown" ? { text: "\r" } : {}) });
      }
    }
  } catch (e) {
    if (e instanceof CardError) throw e;
    // The page moved on as it was submitted: the value went with it.
    if (await movedOn(session, on)) return;
    throw new CardError((e as Error).message, true);
  }
}

/** An agent's `request_secure_input`. */
export async function request(broker: Broker, thread: string, call: Record<string, unknown>): Promise<{ requestId: string; message: string }> {
  const session = leadSession(broker, thread);
  const domain = String((call.site as { domain?: unknown } | undefined)?.domain ?? "");
  const off = await onSite(session, domain);
  if (off) throw new ToolError("forbidden", `Not asked: ${off}.`, "open the page with the field first, then ask with its own domain");
  const target = String(call.target ?? "");
  if (!(await locate(session, target, domain))) {
    throw new ToolError("invalid", `No field on the page matches ${target}.`, "check the selector with agent-browser snapshot -i, then ask again");
  }
  const typed = call.ref === undefined || call.ref === null;
  const label = String(call.label ?? "");
  const args = { site: domain, label, target };
  const { op: _op, ...input } = call;
  const opened = await broker.inTurn(session, "secure_input_open", { sessionId: session.id, input });
  const id = String(opened.requestId ?? "");
  if (typed) broker.waiting.set(waitingKey(session.id, id), { requestId: id, domain, target, label });
  const filledNow = opened.state === "approved";
  if (!filledNow) session.holdForAnswer(WAIT_ON_PERSON_MS);
  session.stepAt("request_secure_input", args, true, undefined, 0);
  const message = filledNow
    ? // A hub from D310 on fills a 1Password field with no ask.
      `Ready to fill ${label} from 1Password (${id}): call secure_input_fill with requestId ${id} now, within ${FILL_WINDOW_MINUTES} minutes.`
    : typed
      ? `Asked the person to type ${label} (${id}) in a sealed field. Stay on this page and end your turn: once they do, fleetd types it into ${target} and you are woken. You never see it; don't ask for it in the chat.`
      : `Asked the person to approve filling ${label} from 1Password (${id}). Stay on this page and end your turn. Approved, call secure_input_fill with requestId ${id} within ${FILL_WINDOW_MINUTES} minutes.`;
  return { requestId: id, message: filledNow ? message : `${message} ${CARD_REPLY}` };
}

/** The sealed value of a `fill:` sink, from the hub: typed into its session's waiting field, once. */
export async function deliver(
  broker: Broker,
  frame: SecretDeliver,
  boxKey: { open(sealed: Uint8Array): Uint8Array | null } | undefined,
  machine: string,
): Promise<SecretResult> {
  const fail = (error: string): SecretResult => ({ id: frame.id, error: [...error].slice(0, 500).join("") });
  const sink = parseSecretSink(frame.sink);
  if (!sink || sink.kind !== "fill") return fail("the sink does not parse");
  if (sink.machineId !== machine) return fail(`the sink is on ${sink.machineId}, not on ${machine}`);
  if (!boxKey) return fail("this node takes no secrets: it has no box key");
  const session = broker.byId(sink.path);
  if (!session) return fail("that browser session has ended: ask the lead to open the page and ask again");
  const requestId = (frame as { requestId?: unknown }).requestId;
  if (typeof requestId !== "string") return fail("the workspace didn't say which secure input this is: update fleetd on the workspace's machine");
  const key = waitingKey(sink.path, requestId);
  const waiting = broker.waiting.get(key);
  if (!waiting) return fail(`nothing waits for ${requestId} in that browser session: it was filled already`);
  if (waiting.signIn) return deliverSignIn(broker, frame, boxKey, session, key, waiting);
  broker.waiting.delete(key);
  const giveBack = () => broker.waiting.set(key, waiting);
  const plain = boxKey.open(Buffer.from(frame.sealed, "base64"));
  if (!plain) {
    giveBack();
    return fail("the value was not sealed to this machine's current box key: seal it again");
  }
  let value: string;
  try {
    value = new TextDecoder("utf-8", { fatal: true }).decode(plain);
  } catch {
    plain.fill(0);
    giveBack();
    return fail("the value is not text");
  }
  const fingerprint = fingerprintOf(plain);
  plain.fill(0);
  const off = await onSite(session, waiting.domain);
  if (off) {
    giveBack();
    return fail(`not filled: ${off}; enter it again once the lead is back on that page`);
  }
  seal(broker, session, `${waiting.requestId} ${waiting.label}`, value);
  const started = performance.now();
  try {
    await typeInto(session, waiting.target, waiting.domain, value);
  } catch (e) {
    const error = e instanceof CardError ? e : notTyped((e as Error).message);
    if (!error.typed) {
      session.credentialsFilled -= 1;
      giveBack();
    }
    session.hold(undefined);
    broker.filledMeta(session);
    return fail(`not filled: ${session.scrub().text(error.message)}`);
  }
  session.hold(undefined);
  broker.filledMeta(session);
  // The page as the person's value left it, in the DOM trace (scrubbed of it).
  session.queueCapture(
    session.stepAt(
      "secure_input",
      { requestId: waiting.requestId, target: waiting.target },
      true,
      `Filled ${waiting.label} from the person`,
      Math.round(performance.now() - started),
    ),
  );
  return { id: frame.id, fingerprint };
}

/** An agent's `secure_input_fill`: an approved 1Password field, typed into the page. */
export async function fillApproved(broker: Broker, thread: string, call: Record<string, unknown>): Promise<{ message: string }> {
  const started = performance.now();
  const session = leadSession(broker, thread);
  const id = String(call.requestId ?? "");
  const args = { requestId: id };
  const failed = (error: ToolError) => {
    const out = scrubbed(session, error);
    session.stepAt("secure_input_fill", args, false, out.message, Math.round(performance.now() - started));
    return out;
  };
  let claimed: Record<string, unknown>;
  try {
    claimed = await broker.inTurn(session, "secure_input_claim", { requestId: id, sessionId: session.id });
  } catch (e) {
    throw failed(e instanceof ToolError ? e : new ToolError("failed", (e as Error).message));
  }
  const domain = String(claimed.domain ?? "");
  const target = String(claimed.target ?? "");
  const reference = String(claimed.ref ?? "");
  let error: CardError | undefined;
  try {
    const off = await onSite(session, domain);
    if (off) throw notTyped(off);
    let vault;
    try {
      vault = broker.vault(session);
    } catch (e) {
      throw notTyped((e as Error).message.replace(/\.+$/, ""));
    }
    if (!vault.vault.identity) throw notTyped(`${reference} was not read: ${reference} can't be read as an identity here`);
    const read = await vault.vault.identity(reference).catch((e: Error) => {
      throw notTyped(`${reference} was not read: ${e.message.replace(/\.+$/, "")}`);
    });
    seal(broker, session, reference, read.value);
    try {
      await typeInto(session, target, domain, read.value);
    } catch (e) {
      if (e instanceof CardError && !e.typed) session.credentialsFilled -= 1;
      throw e;
    }
  } catch (e) {
    error = e instanceof CardError ? e : notTyped((e as Error).message);
  }
  try {
    await broker.inTurn(session, "secure_input_filled", {
      requestId: id,
      ok: !error,
      typed: !error || error.typed,
      message: oneLine(session.scrub().text(error ? error.message : `filled ${target}`)),
    });
  } catch (e) {
    console.warn(`browser ${session.id}: secure input ${id}'s fill was not reported: ${(e as Error).message}`);
  }
  session.hold(undefined);
  broker.filledMeta(session);
  if (error) {
    throw failed(
      new ToolError(
        "invalid",
        `${target} was not filled: ${error.message}.`,
        error.typed ? "part of it may be in the page: tell the person" : "nothing was typed: open that page and call secure_input_fill again within the window",
      ),
    );
  }
  const message = `Filled ${target} from 1Password; this browser session now refuses reading it back. Carry on with the page.`;
  // The page as the fill left it, in the DOM trace (scrubbed of the value).
  session.queueCapture(session.stepAt("secure_input_fill", args, true, message, Math.round(performance.now() - started)));
  return { message: session.scrub().text(message) };
}
