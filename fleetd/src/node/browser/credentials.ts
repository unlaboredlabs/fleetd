// Credential sessions: everything about filling logins lives here,
// behind the seams the rest of the broker calls.
// - `fillCredential`: the broker's entry point for an agent's `fill_credential`.
// - `outgoing`: the proxy passes each message for the driver through it (by way of the session's `outgoing`).
// - `filledFieldRefusal`: the proxy asks it, for each of the driver's DOM writes, whether it is to a field filled here.
// What a sealed session refuses outright is guard.ts's: an allowlist of what agent-browser sends, narrower once sealed.
//
// A fill takes a vault login's field from the hub, sealed to this node for the page it's on (vault.ts), or reads a
// 1Password reference with the session's vault (onepassword.ts: the project's OP_SERVICE_ACCOUNT_TOKEN, else its
// person's, a cache per session, backoff on rate limits; for one release, and only for a reference the vault doesn't
// hold yet). It checks that the page and the field's form are on the item's own website, seals the session (its
// scrubber learns the value, agent-browser's policy file denies its reads, and the proxy runs only agent-browser's own
// script shapes), then types the value over the node's own connection and submits, in one step (`fill`). The value
// never passes the proxy, and every answer to the driver is scrubbed of it.
import { ToolError } from "../../shared/errors.ts";
import type { BrowserBroker as Broker } from "./broker.ts";
import { scrubCookies } from "./guard.ts";
import { Cache, CredError, type Credential, hostOf, isOtp, originAllowed, overHttps, TOKEN_ENV, type Vault, type VaultFor } from "./logins.ts";
import { PAUSED, type Session } from "./session.ts";
import { type Found, locate, locateLogin } from "./secure_input.ts";
import { maskName, notInVault, onSites, vaultFill, vaultFilled } from "./vault.ts";
import { isHostKey } from "../secrets/sink.ts";

/** A session's vault, made with the token at its first fill, and what it resolved. */
export type SessionVault = { vault: Vault; cache: Cache };

/** The broker's side of 1Password: how a session's vault is made, and each live session's vault and cache. */
export class Credentials {
  vaultFor: VaultFor;
  /** By browser session id (or `remote:<thread>`): its vault and cache. */
  private readonly sessions = new Map<string, SessionVault>();
  /** By agent session: every value filled into its browsers, until its claude exits. */
  private readonly filledBy = new Map<string, [string, string][]>();

  constructor(vaultFor: VaultFor) {
    this.vaultFor = vaultFor;
  }

  filled(thread: string, reference: string, value: string): void {
    let values = this.filledBy.get(thread);
    if (!values) this.filledBy.set(thread, (values = []));
    if (!values.some(([, v]) => v === value)) values.push([reference, value]);
  }

  /** The values filled into the agent session's browsers, when there are more than `known`: masked in what it reports. */
  filledSince(thread: string, known: number): [string, string][] | undefined {
    const values = this.filledBy.get(thread);
    return values && values.length > known ? [...values] : undefined;
  }

  /** The agent session's claude exited: what it filled is let go. */
  ended(thread: string): void {
    this.filledBy.delete(thread);
  }

  /** A session ended: its vault (the helper process with the token) and cache go. */
  forget(id: string): void {
    this.sessions.get(id)?.vault.close?.();
    this.sessions.delete(id);
  }

  /** A vault kept under `id`, with the token from `secrets` (agent session's). */
  vaultBy(id: string, secrets: () => [string, string][]): SessionVault {
    const kept = this.sessions.get(id);
    if (kept) return kept;
    let all: [string, string][];
    try {
      all = secrets();
    } catch (e) {
      throw new ToolError(
        "failed",
        `The node could not read this session's secrets for its 1Password token (${(e as Error).message}).`,
        "try again; if it keeps failing, check the node's log",
      );
    }
    const token = all.find(([name]) => name === TOKEN_ENV)?.[1];
    if (!token?.trim()) {
      throw new ToolError(
        "failed",
        `There is no 1Password service account token for this work (${TOKEN_ENV}).`,
        "ask your lead: the person whose order this is saves a service account token that can read the item's vault in the app's Settings › Account › 1Password, or a person enters one with request_secret as a bot or order variable",
      );
    }
    const vault = { vault: this.vaultFor(token), cache: new Cache() };
    this.sessions.set(id, vault);
    return vault;
  }
}

