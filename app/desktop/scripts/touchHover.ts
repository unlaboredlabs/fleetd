// The web build's :hover, for a pointer only. After a tap a phone's browser leaves :hover on what was tapped until the
// next one, and Safari takes a first tap that shows something on hover as the hover alone. So every `:hover` holds only
// where the page isn't marked as a touch screen's (src/web/touch.ts), at no weight, so no rule wins that didn't before.
// A scrollbar's own (`::-webkit-scrollbar-thumb:hover`) stays: nothing may follow it there, and a finger never is on one.
const POINTER = ":hover:where(html:not([data-touch]) *)";

export const pointerHover = (selector: string): string => selector.replace(/(?<!::[\w-]+):hover(?![\w-])/gu, POINTER);

interface Rule {
  selector: string;
}
const seen = new WeakSet<Rule>();

export const touchHover = () => ({
  postcssPlugin: "fleetd-touch-hover",
  Rule: (rule: Rule) => {
    if (seen.has(rule) || !rule.selector.includes(":hover")) return;
    seen.add(rule);
    rule.selector = pointerHover(rule.selector);
  },
});
