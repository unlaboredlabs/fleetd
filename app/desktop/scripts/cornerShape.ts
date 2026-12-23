// Gives every big rounded corner its curve: beside each `border-radius` of a surface from the scale (ui/tokens.css), a
// `corner-shape: var(--corner)`. Everything else stays `round`: a circle, a capsule and a bubble are true arcs, and on
// a control of 32px or less the curve can't be seen while Chromium draws its edge with coarser smoothing than an arc's.
// A browser that doesn't know `corner-shape` drops it.
interface Decl {
  readonly value: string;
  cloneAfter: (decl: { prop: string; value: string }) => unknown;
}

// The steps written `calc(… * var(--smooth))` in tokens.css (ui/corners.test.ts holds the two together), and the
// names a page or a bubble gives one of them.
const SURFACE = /--(?:radius-(?:md|row|menu|composer|card|group|lg|sheet)|settings-radius|code-radius)(?![\w-])/u;

/** The curve a `border-radius` takes: a surface's, its parent's with the parent's radius, or a plain arc. */
export const curveOf = (radius: string) => (radius.trim() === "inherit" ? "inherit" : SURFACE.test(radius) ? "var(--corner)" : /--|50%/u.test(radius) ? "round" : undefined);

export const cornerShape = () => ({
  postcssPlugin: "fleetd-corner-shape",
  Declaration: {
    "border-radius": (decl: Decl) => {
      const value = curveOf(decl.value);
      if (value !== undefined) decl.cloneAfter({ prop: "corner-shape", value });
    },
  },
});