/** The vault key of an agent session whose browser runs on another machine. */
export const remoteVault = (thread: string) => `remote:${thread}`;

export function unread(reference: string, e: unknown): ToolError {
  const error = e instanceof CredError ? e : new CredError((e as Error).message);
  const fix = error.rateLimited
    ? "try again in a few minutes, once; don't retry in a loop: every machine shares the token's quota"
    : "check the reference (1Password's Copy Secret Reference gives it) and that the service account can read its vault; else ask your lead";
  return new ToolError("failed", `${reference} was not read: ${error.message.replace(/\.+$/, "")}.`, fix);
}

/** An error with every value the session knows scrubbed from it. */
export function scrubbed(session: Session, error: ToolError): ToolError {
  const scrub = session.scrub();
  return new ToolError(error.code, scrub.text(error.message), error.fix === undefined ? undefined : scrub.text(error.fix));
}

/** The fill_credential call's fields, as agent-mcp sends them: a vault login's `item` and `field`, or a 1Password
 * `ref`. */
export type FillCredentialCall = { op?: string; name?: unknown; item?: unknown; field?: unknown; ref?: unknown; target?: unknown; submit?: unknown };

const LOGIN_FIELDS = ["username", "password", "otp"] as const;
type LoginField = (typeof LOGIN_FIELDS)[number];

/** The vault field an `op://` reference names, for its one-release alias: its last segment, or a one-time code. */
export function refField(reference: string): LoginField | undefined {
  if (isOtp(reference)) return "otp";
  const last = reference.split("?")[0]!.split("/").at(-1)?.toLowerCase();
  return last === "username" || last === "password" ? last : undefined;
}

/** What a fill types and where it may: the value, the sites it fills on, how it's masked and named, and the vault's
 * audit row when it came from the vault. */
type Source = { value: string; allowed: (url: string) => boolean; sites: string[]; mask: string; said: string; otp: boolean; auditId?: number };

/**
 * An agent's `fill_credential` in its live session: a vault login's field (`item`, `field`), sealed to this node by the
 * hub for this page; or a 1Password reference (`ref`), which for one release fills the vault item imported from it and
 * else reads 1Password, with the value the agent's machine read (`given`) for a session hosted here, or else read here.
 * Either way only into the item's own sites, and sealed from the driver's reads after it.
 */
