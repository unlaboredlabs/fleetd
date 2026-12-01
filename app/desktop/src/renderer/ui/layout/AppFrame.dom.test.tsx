// @vitest-environment happy-dom
// The frame's sidebar and aside come and go: the grid takes the change at once; a side its toggle opens slides in,
// and one it closes stays drawn, inert and with what it showed, until its slide out ends. Anything else that brings
// or takes a side swaps it at once.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppFrame } from "./Layout";
import s from "./layout.module.css";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The slide, which happy-dom never runs: as in the app, a side waits for its end.
const slide = document.createElement("style");
slide.textContent = `.${s.side}[data-motion], .${s.aside}[data-motion] { transition-property: transform; transition-duration: 180ms; }`;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  document.head.appendChild(slide);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  act(() => root.unmount());
  host.remove();
  slide.remove();
});

/** The frame with a sidebar and an aside, each shown or not, and open by its toggle as shown unless said otherwise. */
const render = (sidebar: boolean, aside: boolean, { label = "Bots", sidebarOpen = sidebar, asideOpen = aside } = {}) => {
  act(() =>
    root.render(
      <AppFrame
        topBar={<header />}
        sidebar={sidebar ? <nav>{label}</nav> : undefined}
        sidebarTop={<button type="button">{sidebar ? "Hide" : "Show"}</button>}
        sidebarOpen={sidebarOpen}
        aside={aside ? <aside>Agents</aside> : undefined}
        asideOpen={asideOpen}
      >
        <p>chat</p>
      </AppFrame>,
    ),
  );
};
const frame = () => host.firstElementChild as HTMLElement;
const has = (name: "noSidebar" | "withAside") => frame().classList.contains(s[name] ?? name);
const side = () => host.querySelector<HTMLElement>(`.${s.side}`);
const aside = () => host.querySelector<HTMLElement>(`.${s.aside}`);
/** A transition's end; happy-dom's TransitionEvent has no propertyName. */
const ended = (propertyName: string) => Object.assign(new Event("transitionend", { bubbles: true }), { propertyName });
const end = (el: HTMLElement | null) => {
  act(() => {
    el?.dispatchEvent(ended("transform"));
  });
};

it("shows what is there at its first render without sliding it in", () => {
  render(true, true);
  expect(side()?.dataset["motion"]).toBeUndefined();
  expect(aside()?.dataset["motion"]).toBeUndefined();
});

it("lays the frame out for a side at once, and slides it in", () => {
  render(false, false);
  expect(side()).toBeNull();
  render(true, true);
  expect(has("noSidebar")).toBe(false);
  expect(has("withAside")).toBe(true);
  expect(side()?.dataset["motion"]).toBe("in");
  expect(aside()?.dataset["motion"]).toBe("in");
  // Another property's end, or a child's, is not the slide's.
  act(() => {
    side()?.dispatchEvent(ended("opacity"));
    side()?.querySelector("nav")?.dispatchEvent(ended("transform"));
  });
  expect(side()?.dataset["motion"]).toBe("in");
  end(side());
  end(aside());
  expect(side()?.dataset["motion"]).toBeUndefined();
  expect(aside()?.dataset["motion"]).toBeUndefined();
});

it("gives a closing side's room to the main area at once, and keeps it drawn, inert and as it was, until its slide ends", () => {
  render(true, true);
  render(false, false, { label: "Bots later" });
  expect(has("noSidebar")).toBe(true);
  expect(has("withAside")).toBe(false);
  expect(side()?.dataset["motion"]).toBe("out");
  expect(aside()?.dataset["motion"]).toBe("out");
  expect(side()?.inert).toBe(true);
  // What it showed as it closed, its top row too, not what the frame was given after.
  expect(side()?.textContent).toBe("HideBots");
  expect(aside()?.textContent).toBe("Agents");
  end(side());
  end(aside());
  expect(side()).toBeNull();
  expect(aside()).toBeNull();
});

