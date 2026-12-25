// @vitest-environment happy-dom
// What leaves of a recorded event: nothing of a made-up page full of names, code and secrets, whatever kind of event
// or attribute it stands in. perf/replay.ts holds the built app's own screens to the same.
import { expect, it } from "vitest";
import { Cleaner, readCss } from "./clean";

const css = readCss(['.row[data-tone="quiet"] { color: red; width: 1px } .chat[data-screen] { display: flex } [aria-pressed="true"] { opacity: 1 }']);
const cleaner = () => new Cleaner("chat", () => css);
const PRIVATE = ["zanzibar", "quillon", "sk-made", "vaultkeeper", "marsterby", "plugh"];
const NAME = "zanzibar quillon sk-made vaultkeeper marsterby plugh";
const at = { timestamp: 5 };
const element = (id: number, tagName: string, attributes: Record<string, unknown>, childNodes: unknown[] = []) => ({ type: 2, id, tagName, attributes, childNodes });

const clean = (event: object) => {
  const out = cleaner().event({ ...at, ...event });
  const sent = JSON.stringify(out ?? null).toLowerCase();
  for (const word of PRIVATE) expect(sent).not.toContain(word);
  return out as { data: Record<string, unknown> } | undefined;
};

it("keeps the one id the app's page is laid out by, and no other", () => {
  const page = clean({ type: 2, data: { node: element(1, "div", { id: "root" }, [element(2, "div", { id: "root-of-zanzibar" })]) } });
  expect(page?.data["node"]).toMatchObject({ attributes: { id: "root" }, childNodes: [{ attributes: {} }] });
  expect(JSON.stringify(page)).not.toContain("zanzibar");
});

it("keeps a page's shape and the app's own styles, and no word, address, name or id of it", () => {
  const attributes = {
    class: `row ${NAME}`, id: NAME, title: NAME, alt: NAME, "aria-label": NAME, href: `https://${NAME}`, src: NAME, name: NAME, value: NAME,
    placeholder: NAME, srcdoc: NAME, "data-tone": NAME, "data-screen": NAME, "data-bot": NAME, "aria-pressed": "true", style: `width: 10px; background: url(${NAME}); --zanzibar: 1; font-family: "${NAME}"`,
  };
  const page = { type: 0, id: 1, childNodes: [
    { type: 1, id: 2, name: NAME, publicId: NAME, systemId: NAME },
    element(3, "div", attributes, [{ type: 3, id: 4, textContent: "zanzibar  sk-made" }, { type: 5, id: 5, textContent: NAME }, { type: 4, id: 6, textContent: NAME }]),
    element(7, "zanzibar-quillon", {}), element(8, "style", { _cssText: NAME }, [{ type: 3, id: 9, textContent: NAME, isStyle: true }]),
    element(10, "link", { rel: "stylesheet", href: NAME, _cssText: `.row{color:red;background:url(${NAME})}` }),
  ] };
  const out = clean({ type: 2, data: { node: page, initialOffset: { top: 1, left: 2, [NAME]: 3 } } });
  const [, div, made] = (out?.data["node"] as { childNodes: Array<{ tagName: string; attributes: unknown; childNodes: Array<{ textContent: string }> }> }).childNodes;
  expect(div?.attributes).toEqual({ class: "row", "data-screen": "", "aria-pressed": "true", style: "width: 10px" });
  expect(div?.childNodes[0]?.textContent).toBe("********  *******");
  expect(made?.tagName).toBe("div");
});

it("masks every change: text, attributes, added nodes and what was typed", () => {
  const change = clean({ type: 3, data: { source: 0,
    texts: [{ id: 4, value: NAME }],
    attributes: [{ id: 3, attributes: { title: NAME, class: NAME, "data-tone": NAME, style: { width: "3px", color: NAME } } }, { id: 8, attributes: { title: NAME } }],
    removes: [{ parentId: 1, id: 2, name: NAME }],
    adds: [{ parentId: 1, nextId: null, node: element(11, "a", { href: NAME }, [{ type: 3, id: 12, textContent: NAME }]) }],
  } });
  expect(change?.data["attributes"]).toEqual([{ id: 3, attributes: { class: null, "data-tone": null, style: { width: "3px", color: false } } }]);
  expect(clean({ type: 3, data: { source: 5, id: 3, text: "sk-made", isChecked: false } })?.data["text"]).toBe("*******");
});

it("names a page by its screen, not its address, and drops events it doesn't know", () => {
  expect(clean({ type: 4, data: { href: `https://app.fleetd.dev/#/project/${NAME}`, width: 10, height: 20 } })?.data).toEqual({ href: "https://app.fleetd.dev/chat", width: 10, height: 20 });
  expect(clean({ type: 5, data: { tag: NAME, payload: NAME } })).toBeUndefined();
  expect(clean({ type: 6, data: { plugin: NAME, payload: NAME } })).toBeUndefined();
  for (const source of [8, 9, 11, 13, 14, 15]) expect(clean({ type: 3, data: { source, text: NAME, [NAME]: 1 } })).toBeUndefined();
});