export async function fillCredential(broker: Broker, thread: string, call: FillCredentialCall, given?: Credential, found?: Found): Promise<{ message: string }> {
  const started = performance.now();
  const variable = call.op === "fill_variable";
  const op = variable ? "fill_variable" : "fill_credential";
  const reference = !variable && typeof call.ref === "string" ? call.ref : "";
  const named = variable ? call.name : call.item;
  const item = typeof named === "string" && named ? named : undefined;
  const field = typeof call.field === "string" ? call.field : undefined;
  const target = String(call.target ?? "");
  const submit = !variable && call.submit !== false;
  const session = broker.live(thread);
  if (!session) throw broker.endedRefusal(thread) ?? new ToolError("not_found", "No browser session is open.", "start one with session_start, open the site's login page, then fill");
  if (session.control() === "human") throw new ToolError("invalid", PAUSED, "fill once they hand it back");
  const args = variable ? { name: item, target } : item !== undefined ? { item, field, target, submit } : { ref: reference, target, submit };
  const failed = (error: ToolError) => {
    const out = scrubbed(session, error);
    session.stepAt(op, args, false, out.message, Math.round(performance.now() - started));
    return out;
  };
  if (variable) {
    if (!item || !target || call.submit !== undefined) throw failed(new ToolError("invalid", "Give only a vault variable name and a CSS selector. Click Save separately."));
  } else if (item !== undefined || field !== undefined) {
    if (item === undefined || !LOGIN_FIELDS.includes(field as LoginField) || reference) {
      throw failed(new ToolError("invalid", "Give item and field (username, password or otp), or ref.", "list the logins this session may use with vault_items"));
    }
  } else if (!reference) {
    throw failed(new ToolError("invalid", "Give item and field (username, password or otp), or ref.", "list the logins this session may use with vault_items"));
  }
  const page = (await pageUrl(session)) ?? "";
  let source: Source | undefined;
  const vaultField = variable ? "value" : item !== undefined ? (field as LoginField) : refField(reference);
  if (!given && vaultField !== undefined) {
    try {
      const origin = URL.parse(page)?.origin;
      const got = await vaultFill(broker, session, { ...(item !== undefined ? { item } : { ref: reference }), field: vaultField, page: variable ? origin ?? "" : page });
      const sites = variable ? [hostOf(page) ?? ""] : got.plain.sites;
      source = {
        value: got.plain.value ?? "",
        allowed: variable ? (url) => overHttps(url) && URL.parse(url)?.origin === origin : (url) => onSites(url, sites),
        sites,
        mask: maskName(got.label, vaultField),
        said: variable ? `vault variable ${got.label}` : `the vault's ${got.label} (${vaultField === "otp" ? "a one-time code" : vaultField})`,
        otp: vaultField === "otp",
        auditId: got.auditId,
      };
    } catch (e) {
      // For one release a reference not yet imported reads 1Password, on the machine holding the token: here, or the
      // agent's own for a session hosted here (it asks again with the value sealed, session_route).
      if (item !== undefined || !notInVault(e) || isHostKey(thread)) throw failed(e instanceof ToolError ? e : new ToolError("failed", (e as Error).message));
    }
  }
  if (!source) {
    let credential: Credential;
    if (given) credential = given;
    else {
      let vault: SessionVault;
      try {
        vault = broker.vault(session);
      } catch (e) {
        throw failed(e as ToolError);
      }
      try {
        credential = await vault.cache.get(vault.vault, reference);
      } catch (e) {
        throw failed(unread(reference, e));
      }
    }
    const urls = credential.urls;
    source = {
      value: credential.value,
      allowed: (url) => originAllowed(url, urls),
      sites: urls.map(hostOf).filter((h): h is string => h !== undefined),
      mask: reference,
      said: reference,
      otp: isOtp(reference),
    };
  }
  const report = (ok: boolean, typed: boolean, said: string) =>
    source.auditId === undefined ? Promise.resolve() : vaultFilled(broker, session, source.auditId, ok, typed, said);
  if (source.sites.length === 0) {
    await report(false, false, "the item has no website");
    throw failed(
      new ToolError(
        "forbidden",
        source.auditId === undefined
          ? `The 1Password item of ${reference} has no website, so it fills nowhere.`
          : `${source.said} has no website, so it fills nowhere.`,
        source.auditId === undefined
          ? "ask your lead: a person must add the login page's address to the item in 1Password"
          : "ask your lead: a person must add the login page's site to the item in Settings › Vault",
      ),
    );
  }
  // A page with no website at all is refused below, as off the item's sites.
  if (hostOf(page) !== undefined && !overHttps(page)) {
    await report(false, false, `refused: the page isn't https (${schemeOf(page)})`);
    throw failed(new ToolError("forbidden", `This page isn't https (${schemeOf(page)}): fleetd fills only over https.`, "open the site over https, then fill"));
  }
  if (!source.allowed(page)) {
    await report(false, false, `refused: the page is on ${hostOf(page) ?? "no website"}`);
    throw failed(
      new ToolError(
        "forbidden",
        `${source.said} is for ${source.sites.join(", ")}; this page is on ${hostOf(page) ?? "no website"}.`,
        "open the item's own login page first, then fill",
      ),
    );
  }
  if (!source.value) {
    await report(false, false, "the item holds no value for that field");
    throw failed(new ToolError("failed", `${source.said} holds no value.`, "ask your lead: a person must add it in Settings › Vault"));
  }
  // Sealed before the value is anywhere near the page: from here every answer to the driver is scrubbed of it, and its
  // reads are refused.
  seal(broker, session, source.mask, source.value);
  try {
    await fill(session, target, source.value, submit, source.allowed, found, variable);
  } catch (e) {
    const error = e as FillError;
    if (!error.typed) session.credentialsFilled -= 1;
    await report(false, error.typed, `${target} was not filled: ${error.message}`);
    throw failed(
      new ToolError(
        "invalid",
        `${target} was not filled: ${error.message}.`,
        variable ? "check the selector with agent-browser snapshot -i; fill a text field on the current site" : "check the selector with agent-browser snapshot -i; fill a text or password field of the item's own login form",
      ),
    );
  }
  await report(true, true, `filled ${target}${submit ? " and submitted its form" : ""}`);
  const message = `Filled ${target} from ${source.said}${source.otp && source.auditId === undefined ? " (a one-time code)" : ""}${submit ? " and submitted its form" : ""}. This browser session now refuses reading filled values back (agent-browser eval and get value among them) and runs only agent-browser's own scripts; snapshots, clicks, typing and scrolling work as before.`;
  // The page as the fill left it, in the DOM trace; the agent's next command records the one its submit loads.
  session.queueCapture(session.stepAt(op, args, true, message, Math.round(performance.now() - started)));
  broker.filledMeta(session);
  void broker.report(session, "live");
  return { message: session.scrub().text(message) };
}

