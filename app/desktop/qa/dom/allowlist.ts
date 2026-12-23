// Every exemption from the DOM checks lives here, with the reason. Keep it short: a growing list means a screen is
// breaking the text rule, and the fix belongs in the screen.

export type CheckId = "overflow" | "overlap" | "edge" | "raw-text" | "drag" | "align" | "avatar";

export interface Allowance {
  check: CheckId;
  // Matched with Element.closest(), so it also covers the element's subtree.
  selector: string;
  why: string;
}

export const allowlist: readonly Allowance[] = [
  {
    check: "raw-text",
    selector: "[data-text='code'], code, pre, kbd, samp, [contenteditable='true']",
    why: "Code views and the composer show text exactly as written.",
  },
  {
    check: "raw-text",
    selector: "[data-version]",
    why: "A raw version carries its build commit (\"0.0.0-edge.202610261056+1b563d7\"), and is there to copy.",
  },
  {
    check: "raw-text",
    selector: "[data-sent]",
    why: "An approval shows what goes out exactly as it is sent: a plain mail's \"- \" stays one, and an address may hold dots.",
  },
  {
    check: "overflow",
    selector: "[data-text='code']",
    why: "Code scrolls sideways rather than wrapping.",
  },
  {
    check: "avatar",
    selector: "[data-line='held']",
    why: "A sidebar row whose chat isn't read yet holds its line's place, empty, so the name doesn't jump when the line comes; the picture is centred on the row's two lines, not on the name alone.",
  },
];
