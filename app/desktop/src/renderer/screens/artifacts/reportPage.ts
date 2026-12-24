// A report as one page of HTML that needs nothing else, for someone without fleetd: what the panel drew, charts and
// all, on white, with the app's own styles for it and its fonts inside. The desktop prints it to a PDF (main/report.ts);
// the web saves it as it is. An HTML report is already such a page, and only takes the rules it had in the app.
import { fontFaces } from "../../ui/fileFonts";

/** What the page may do once it has left: show itself. */
const DOCUMENT_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";
/** An HTML report's own scripts run, and still load and send nothing, as in the app (shared/artifactPage.ts). */
const PAGE_CSP =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'";

const cspTag = (csp: string) => `<meta http-equiv="Content-Security-Policy" content="${csp}">`;

/** An HTML report as a file: the page its bot wrote, that can reach nothing. */
export const htmlReportFile = (source: string): string => {
  const doctype = /^\s*<!doctype[^>]*>/iu.exec(source)?.[0] ?? "";
  return `${doctype}<meta charset="utf-8">${cspTag(PAGE_CSP)}${source.slice(doctype.length)}`;
};

/** The page's own rules, over the app's: a sheet of paper rather than a panel in a window. */
const PAPER = `
html, body { height: auto; min-height: 0; overflow: visible; background: #fff; }
body { margin: 0; user-select: text; -webkit-user-select: text; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
main { box-sizing: border-box; max-width: var(--page, 700px); margin: 0 auto; padding: 48px 24px 64px; --prose-gap: 12px; --prose-head-gap: 28px; }
main h1 { margin: 0 0 4px; font-size: 24px !important; line-height: 1.25 !important; font-weight: 600; overflow-wrap: anywhere; }
main h2 { font-size: 18px !important; line-height: 1.35 !important; }
main h3 { font-size: 15px !important; line-height: 1.4 !important; }
.report-date { margin: 0 0 28px; color: var(--quiet); font-size: 13px; }
main * { animation: none !important; }
main svg[data-drawn] { max-width: 100%; height: auto; }
main svg[data-drawn="wide"] { width: 100%; }
main table { max-width: 100%; }
main :is(th, td) { white-space: normal !important; overflow-wrap: break-word; }
main pre, main pre * { white-space: pre-wrap !important; overflow-wrap: anywhere; }
main div:has(> table), main pre { overflow: visible !important; }
h1, h2, h3, h4 { break-after: avoid; }
tr, svg, pre, li, div:has(> div > svg[data-drawn]) { break-inside: avoid; }
@media print { main { max-width: none; padding: 0 2px; } }
`;

/** What a rule's selector is on: without the parts no element of a still page has, or null for one only a pointer or the keyboard reaches. */
const still = (selector: string): string | null =>
  /:(?:hover|active|focus|focus-visible|focus-within|disabled)\b/u.test(selector) ? null : selector.replace(/::[\w-]+(?:\([^)]*\))?/gu, "");

const reaches = (page: Document, selector: string): boolean => {
  const plain = still(selector);
  if (plain === null) return false;
  try {
    // "::selection" alone is every element's.
    return page.querySelector(plain.trim() === "" ? "*" : plain) !== null;
  } catch {
    return false;
  }
};

/** The rules of the app's that reach something on `page`, in their order, inside the at-rules they came in. */
const rulesFor = (page: Document, rules: CSSRuleList): string => {
  let out = "";
  for (const rule of Array.from(rules)) {
    if ("selectorText" in rule) {
      if (reaches(page, rule.selectorText as string)) out += `${rule.cssText}\n`;
    } else if ("cssRules" in rule && !rule.cssText.startsWith("@keyframes")) {
      const inside = rulesFor(page, rule.cssRules as CSSRuleList);
      if (inside !== "") out += `${rule.cssText.slice(0, rule.cssText.indexOf("{"))}{\n${inside}}\n`;
    }
  }
  return out;
};