/** Seals the session against reading `value` back: scrubbed from all the driver and the agent's transcript see, its
 * reads refused (guard.ts's sealed list, agent-browser's policy). */
export function seal(broker: Broker, session: Session, name: string, value: string): void {
  session.addSecret(name, value);
  broker.credentials.filled(session.threadId, name, value);
  session.credentialsFilled += 1;
  // The vault read may have outlived this browser, even into another one on the same thread.
  if (broker.live(session.threadId) !== session) return;
  broker.sealRtc?.(session);
  // The agent's machine needs the sealed policy too, including for fills delivered outside a tool call.
  if (isHostKey(session.threadId) && session.credentialsFilled === 1) void broker.report(session, "live");
  void broker.policy(session.threadId, true).catch((e: Error) => console.warn(`browser ${session.id}: agent-browser's sealed policy not written: ${e.message}`));
}

/** The page the session follows, as its target says. */
export async function pageUrl(session: Session): Promise<string | undefined> {
  const page = session.page();
  if (!page) return undefined;
  try {
    const info = await session.cdp.call(undefined, "Target.getTargetInfo", { targetId: page[0] });
    const url = (info.targetInfo as { url?: unknown } | undefined)?.url;
    return typeof url === "string" ? url : undefined;
  } catch {
    return undefined;
  }
}

/** Why a fill failed, and whether any of the value may have reached the page by then. */
export class FillError extends Error {
  constructor(
    message: string,
    readonly typed: boolean,
  ) {
    super(message);
  }
}

/** A field's form as the browser itself sees it, read through HTMLFormElement's own getters: a page's element named
 * `action`, `elements` or `submit` shadows the form's property of that name (Google's Next button is
 * `<button name="action">`, so `form.action` is that button). Sets `f` (the form or null), `button` (its default
 * button, the one Enter presses) and `sendsTo` (the address it submits to; '' with no form). */
const FORM_OF =
  "const f = this.form; const own = (o, proto, key) => Object.getOwnPropertyDescriptor(proto, key).get.call(o); const button = f ? Array.from(own(f, HTMLFormElement.prototype, 'elements')).find((e) => (e instanceof HTMLButtonElement || e instanceof HTMLInputElement) && (e.type === 'submit' || e.type === 'image')) : undefined; const sendsTo = !f ? '' : button && button.hasAttribute('formaction') ? own(button, button instanceof HTMLButtonElement ? HTMLButtonElement.prototype : HTMLInputElement.prototype, 'formAction') : own(f, HTMLFormElement.prototype, 'action');";

