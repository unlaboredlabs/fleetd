// The app's fonts for a file that leaves it (a downloaded report): @font-face rules that hold the font itself, only of
// the cuts its text uses. Each is its own chunk, loaded when a report first needs it.
import { CUTS } from "./laterFonts";

type Cut = keyof typeof CUTS;
type Load = () => Promise<{ default: string }>;

const FACES: ReadonlyArray<readonly [family: string, weight: number, cut: Cut, load: Load]> = [
  ["Geist", 400, "basic", () => import("./fonts/Geist-Regular-basic.woff2?inline")],
  ["Geist", 400, "latin", () => import("./fonts/Geist-Regular-latin.woff2?inline")],
  ["Geist", 400, "more", () => import("./fonts/Geist-Regular-more.woff2?inline")],
  ["Geist", 500, "basic", () => import("./fonts/Geist-Medium-basic.woff2?inline")],
  ["Geist", 500, "latin", () => import("./fonts/Geist-Medium-latin.woff2?inline")],
  ["Geist", 500, "more", () => import("./fonts/Geist-Medium-more.woff2?inline")],
  ["Geist", 600, "basic", () => import("./fonts/Geist-SemiBold-basic.woff2?inline")],
  ["Geist", 600, "latin", () => import("./fonts/Geist-SemiBold-latin.woff2?inline")],
  ["Geist", 600, "more", () => import("./fonts/Geist-SemiBold-more.woff2?inline")],
  ["Geist Mono", 400, "basic", () => import("./fonts/GeistMono-Regular-basic.woff2?inline")],
  ["Geist Mono", 400, "latin", () => import("./fonts/GeistMono-Regular-latin.woff2?inline")],
  ["Geist Mono", 400, "more", () => import("./fonts/GeistMono-Regular-more.woff2?inline")],
];

/** A unicode-range as the characters it holds. */
const inCut = (cut: Cut): RegExp =>
  new RegExp(
    `[${CUTS[cut]
      .split(", ")
      .map((r) =>
        r
          .slice(2)
          .split("-")
          .map((hex) => `\\u{${hex}}`)
          .join("-"),
      )
      .join("")}]`,
    "u",
  );

/** The faces `text` needs, and `code` for the fixed-width one; a face that doesn't load leaves the reader's own font. */
export const fontFaces = async (text: string, code: string): Promise<string> => {
  const wanted = FACES.filter(([family, , cut]) => inCut(cut).test(family === "Geist" ? text : code));
  const faces = await Promise.all(
    wanted.map(async ([family, weight, cut, load]) => {
      const src = await load().catch(() => undefined);
      return src === undefined ? "" : `@font-face{font-family:"${family}";font-weight:${String(weight)};src:url("${src.default}") format("woff2");unicode-range:${CUTS[cut]}}`;
    }),
  );
  return faces.join("\n");
};