/** The drawn report without what only works in the app: buttons, menus, and links to places in it. */
const settled = (drawn: Element): Element => {
  const copy = drawn.cloneNode(true) as Element;
  const live = drawn.querySelectorAll("svg");
  for (const [i, svg] of copy.querySelectorAll("svg").entries()) {
    const width = Number(svg.getAttribute("width"));
    const height = Number(svg.getAttribute("height"));
    if (!(width > 24) || !(height > 0)) continue;
    if (!svg.hasAttribute("viewBox")) svg.setAttribute("viewBox", `0 0 ${String(width)} ${String(height)}`);
    // A chart, drawn to the panel's width, takes the page's; the box that held it at its height follows it.
    svg.setAttribute("data-drawn", width >= (live[i]?.parentElement?.clientWidth ?? Number.POSITIVE_INFINITY) - 4 ? "wide" : "");
    svg.parentElement?.style.removeProperty("height");
  }
  for (const button of copy.querySelectorAll("button")) {
    // A table's heading sorts by it: its words stay, its arrow goes.
    if (button.closest("th") === null) button.remove();
    else {
      for (const mark of button.querySelectorAll("[aria-hidden]")) mark.remove();
      button.replaceWith(...button.childNodes);
    }
  }
  for (const group of copy.querySelectorAll("[role=group]")) if (group.childNodes.length === 0) group.remove();
  for (const link of copy.querySelectorAll("a")) {
    if (/^(?:https?|mailto):/iu.test(link.getAttribute("href") ?? "")) link.setAttribute("rel", "noreferrer");
    else link.replaceWith(...link.childNodes);
  }
  for (const el of copy.querySelectorAll("[tabindex]")) el.removeAttribute("tabindex");
  return copy;
};

const DAY = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "long", year: "numeric" });

/** The report `drawn` in the panel as a page of its own: `title` over it unless it opens with it, and the day it was published. */
export const reportPage = async (drawn: Element, title: string, at: Date): Promise<string> => {
  const page = document.implementation.createHTMLDocument(title);
  page.title = title;
  page.documentElement.lang = document.documentElement.lang || "en";
  page.documentElement.dataset["theme"] = "light";
  const main = page.createElement("main");
  // About as wide as it was read at, so charts keep their size.
  main.style.setProperty("--page", `${String(Math.min(700, Math.max(560, drawn.clientWidth + 48)))}px`);
  const body = page.importNode(settled(drawn), true);
  const first = body.firstElementChild;
  if (first?.localName !== "h1") {
    const heading = page.createElement("h1");
    heading.textContent = title;
    main.append(heading);
  }
  const date = page.createElement("p");
  date.className = "report-date";
  date.textContent = DAY.format(at);
  if (first?.localName === "h1") first.after(date);
  else main.append(date);
  main.append(body);
  page.body.append(main);
  const code = Array.from(main.querySelectorAll("code, pre"), (el) => el.textContent).join("");
  const faces = await fontFaces(main.textContent, code);
  const styles = Array.from(document.styleSheets, (sheet) => {
    try {
      return rulesFor(page, sheet.cssRules);
    } catch {
      return "";
    }
  }).join("");
  const style = page.createElement("style");
  // Nothing in a rule may end the style early.
  style.textContent = `${faces}\n${styles}${PAPER}`.replace(/<\//gu, "<\\/");
  const meta = page.createElement("meta");
  meta.httpEquiv = "Content-Security-Policy";
  meta.content = DOCUMENT_CSP;
  const viewport = page.createElement("meta");
  viewport.name = "viewport";
  viewport.content = "width=device-width, initial-scale=1";
  const charset = page.createElement("meta");
  charset.setAttribute("charset", "utf-8");
  page.head.prepend(charset, meta, viewport);
  page.head.append(style);
  return `<!doctype html>\n${page.documentElement.outerHTML}`;
};