/** The address the field's form submits to ('' when it is in no form). */
export const FORM_ACTION = `function() { ${FORM_OF} return sendsTo; }`;

/** Submits the field's form as Enter would: its default button clicked, so the page's own handlers run (else
 * requestSubmit); false when the field is in no form (the caller presses Enter). */
export const SUBMIT = `function() { ${FORM_OF} if (!f) return false; if (button && !button.disabled) HTMLElement.prototype.click.call(button); else HTMLFormElement.prototype.requestSubmit.call(f); return true; }`;

/** What the node reads of the field before it types: whether it takes text, its type, its document's address and its
 * form's. */
const FIELD = `function() {
  const tag = this.tagName.toLowerCase();
  const type = (this.type || '').toLowerCase();
  const field = tag === 'textarea' || (tag === 'input' && !['hidden','checkbox','radio','submit','button','file','image','reset','color','range'].includes(type));
  ${FORM_OF}
  const locators = [];
  if (this.id) locators.push('#' + CSS.escape(this.id));
  if (this.name) locators.push(tag + '[name=' + CSS.escape(this.name) + ']');
  else {
    let path = '';
    for (let node = this; node.parentElement; node = node.parentElement) {
      const index = Array.prototype.indexOf.call(node.parentElement.children, node) + 1;
      path = node.localName + ':nth-child(' + index + ')' + (path ? ' > ' + path : '');
    }
    if (path) locators.push(path);
  }
  return { field, locators, maxLength: this.maxLength, url: this.ownerDocument.location.href, action: sendsTo };
}`;

const MASK_FIELD = `function() {
    if (this.__fleetdMask) return;
    const mask = () => {
      observer.disconnect();
      this.setAttribute('data-fleetd-filled', '');
      for (const [name, value] of Object.entries({
        transition: 'none', animation: 'none', '-webkit-text-security': 'disc', filter: 'blur(6px)',
        '-webkit-text-fill-color': 'transparent', 'text-shadow': 'none', 'caret-color': 'transparent'
      })) this.style.setProperty(name, value, 'important');
      observer.observe(this, { attributeFilter: ['style', 'data-fleetd-filled'] });
    };
    const observer = this.__fleetdMask = new MutationObserver(mask);
    mask();
}`;

const keepMasked = (target: string, url: string) => `(() => {
  if (location.origin !== ${JSON.stringify(new URL(url).origin)}) return;
  const selector = ${JSON.stringify(target)};
  const watched = globalThis.__fleetdSelectors ??= new Set();
  if (watched.has(selector)) return;
  watched.add(selector);
  const mask = ${MASK_FIELD};
  const refresh = () => {
    for (const field of document.querySelectorAll(selector)) {
      if (field.matches('input,textarea')) mask.call(field);
    }
  };
  new MutationObserver(refresh).observe(document, { subtree: true, childList: true, attributeFilter: ['id','name','class'] });
  refresh();
})();`;

export async function hideField(on: (fn: string) => Promise<Record<string, unknown>>, keep = ""): Promise<void> {
  const hidden = await on(`function() {
    (${MASK_FIELD}).call(this);
    ${keep}
    if (this instanceof HTMLSelectElement) return true;
    this.focus();
    try { this.select(); } catch {}
    return this.isConnected && this.ownerDocument.activeElement === this;
  }`);
  if ((hidden.result as { value?: unknown })?.value !== true) throw new Error("the browser could not mask and focus the field");
}

