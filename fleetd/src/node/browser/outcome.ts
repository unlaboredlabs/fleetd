import { ToolError } from "../../shared/errors.ts";
import { PAUSED, type Session } from "./session.ts";

type Observation = {
  url: string;
  heading: string;
  title: string;
  field: boolean;
  link: string;
  wall: "human check" | "access refused" | "login wall" | "still rendering" | "";
};

const observe = String.raw`({field, link}) => {
  const shown = el => !el.closest('[hidden],[aria-hidden="true"],inert') &&
    el.checkVisibility({opacityProperty: true, visibilityProperty: true}) &&
    el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
  const first = selector => Array.from(document.querySelectorAll(selector)).find(shown);
  const clean = text => (text || '').replace(/\s+/g, ' ').trim();
  const text = el => clean(el?.innerText);
  const heading = text(first('h1,[role="heading"][aria-level="1"]') || first('h2,h3,h4,h5,h6,[role="heading"]')).replace(/\s*¶$/, '');
  const title = clean(document.title);
  const alert = text(first('[role="alert"],[role="dialog"],dialog[open]'));
  const walker = document.createTreeWalker(document.body || document, NodeFilter.SHOW_TEXT);
  let intro = '';
  for (let count = 0; count < 48 && intro.length < 512 && walker.nextNode(); count++) {
    const node = walker.currentNode;
    if (node.data.trim() && node.parentElement && shown(node.parentElement)) intro += ' ' + node.data.slice(0, 512);
  }
  intro = clean(intro);
  const signs = [title, heading, alert, intro];
  let wall = '';
  if (signs.some(line => /\b(?:(?:verify|prove) (?:that )?you(?: are|['’]re) (?:a )?human|i(?: am|['’]m) not a robot|(?:complete|solve) (?:the |this |a )?captcha)\b|^(?:captcha|human verification)(?:$| required\b| challenge\b)/i.test(line)) ||
      first('iframe[title*="captcha" i]:not([title*="badge" i],.grecaptcha-badge iframe),iframe[title*="security challenge" i]')) wall = 'human check';
  else if (signs.some(line => /^(?:403\b|forbidden\b|access (?:denied|refused|blocked)\b|(?:sorry, )?you (?:have been blocked|don.t have permission to access)\b)/i.test(line))) wall = 'access refused';
  else if (signs.some(line => /^(?:(?:please )?(?:sign in|log in|sign up|login)(?:$| [|–—-] | to continue\b| required\b)|authentication required\b)/i.test(line)) ||
           first('input[type="password"]') && /\b(?:sign in|log in|login)\b/i.test(intro)) wall = 'login wall';
  else if (document.readyState === 'loading' || !document.body || first('body[aria-busy="true"],main[aria-busy="true"]') ||
           [heading, intro].some(line => /^(?:loading|please wait)[. …]*$/i.test(line)) ||
           (!heading && !intro && !first('input,textarea,select,button,img,canvas'))) wall = 'still rendering';
  const found = field && Array.from(document.querySelectorAll('input,textarea,select')).some(el => (el.id === field || el.name === field) && shown(el));
  const anchor = link && Array.from(document.links).find(el =>
    (link === 'rel:next' ? el.relList.contains('next') : text(el) === link) && shown(el));
  const bounded = value => value.length <= 2048 ? value : '';
  return {url: bounded(location.href), title: bounded(title), heading: bounded(heading), field: !!found,
          link: anchor ? bounded(anchor.href) : '', wall};
}`;

async function read(session: Session, kind: string, expected?: string): Promise<Observation | undefined> {
  const page = session.page();
  if (!page) return;
  const [frameId, target] = page;
  const { executionContextId } = await session.cdp.call(target, "Page.createIsolatedWorld", { frameId, worldName: "fleetd page check" });
  if (typeof executionContextId !== "number" || session.control() === "human") return;
  const args = { field: kind === "field" && expected, link: kind === "link" && expected };
  const { result } = await session.cdp.call(target, "Runtime.evaluate", {
    contextId: executionContextId,
    expression: `(${observe})(${JSON.stringify(args)})`,
    returnByValue: true,
    timeout: 2000,
  });
  if (session.page()?.[1] !== target) return;
  return (result as { value?: Observation } | undefined)?.value;
}

function address(raw: string, sealed: boolean): string {
  if (!URL.canParse(raw)) return "";
  const url = new URL(raw);
  if (url.protocol !== "https:" && url.protocol !== "http:") return "";
  url.username = url.password = "";
  if (sealed) url.search = url.hash = "";
  return url.href;
}

export async function checkPage(session: Session, call: Record<string, unknown>, offerTakeover: () => Promise<void>): Promise<{ message: string }> {
  const { kind, expected } = call;
  if ((kind !== "heading" && kind !== "url" && kind !== "link" && kind !== "field") ||
      (expected === undefined && (kind === "link" || kind === "field")) ||
      (expected !== undefined && (typeof expected !== "string" || !expected.trim() || expected.length > 2048))) {
    throw new ToolError("invalid", "Give kind heading, url, field or link; field and link require expected.");
  }
  const refusal = session.controlRefusal();
  if (refusal) throw new ToolError("invalid", refusal);
  const started = performance.now();
  const seen = await read(session, kind, expected).catch(() => undefined);
  if (session.control() === "human") throw new ToolError("invalid", PAUSED);
  const record = (ok: boolean, message: string) => {
    session.stepAt("browser_check", { kind, expected }, ok, message, Math.round(performance.now() - started));
    return message;
  };
  if (!seen) throw new ToolError("failed", record(false, "not done: page unavailable or changing. Recheck the page, not the action."));
  const scrub = session.scrub();
  const url = address(seen.url, session.sealed());
  const value = { url, heading: seen.heading, link: address(seen.link, session.sealed()), field: seen.field ? expected : "" }[kind];
  const matches = expected === undefined || kind === "link" || kind === "field" ||
    (value === expected && scrub.text(value) === value && (kind !== "url" || url === seen.url));
  if (!seen.wall && value && matches) {
    return { message: record(true, `${expected === undefined ? "Observed" : "Verified"} ${kind}: ${JSON.stringify(scrub.text(value))}`) };
  }
  const reason = seen.wall || `expected ${kind} not found`;
  const shown = [seen.heading || seen.title, address(url, true)].filter(Boolean).map(part => scrub.text(part)).join(" — ") || "no visible heading or URL";
  let next = "Recheck the page, not the action.";
  if (seen.wall === "human check") {
    next = await offerTakeover().then(
      () => "Stop. Offered the person control; wait for hand-back.",
      () => "Stop. Could not offer control; call request_takeover.",
    );
  } else if (seen.wall === "access refused") next = "Stop; respect the site's refusal.";
  else if (seen.wall === "login wall") next = "Sign-in required; use request_sign_in.";
  throw new ToolError("failed", record(false, `not done: ${reason}. ${next} Page shows ${JSON.stringify(shown)}.`));
}