it("glides the chat and the top row's pill from where they were as the sidebar goes, rather than jumping", () => {
  // The layout happy-dom has none of: a 1000 px window, the sidebar 260 of it; in the top row the pill at the main
  // area's start (after the window's controls once the sidebar has gone), an action at the window's end.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const open = !frame().classList.contains(s.noSidebar ?? "noSidebar");
    const at = this.dataset["at"];
    const [left, width] = this.tagName === "MAIN" ? (open ? [260, 740] : [0, 1000]) : at === "slot" ? (open ? [272, 708] : [150, 830]) : [0, 0];
    return DOMRect.fromRect({ x: left, y: 0, width, height: 40 });
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly seen: () => void) {}
      observe() {
        this.seen();
      }
      disconnect() {}
    },
  );
  const animate = vi.spyOn(HTMLElement.prototype, "animate").mockImplementation(() => ({ finished: Promise.resolve() }) as unknown as Animation);
  const frameWith = (sidebar: boolean) =>
    act(() =>
      root.render(
        <AppFrame
          topBar={
            <header className={s.topBar}>
              <div data-at="slot">
                <b data-at="pill">storefront</b>
                <b data-at="end">Share</b>
              </div>
            </header>
          }
          sidebar={sidebar ? <nav>Bots</nav> : undefined}
          sidebarOpen={sidebar}
        >
          <p>chat</p>
        </AppFrame>,
      ),
    );
  frameWith(true);
  expect(animate).not.toHaveBeenCalled();
  frameWith(false);
  const moved = new Map(animate.mock.calls.map(([frames], i) => [animate.mock.contexts[i] as HTMLElement, (frames as Keyframe[])[0]?.transform]));
  // The chat's middle was at 630 and is at 500 now; the pill was 122 px further right; the action at the end stays.
  expect(moved.get(host.querySelector("p") as HTMLElement)).toBe("translateX(130px)");
  expect(moved.get(host.querySelector<HTMLElement>('[data-at="pill"]') as HTMLElement)).toBe("translateX(122px)");
  expect(moved.has(host.querySelector<HTMLElement>('[data-at="end"]') as HTMLElement)).toBe(false);
  // Coming back, the sidebar slides in over the content where it lands.
  end(side());
  animate.mockClear();
  frameWith(true);
  expect(animate).not.toHaveBeenCalled();
});

it("glides each of the chat's rows by the edge it keeps, and grows the composer from its old width, as the sidebar goes", () => {
  // The column, 740 wide beside the sidebar, caps at 770 in the middle of 1000 once it has gone: a bubble on the left
  // keeps to its start and one of yours to its end, each rewrapped wider; the composer spans the column.
  const at: Record<string, readonly [open: readonly [number, number], shut: readonly [number, number]]> = {
    row: [[260, 740], [115, 770]],
    theirs: [[276, 300], [131, 400]],
    mine: [[684, 300], [469, 400]],
    island: [[260, 740], [110, 780]],
  };
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const open = !frame().classList.contains(s.noSidebar ?? "noSidebar");
    const where = this.tagName === "MAIN" ? ([[260, 740], [0, 1000]] as const) : at[this.dataset["at"] ?? ""];
    // Held at its old width, the composer stands in the middle of the main area's new box.
    const [left, width] = this.style.maxWidth === "740px" ? [130, 740] : (where?.[open ? 0 : 1] ?? [0, 0]);
    return DOMRect.fromRect({ x: left, y: 0, width, height: 40 });
  });
  const animate = vi.spyOn(HTMLElement.prototype, "animate").mockImplementation(() => ({ finished: Promise.resolve() }) as unknown as Animation);
  const frameWith = (sidebar: boolean) =>
    act(() =>
      root.render(
        <AppFrame topBar={null} sidebar={sidebar ? <nav>Bots</nav> : undefined} sidebarOpen={sidebar}>
          <div data-glide="row" data-at="row">
            <p data-at="theirs">Let shoppers filter by price.</p>
            <p data-at="mine">On it.</p>
          </div>
          <div data-glide="stretch" data-at="island" />
        </AppFrame>,
      ),
    );
  frameWith(true);
  frameWith(false);
  const runs = (key: string) =>
    animate.mock.calls.filter((_, i) => (animate.mock.contexts[i] as HTMLElement).dataset["at"] === key).map(([frames]) => (frames as Keyframe[])[0]);
  expect(runs("theirs")).toEqual([{ transform: "translateX(145px)" }]);
  expect(runs("mine")).toEqual([{ transform: "translateX(115px)" }]);
  expect(runs("island")).toEqual([{ transform: "translateX(130px)" }, { maxWidth: "740px" }]);
  // The row itself is only where its contents stand; the island is left as the stylesheet has it.
  expect(runs("row")).toEqual([]);
  expect(host.querySelector<HTMLElement>('[data-at="island"]')?.style.maxWidth).toBe("");
});