export async function insertField(session: Session, found: Found, value: string, locators?: string[]): Promise<void> {
  if (!found.embedded && !locators) {
    await session.cdp.call(found.via, "Input.insertText", { text: value });
    return;
  }
  const answer = await session.cdp.call(found.via, "Runtime.callFunctionOn", {
    objectId: found.object,
    functionDeclaration: `async function(text, locators) {
      if (!this.isConnected || this.ownerDocument !== document || this.disabled || this.readOnly) return false;
      if (this.maxLength >= 0 && text.length > this.maxLength) return false;
      this.value = text;
      if (this.value !== text) return false;
      this.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text }));
      this.dispatchEvent(new Event('change', { bubbles: true }));
      if (!locators) return !this.isConnected || this.value === text;
      await Promise.resolve();
      if (this.isConnected) return this.value === text;
      return locators.some(selector => {
        const replacements = document.querySelectorAll(selector);
        return replacements.length === 1 && replacements[0].value === text;
      });
    }`,
    arguments: [{ value }, { value: locators ?? null }],
    awaitPromise: true,
    returnByValue: true,
  });
  if ((answer.result as { value?: unknown })?.value !== true) throw new Error("the frame no longer accepts text in this field");
}

/** How long, after typing a value it then submits, the node gives the page's own script to send its form first. */
const AUTO_SUBMIT_MS = 250;

/** Set on the field just before a value it submits goes in: notes the page submitting a form, navigating or leaving
 * from then on (a code field that sends its form on its last digit, as GitHub's does). */
export const WATCH = `function() {
  const w = globalThis;
  if (w.__fleetdMoved === undefined) {
    const moved = () => { w.__fleetdMoved = true; };
    addEventListener('submit', moved, true);
    addEventListener('pagehide', moved, true);
    if (w.navigation) w.navigation.addEventListener('navigate', moved);
  }
  w.__fleetdMoved = false;
}`;
const MOVED = "function() { return !this.isConnected || globalThis.__fleetdMoved === true; }";

/** Whether the field's page moved on by itself since WATCH: it submitted a form or navigated, the field left the page,
 * or its document is gone while the browser still answers for the page. `on` calls a function on the field. */
export async function movedOn(session: Session, on: (fn: string) => Promise<Record<string, unknown>>): Promise<boolean> {
  try {
    return ((await on(MOVED)).result as { value?: unknown } | undefined)?.value === true;
  } catch {
    return (await pageUrl(session)) !== undefined;
  }
}

/** Whether the page sent the value itself once it was typed, at once or within AUTO_SUBMIT_MS: then the node never
 * presses submit on a page already on its way out, which would send the value a second time. */
export async function sentItself(session: Session, on: (fn: string) => Promise<Record<string, unknown>>): Promise<boolean> {
  if (await movedOn(session, on)) return true;
  await Bun.sleep(AUTO_SUBMIT_MS);
  return movedOn(session, on);
}

const message = (e: unknown) => (e as Error).message;

/** What an address's scheme is called in a refusal: `http`, or `no scheme` for one that isn't a URL. */
const schemeOf = (url: string) => {
  try {
    return new URL(url).protocol.replace(/:$/, "");
  } catch {
    return "no scheme";
  }
};

/** Schemes a form's action can have that send nothing over the network. */
export const OFF_NETWORK = new Set(["javascript", "about", "data", "blob"]);

/**
 * Why a value isn't typed into a field of the document at `url` whose form sends to `action` ('' when it is in no
 * form), the node `submit`ting it or not; undefined when it may be. Only over https: the page, and its form's address
 * whoever submits it, as an http one sends the value in the clear; an address that sends nothing over the network
 * (`javascript:void(0)` on a script-driven sign-in form) only when the node doesn't submit it, as before. And only on
 * the item's site (`allowed`): the page, and the form's address when the node submits it.
 */
export function typingRefusal(url: string, action: string, submit: boolean, allowed: (url: string) => boolean): string | undefined {
  if (!overHttps(url)) return `the page isn't https (${schemeOf(url)}): fleetd types a value only over https`;
  if (!allowed(url)) return "the page left the item's website";
  if (action && !overHttps(action)) {
    const scheme = schemeOf(action);
    if (!OFF_NETWORK.has(scheme)) return `its form sends to ${hostOf(action) ?? "an address"} over ${scheme}, which isn't https: fleetd types a value only over https`;
    if (submit) return `its form's action is a ${scheme}: address, not an https one: fleetd submits a value only to https`;
  }
  if (submit && action && !allowed(action)) return `its form sends to ${hostOf(action) ?? "another address"}, not to the item's website`;
  return undefined;
}

