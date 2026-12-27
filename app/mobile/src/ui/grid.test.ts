// A chat's table (ui/Markdown's Grid) as its container's width changes: React draws it, and this file reports each
// view's size as iOS does, once when it mounts and again only when it changes. A view asked for its width tells it now.
import { act, createElement } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, expect, test, vi } from "vitest";

const pane = vi.hoisted(() => ({ width: 0 }));
vi.mock("react-native", () => ({ Linking: {}, PixelRatio: { get: () => 3 }, Pressable: "Pressable", ScrollView: "ScrollView", StyleSheet: { create: <T>(s: T) => s, hairlineWidth: 1 }, Text: "Text", View: "View" }));
vi.mock("expo-clipboard", () => ({}));
vi.mock("expo-linear-gradient", () => ({ LinearGradient: "LinearGradient" }));
vi.mock("../theme", () => ({ mono: "mono", shape: {}, space: { md: 12 }, type: {}, useTheme: () => ({}) }));
vi.mock("./haptics", () => ({ haptics: {} }));
vi.mock("./Icon", () => ({ Icon: "Icon" }));
vi.mock("./Names", () => ({ Name: "Name", Names: ({ text }: { text: string }) => text }));
vi.mock("./Skeleton", () => ({ SkeletonBlock: "SkeletonBlock" }));
vi.mock("./pane", () => ({ useFontScale: () => 1, usePaneWidth: () => pane.width }));
const { Grid } = await import("./Markdown");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const GAP = 12;
/** Each column's widest cell, its header and its longest word, on one line. */
const MUGS = [
  { cell: 315, head: 28, word: 38 },
  { cell: 77, head: 68, word: 52 },
  { cell: 50, head: 27, word: 14 },
];
let COLUMNS = MUGS;
let cells = 0;
beforeEach(() => {
  COLUMNS = MUGS;
  cells++;
});

type Style = { width?: number } | null | false | undefined | readonly unknown[];

const is = (view: ReactTestInstance, type: string) => (view.type as unknown) === type;

/** A table in a card, which takes its container's whole width, or in a bubble, which hugs a table that fits. */
const table = (holder: "card" | "bubble") => {
  const text = (words: string) => [{ t: "text" as const, text: words }];
  const props = { header: [text("Item"), text("Value"), text("Bins")], rows: [[text(`Blue mugs ${String(cells)}`), text("1,120.50"), text("12")]], ink: "#000", rule: "#ccc", ground: "#fff", bleed: 16 };
  const element = () => createElement(Grid, props);
  const told = new Map<ReactTestInstance, number>();
  let app: ReactTestRenderer | undefined;
  let given = 0;
  const views = () => app!.root.findAll((n) => is(n, "View") && n.props.onLayout !== undefined);
  /** The drawn table's column widths, or none while it measures. */
  const columns = () => {
    const row = app!.root.findAll((n) => is(n, "View") && n.children.length === COLUMNS.length && n.children.every((c) => typeof c !== "string" && is(c, "Text")))[0];
    return row?.children.map((c) => (c as ReactTestInstance).props.style as Style[]).map((style) => (style.find((s) => s && !Array.isArray(s) && "width" in s) as { width: number }).width);
  };
  const total = () => (columns() ?? []).reduce((a, b) => a + b, GAP * (COLUMNS.length - 1));
  /** How wide the table's outermost view is, with its bleed. */
  const outer = () => (holder === "bubble" && columns() !== undefined ? Math.min(given, total()) : given) + 32;
  const report = (room: number) => {
    given = room;
    const now = views();
    const widths = [outer(), ...COLUMNS.flatMap((c, i) => [c.cell + (i < COLUMNS.length - 1 ? GAP : 0), c.head, c.word])];
    let changed = false;
    now.forEach((view, i) => {
      const width = widths[i]!;
      if (told.get(view) === width) return;
      told.set(view, width);
      changed = true;
      (view.props.onLayout as (e: unknown) => void)({ nativeEvent: { layout: { width } } });
    });
    return changed;
  };
  const settle = (room: number) => {
    for (let i = 0; i < 6; i++) {
      let changed = false;
      act(() => void (changed = report(room)));
      if (!changed) return;
    }
    throw new Error("the table never settled");
  };
  return {
    /** Shows the table in a pane `width` wide, whose container has `room` for it. */
    show: (width: number, room: number) => {
      pane.width = width;
      given = room;
      const createNodeMock = () => ({ get offsetWidth() { return app === undefined ? 0 : Math.round(outer()); } });
      act(() => void (app === undefined ? (app = create(element(), { createNodeMock })) : app.update(element())));
      settle(room);
    },
    /** iOS turns the screen: the app hears of two widths, the second before the first's table is drawn. */
    turn: (first: number, second: number, stale: number, room: number) => {
      pane.width = first;
      act(() => app!.update(element()));
      act(() => {
        report(stale);
        pane.width = second;
        app!.update(element());
      });
      settle(room);
    },
    columns,
    total,
    scrolls: () => app!.root.findAll((n) => is(n, "ScrollView")).length > 0,
  };
};

test("a card's table draws whole after the unfolded iPhone Duo turns and the list joins it", () => {
  const t = table("card");
  t.show(669, 581);
  expect(t.columns()).toEqual([315, 77, 50]);
  t.turn(609, 525, 465, 405);
  expect(t.columns()).toBeDefined();
  expect(t.total()).toBeLessThanOrEqual(405);
  expect(t.scrolls()).toBe(false);
});

test("a bubble's table draws in its bubble after the window goes from full to half", () => {
  const t = table("bubble");
  t.show(525, 366);
  expect(t.total()).toBe(366);
  t.show(385, 261);
  expect(t.total()).toBeLessThanOrEqual(261);
  t.show(525, 366);
  expect(t.total()).toBe(366);
});

test("the same table in a report, a card and a bubble takes the room of each", () => {
  const report = table("card");
  report.show(385, 353);
  expect(report.total()).toBe(353);
  const bubble = table("bubble");
  bubble.show(385, 261);
  expect(bubble.total()).toBeLessThanOrEqual(261);
  expect(report.total()).toBe(353);
  const card = table("card");
  card.show(385, 353);
  expect(card.total()).toBe(353);
});

test("a bubble as wide as before keeps its table whole when a report saved the same one's wider room", () => {
  COLUMNS = [{ cell: 214, head: 28, word: 105 }, ...MUGS.slice(1)];
  table("card").show(387, 355);
  const bubble = table("bubble");
  bubble.show(386, 262);
  bubble.show(387, 262);
  expect(bubble.total()).toBeLessThanOrEqual(262);
  expect(bubble.scrolls()).toBe(false);
});
