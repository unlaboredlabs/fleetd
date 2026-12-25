// What of a recorded event may leave the device. rrweb already masks text and inputs, but not attributes, titles,
// addresses or comments, so every event is built anew from the little a replay needs: the shape of the page, numbers,
// and only the class names, attribute values and style words that stand in the app's own stylesheets, which are the
// same for everyone. Anything it doesn't know is left out.

type Json = Record<string, unknown>;
const object = (value: unknown): Json => (typeof value === "object" && value !== null ? (value as Json) : {});
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const masked = (value: unknown): string => text(value).replace(/\S/gu, "*");

/** The words of the app's stylesheets, and the attributes they select on with the values they name ("" for any). */
export interface AppCss {
  readonly words: ReadonlySet<string>;
  readonly attributes: ReadonlyMap<string, ReadonlySet<string>>;
}

export const readCss = (sheets: Iterable<string>): AppCss => {
  const words = new Set<string>();
  const attributes = new Map<string, Set<string>>();
  for (const css of sheets) {
    for (const [word] of css.matchAll(/-{0,2}[a-z_][\w-]*/giu)) words.add(word);
    for (const [, name = "", value = ""] of css.matchAll(/\[([a-z][\w-]*)(?:[~|^$*]?="([^"]*)"(?: [is])?)?\]/giu)) {
      const values = attributes.get(name) ?? new Set();
      attributes.set(name, values.add(value));
    }
  }
  return { words, attributes };
};

const BOOLEAN = new Set(["checked", "disabled", "hidden", "inert", "multiple", "open", "readonly", "required", "selected"]);
const NUMBER = new Set(["cols", "colspan", "height", "rows", "rowspan", "size", "width", "rr_scrollLeft", "rr_scrollTop"]);
const FUNCTIONS = new Set(["calc", "clamp", "matrix", "max", "min", "rotate", "scale", "translate", "translate3d", "translateX", "translateY"]);
const HTML = new Map<string, string>();
/** A made-up element could carry a name in its tag, so it goes as a plain div. */
const tagOf = (value: unknown): string => {
  const tag = text(value).toLowerCase();
  let known = HTML.get(tag);
  if (known === undefined) {
    known = /^[a-z][a-z0-9]*$/u.test(tag) && (tag === "svg" || !(document.createElement(tag) instanceof HTMLUnknownElement)) ? tag : "div";
    HTML.set(tag, known);
  }
  return known;
};

export class Cleaner {
  readonly #links = new Set<number>();

  /** `screen` is the only address a replay names; `css` is asked for each event, as chunks bring their own. */
  constructor(readonly screen: string, readonly css: () => AppCss) {}

  /** The event as it may be sent, or undefined for one that isn't. */
  event(raw: unknown): Json | undefined {
    const { type, timestamp, data: given } = object(raw);
    const data = object(given);
    const css = this.css();
    const kept = (): Json | undefined => {
      if (type === 0 || type === 1) return {};
      if (type === 2) return { node: this.#node(data["node"], css), initialOffset: numbers(data["initialOffset"], ["left", "top"]) };
      if (type === 3) return this.#change(data, css);
      if (type === 4) return { href: `https://app.fleetd.dev/${this.screen}`, ...numbers(data, ["width", "height"]) };
      return undefined;
    };
    const out = kept();
    return out === undefined ? undefined : { type, data: out, timestamp: Number(timestamp) };
  }

  #change(data: Json, css: AppCss): Json | undefined {
    const { source } = data;
    switch (source) {
      case 0: {
        const change = {
          source,
          texts: list(data["texts"]).map((entry) => ({ ...numbers(entry, ["id"]), value: masked(object(entry)["value"]) })),
          attributes: list(data["attributes"]).flatMap((entry) => {
            const { id, attributes } = object(entry);
            const kept = this.#attributes(this.#links.has(Number(id)) ? "link" : "", object(attributes), css, true);
            return Object.keys(kept).length === 0 ? [] : [{ id: Number(id), attributes: kept }];
          }),
          removes: list(data["removes"]).map((entry) => numbers(entry, ["parentId", "id"])),
          adds: list(data["adds"]).map((entry) => ({ ...numbers(entry, ["parentId", "nextId", "previousId"]), node: this.#node(object(entry)["node"], css) })),
        };
        return change.texts.length + change.attributes.length + change.removes.length + change.adds.length === 0 ? undefined : change;
      }
      case 1:
      case 6:
      case 12:
        return { source, positions: list(data["positions"]).map((at) => numbers(at, ["x", "y", "id", "timeOffset"])) };
      case 2:
        return { source, ...numbers(data, ["type", "id", "x", "y", "pointerType"]) };
      case 3:
        return { source, ...numbers(data, ["id", "x", "y"]) };
      case 4:
        return { source, ...numbers(data, ["width", "height"]) };
      case 5:
        return { source, ...numbers(data, ["id"]), text: masked(data["text"]), isChecked: data["isChecked"] === true };
      default:
        return undefined;
    }
  }

  #node(raw: unknown, css: AppCss): Json {
    const node = object(raw);
    const at = numbers(node, ["type", "id", "rootId"]);
    switch (node["type"]) {
      case 0:
        return { ...at, childNodes: list(node["childNodes"]).map((child) => this.#node(child, css)) };
      case 1:
        return { ...at, name: "html", publicId: "", systemId: "" };
      case 2: {
        const tagName = tagOf(node["tagName"]);
        if (tagName === "link") this.#links.add(Number(node["id"]));
        const style = tagName === "style";
        return {
          ...at, tagName,
          attributes: this.#attributes(tagName, object(node["attributes"]), css, false),
          childNodes: list(node["childNodes"]).map((child) => (style ? { ...this.#node(child, css), textContent: "" } : this.#node(child, css))),
          ...(node["isSVG"] === true ? { isSVG: true } : {}),
          ...(node["needBlock"] === true ? { needBlock: true } : {}),
        };
      }
      case 3:
        return { ...at, textContent: masked(node["textContent"]) };
      default:
        // A comment keeps its place, since later changes name nodes by their neighbours.
        return { type: 5, id: Number(node["id"]), textContent: "" };
    }
  }

  /** In a `change` an attribute that may not be sent goes as removed, or the replay would keep its old value. */
  #attributes(tag: string, given: Json, css: AppCss, change: boolean): Json {
    const out: Json = {};
    for (const [name, value] of Object.entries(given)) {
      const kept = attribute(tag, name, value, css);
      if (kept !== undefined) out[name] = kept;
      else if (change && (name === "class" || BOOLEAN.has(name) || css.attributes.has(name))) out[name] = null;
    }
    return out;
  }
}

const numbers = (from: unknown, names: readonly string[]): Json => {
  const given = object(from);
  const out: Json = {};
  for (const name of names) if (typeof given[name] === "number" || given[name] === null) out[name] = given[name];
  return out;
};

const attribute = (tag: string, name: string, value: unknown, css: AppCss): unknown => {
  if (name === "class") return text(value).split(/\s+/u).filter((word) => css.words.has(word)).join(" ") || undefined;
  if (name === "style") return typeof value === "string" ? styleText(value, css) : styleChange(object(value), css);
  if (name === "_cssText") return tag === "link" ? text(value).replace(/url\([^)]*\)/giu, "none") : undefined;
  if (name === "rel") return tag === "link" && value === "stylesheet" ? value : undefined;
  if (BOOLEAN.has(name)) return value === null || value === false ? undefined : value === true ? true : "";
  if (NUMBER.has(name)) return /^\d{1,7}(?:\.\d+)?$/u.test(String(value)) ? value : undefined;
  if (name === "rr_width" || name === "rr_height") return /^[\d.]+px$/u.test(text(value)) ? value : undefined;
  if (name === "type") return /^[a-z-]{1,20}$/u.test(text(value)) && css.words.has(text(value)) ? value : /^(?:checkbox|radio|text|search|button)$/u.test(text(value)) ? value : undefined;
  // The app's own mount point (index.html), which its height hangs on; any other id may name something.
  if (name === "id") return value === "root" ? value : undefined;
  if (name === "href" || name === "src" || name === "value") return undefined;
  const values = css.attributes.get(name);
  if (values === undefined || typeof value !== "string") return undefined;
  return values.has(value) ? value : values.has("") ? "" : undefined;
};

const styleValue = (value: string, { words }: AppCss): boolean => {
  if (/["'\\]|url\(/iu.test(value)) return false;
  const rest = value.replace(/#[0-9a-f]{3,8}\b/giu, " ").replace(/(?<![\w-])[-+]?(?:\d+\.?\d*|\.\d+)(?:e-?\d+)?(?:[a-z]{1,4}\b|%)?/giu, " ");
  return !/\d/u.test(rest.replace(/[a-z_-][\w-]*/giu, " ")) && (rest.match(/[a-z_-]*[a-z_][\w-]*/giu) ?? []).every((word) => words.has(word) || FUNCTIONS.has(word));
};
const styleName = (name: string, { words }: AppCss): boolean => words.has(name) || (/^[a-z-]+$/u.test(name) && !name.startsWith("--") && CSS.supports(name, "inherit"));

const styleText = (value: string, css: AppCss): string =>
  value.split(";").flatMap((part) => {
    const at = part.indexOf(":");
    const name = part.slice(0, at).trim();
    const said = part.slice(at + 1).trim();
    return at > 0 && styleName(name, css) && styleValue(said.replace(/\s*!important$/u, ""), css) ? [`${name}: ${said}`] : [];
  }).join("; ");

const styleChange = (value: Json, css: AppCss): Json =>
  Object.fromEntries(Object.entries(value).flatMap(([name, said]): [string, unknown][] => {
    if (!styleName(name, css)) return [];
    const [first, priority] = Array.isArray(said) ? (said as unknown[]) : [said, ""];
    if (typeof first !== "string" || !styleValue(first, css)) return [[name, false]];
    return [[name, priority === "important" ? [first, "important"] : first]];
  }));