it("swaps a side at once when it comes or goes with its toggle unchanged: another screen, not the toggle", () => {
  render(true, true);
  // Leaving the project's chat: the panel's toggle still has it open.
  render(true, false, { asideOpen: true });
  expect(aside()).toBeNull();
  render(true, true);
  expect(aside()?.dataset["motion"]).toBeUndefined();
  // Settings shows the sidebar its toggle hid.
  render(false, true);
  end(side());
  render(true, true, { sidebarOpen: false });
  expect(side()?.dataset["motion"]).toBeUndefined();
  render(false, true);
  expect(side()).toBeNull();
});

it("turns back mid-way on the same element, so the slide goes on from where it is", () => {
  render(true, false);
  const shown = side();
  render(false, false);
  expect(side()).toBe(shown);
  expect(side()?.dataset["motion"]).toBe("out");
  render(true, false, { label: "Again" });
  expect(side()).toBe(shown);
  expect(side()?.dataset["motion"]).toBe("in");
  expect(side()?.inert).toBe(false);
  expect(side()?.textContent).toBe("HideAgain");
  render(false, false);
  expect(side()).toBe(shown);
  expect(side()?.dataset["motion"]).toBe("out");
  expect(side()?.textContent).toBe("HideAgain");
});

it("comes and goes at once without a slide to wait for (reduced motion)", () => {
  slide.remove();
  render(false, false);
  render(true, true);
  expect(side()?.dataset["motion"]).toBeUndefined();
  render(false, false);
  expect(side()).toBeNull();
  expect(aside()).toBeNull();
});

it("gives the sidebar a button that says what it does and its shortcut, and makes room for it in the top row", () => {
  let pressed = 0;
  const draw = (shown: boolean) =>
    act(() =>
      root.render(
        <AppFrame topBar={<header />} sidebar={shown ? <nav>Bots</nav> : undefined} sidebarOpen={shown} sidebarToggle={{ onPress: () => pressed++, shortcut: "⌘B" }}>
          <p>chat</p>
        </AppFrame>,
      ),
    );
  draw(false);
  const button = host.querySelector<HTMLButtonElement>(`.${s.sideToggle}`);
  expect(button?.getAttribute("aria-label")).toBe("Show sidebar");
  expect(button?.getAttribute("aria-expanded")).toBe("false");
  expect(has("noSidebar") && frame().classList.contains(s.withToggle ?? "withToggle")).toBe(true);
  act(() => button?.click());
  expect(pressed).toBe(1);
  draw(true);
  const open = host.querySelector<HTMLButtonElement>(`.${s.sideToggle}`);
  expect(open?.getAttribute("aria-label")).toBe("Hide sidebar");
  expect(open?.getAttribute("aria-controls")).toBe("sidebar");
});

it("has no sidebar button without a toggle (no sidebar to bring back)", () => {
  render(false, false);
  expect(host.querySelector(`.${s.sideToggle}`)).toBeNull();
  expect(frame().classList.contains(s.withToggle ?? "withToggle")).toBe(false);
});

it("puts the window's controls on glass only once the sidebar has slid out, and takes it away as it comes back", () => {
  const draw = (shown: boolean) =>
    act(() =>
      root.render(
        <AppFrame topBar={<header />} sidebar={shown ? <nav>Bots</nav> : undefined} sidebarOpen={shown} sidebarToggle={{ onPress: () => undefined, shortcut: "⌘B" }}>
          <p>chat</p>
        </AppFrame>,
      ),
    );
  const glass = () => host.querySelector(`.${s.controls}`);
  draw(true);
  expect(glass()).toBeNull();
  // Over the see-through sidebar while it slides, a backdrop draws black: none until it has gone.
  draw(false);
  expect(side()?.dataset["motion"]).toBe("out");
  expect(glass()).toBeNull();
  end(side());
  expect(side()).toBeNull();
  expect(glass()?.getAttribute("aria-hidden")).toBe("true");
  // Drawn before the button, so the button's no-drag box wins over it.
  expect(glass()?.nextElementSibling?.classList.contains(s.sideToggle ?? "sideToggle")).toBe(true);
  draw(true);
  expect(glass()).toBeNull();
});
