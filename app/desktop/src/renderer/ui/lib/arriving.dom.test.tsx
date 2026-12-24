// @vitest-environment happy-dom
// How long a placeholder stays once its code is there: React's own Suspense holds the page back to 300 ms after the
// placeholder showed; Arriving shows it as the code arrives. Timed without act, which switches React's hold off.
import { Suspense, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { Arriving, preloadable } from "./idle";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;

const LOAD_MS = 30;
let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  document.body.replaceChildren();
});

const after = <T,>(value: T, ms = LOAD_MS) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

/** Milliseconds from the placeholder showing until `text` is on the page. */
const shownAfter = async (Boundary: ComponentType<{ fallback: string; children?: React.ReactNode }>, page: React.ReactNode, text: string): Promise<number> => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  root.render(<Boundary fallback="Loading">{page}</Boundary>);
  const until = async (words: string) => {
    for (let i = 0; i < 2_000 && host.textContent !== words; i++) await after(null, 1);
    expect(host.textContent).toBe(words);
    return performance.now();
  };
  const start = await until("Loading");
  return (await until(text)) - start;
};

it("shows a page as its code arrives, where React's own Suspense waits out 300 ms", async () => {
  const One = preloadable(() => after(() => <>One</>));
  const Two = preloadable(() => after(() => <>Two</>));
  expect(await shownAfter(Suspense, <One />, "One")).toBeGreaterThan(200);
  root?.unmount();
  document.body.replaceChildren();
  expect(await shownAfter(Arriving, <Two />, "Two")).toBeLessThan(150);
});

it("waits for code inside the code, and shows when that is there too", async () => {
  const Inner = preloadable(() => after(() => <>Inner</>));
  const Outer = preloadable(() => after(() => <Inner />));
  expect(await shownAfter(Arriving, <Outer />, "Inner")).toBeLessThan(200);
});

it("keeps the placeholder while another's code arrives", async () => {
  const Slow = preloadable(() => after(() => <>Slow</>, 120));
  const Quick = preloadable(() => after(() => <>Quick</>, 10));
  const page = (
    <Arriving fallback="…">
      <Quick />
    </Arriving>
  );
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  root.render(
    <>
      {page}
      <Arriving fallback=" Loading">
        <Slow />
      </Arriving>
    </>,
  );
  await after(null, 60);
  expect(host.textContent).toBe("Quick Loading");
  await after(null, 130);
  expect(host.textContent).toBe("QuickSlow");
});