/**
 * Types `value` into the field `target` (a CSS selector) of the followed page over the node's own connection, then
 * submits its form (or presses Enter in it) when `submit`, so the value sits in the page as briefly as it can. The
 * field's document, and its form's address when it submits, must be `allowed`, and both https (typingRefusal): checked
 * here, just before typing, so a page that moved since the caller looked gets nothing. The value never passes the proxy.
 */
export async function fill(session: Session, target: string, value: string, submit: boolean, allowed: (url: string) => boolean, matched?: Found, variable = false): Promise<void> {
  let typed = false;
  const fail = (m: string, t: boolean) => new FillError(m, t);
  if (!session.page()) throw fail("the browser has no page", false);
  const found = matched ?? (await locateLogin(session, target, allowed));
  if (!found) {
    if (await locate(session, target, allowed)) throw fail(`${target} is not a text or password field available for input`, false);
    throw fail(`no field on the page matches ${target}`, false);
  }
  const { via, inTarget, object } = found;
  const call = (method: string, params: Record<string, unknown>) => session.cdp.call(via, method, params);
  let backend: number;
  try {
    const described = await call("DOM.describeNode", { objectId: object });
    const b = (described.node as { backendNodeId?: unknown } | undefined)?.backendNodeId;
    if (typeof b !== "number") throw fail("the browser could not identify the field", false);
    backend = b;
  } catch (e) {
    throw e instanceof FillError ? e : fail(message(e), false);
  }
  const on = (fn: string) => call("Runtime.callFunctionOn", { objectId: object, functionDeclaration: fn, returnByValue: true });
  let field: { field?: unknown; maxLength?: unknown; locators?: string[]; url?: unknown; action?: unknown };
  try {
    field = ((await on(FIELD)).result as { value?: typeof field } | undefined)?.value ?? {};
  } catch (e) {
    throw fail(message(e), false);
  }
  if (field.field !== true) throw fail(`${target} is not a text or password field`, false);
  if (variable && typeof field.maxLength === "number" && field.maxLength >= 0 && value.length > field.maxLength) throw fail("the variable exceeds the field's maxlength", false);
  const locators = [...new Set([target, ...(field.locators ?? [])])];
  const url = typeof field.url === "string" ? field.url : "";
  const action = typeof field.action === "string" ? field.action : "";
  const refused = typingRefusal(url, action, submit, allowed);
  if (refused !== undefined) throw fail(refused, false);
  // From here the driver may not write to this field (filledFieldRefusal).
  session.filledField(inTarget, hostOf(url) ?? "", backend);
  try {
    const keep = keepMasked(locators.join(","), url);
    await session.keepMask(via, keep);
    await hideField(on, keep);
    if (submit) await on(WATCH);
  } catch (e) {
    throw fail(message(e), false);
  }
  try {
    typed = true;
    // The one copy of the value the node makes for the page.
    await insertField(session, found, value, variable ? locators : undefined);
    if (submit && !(await sentItself(session, on))) {
      const submitted = await on(SUBMIT);
      if ((submitted.result as { value?: unknown } | undefined)?.value !== true) {
        for (const type of ["keyDown", "keyUp"]) {
          await call("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, ...(type === "keyDown" ? { text: "\r" } : {}) });
        }
      }
    }
  } catch (e) {
    // The page moved on as it was submitted: the value went with it.
    if (submit && typed && (await movedOn(session, on))) return;
    throw fail(message(e), typed);
  }
}

/** DOM writes to one node, which a sealed session refuses on a field it filled (of these, agent-browser sends only
 * DOM.setFileInputFiles; guard.ts refuses the rest before they get here). */
const NODE_WRITES = ["DOM.setAttributeValue", "DOM.removeAttribute", "DOM.setNodeValue", "DOM.setFileInputFiles"];

/** Whether the driver's `method` writes to one node, which `filledFieldRefusal` checks once the session is sealed. */
export const writesNode = (method: unknown) => typeof method === "string" && NODE_WRITES.includes(method);

/** Why a sealed session refused a write it couldn't place: the node couldn't tell which element it is for. */
export const unplacedWrite = (method: unknown) =>
  `${String(method)} was refused: this browser session filled a protected field, and the node couldn't tell which element this write is for, so it didn't make it. Try again; if it keeps failing, look the element up again (agent-browser snapshot -i).`;

/**
 * Why a session that filled a credential refuses the driver's `command`, if it writes to a field it filled: whatever
 * the attribute, a write there could change how the field validates or shows. The node asks the browser, in the
 * driver's own session, which node the command names; when it can't tell, the write is refused too.
 */
export async function filledFieldRefusal(session: Session, command: { method?: unknown; params?: Record<string, unknown>; sessionId?: unknown }): Promise<string | undefined> {
  const method = typeof command.method === "string" ? command.method : "";
  if (!session.sealed() || !writesNode(method)) return undefined;
  const unknown = unplacedWrite(method);
  const params = command.params ?? {};
  const key = ["nodeId", "backendNodeId", "objectId"].find((k) => params[k] !== undefined && params[k] !== null);
  if (!key) return unknown;
  const driver = typeof command.sessionId === "string" ? command.sessionId : undefined;
  let backend: unknown;
  try {
    const described = await session.cdp.call(driver, "DOM.describeNode", { [key]: params[key] });
    backend = (described.node as { backendNodeId?: unknown } | undefined)?.backendNodeId;
  } catch {
    return unknown;
  }
  if (typeof backend !== "number") return unknown;
  const target = driver === undefined ? undefined : session.driverTarget(driver);
  return session.isFilledField(target, backend)
    ? `${method} is off on this field: this browser session filled it, and nothing may change it until the session ends.`
    : undefined;
}

/** A message from the browser on its way to the driver: the cookies it carries are hidden in every session (the bot's
 * saved sign-ins: guard.ts `scrubCookies`); once the session filled a credential, every form of it (literal, escaped,
 * encoded) is scrubbed too, and a snapshot says nothing of a filled field's value. */
export function outgoing(session: Session, raw: Record<string, unknown>): Record<string, unknown> {
  const message = scrubCookies(raw);
  if (!session.sealed()) return message;
  const out = session.scrub().value(message);
  // By the target the answer comes from: a node id names a field only within its own process.
  const target = typeof out.sessionId === "string" ? session.driverTarget(out.sessionId) : undefined;
  for (const holder of [out.result, out.params] as (Record<string, unknown> | undefined)[]) {
    if (holder && Array.isArray(holder.nodes)) redactFilled(session, target, holder.nodes as Record<string, unknown>[]);
  }
  return out;
}

/** What an accessibility tree (agent-browser's snapshots) says of a field the session filled: never its value, nor the
 * text inside it, whatever the value's length. */
function redactFilled(session: Session, target: string | undefined, nodes: Record<string, unknown>[]): void {
  const id = (n: Record<string, unknown>) => (typeof n.nodeId === "string" ? n.nodeId : undefined);
  const fields = new Set(
    nodes.filter((n) => typeof n.backendDOMNodeId === "number" && session.isFilledField(target, n.backendDOMNodeId)).map(id).filter((i) => i !== undefined),
  );
  if (fields.size === 0) return;
  // Everything under a filled field: its text, however deep.
  const inside = new Set<string>();
  for (let before = -1; inside.size !== before; ) {
    before = inside.size;
    for (const n of nodes) {
      const parent = n.parentId;
      const own = id(n);
      if (typeof parent === "string" && own !== undefined && (fields.has(parent) || inside.has(parent))) inside.add(own);
    }
  }
  for (const n of nodes) {
    const own = id(n) ?? "";
    const keys = fields.has(own) ? ["value"] : inside.has(own) ? ["value", "name"] : [];
    for (const key of keys) {
      const v = n[key];
      if (v && typeof v === "object" && !Array.isArray(v)) (v as Record<string, unknown>).value = "***filled***";
    }
  }
}
