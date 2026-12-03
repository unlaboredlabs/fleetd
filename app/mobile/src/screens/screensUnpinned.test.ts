// A phone's height is precious: a chat's screens take none of it. Only one asking for the person now has a card, a row
// of the thread where it asked, scrolling away with it (screen.ts chatScreens); while any is live, only a mark beside
// the title (in the bar, which floats anyway) says so. No screen card in the thread's pinned slots: the list's header
// (the newest end, over the composer), its footer (the top, under the bar), or the screen around the list.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (f: string): string => readFileSync(join(import.meta.dirname, f), "utf8");
const chat = read("Chat.tsx");
const cards = read("ScreenCards.tsx");

/** The JSX a prop of the thread's FlatList holds, up to the next prop of it. */
const prop = (name: string): string => {
  const at = chat.indexOf(`${name}={`);
  expect(at).toBeGreaterThan(-1);
  const rest = chat.slice(at + name.length + 2);
  const next = rest.search(/\n {14}(\/\/|\{\.\.\.|[A-Za-z]+=)/u);
  return rest.slice(0, next);
};

const SCREEN_PARTS = /<(ScreenRow|ScreensLive|ScreenCardView|ScreenStrip)\b/u;

describe("a chat's live screens on the phone", () => {
  it("draws no screen card in the thread's pinned slots, over the composer or under the bar", () => {
    const header = prop("ListHeaderComponent");
    const footer = prop("ListFooterComponent");
    // Read whole: the composer's room ends the header, the older messages' spinner the footer.
    expect(header).toContain("composerHeight + TURN_BAND");
    expect(footer).toContain("<SkeletonThread />");
    expect(header).not.toMatch(SCREEN_PARTS);
    expect(footer).not.toMatch(SCREEN_PARTS);
  });

  it("draws a screen's card only as a row of the thread, and only for one asking for the person now", () => {
    expect(chat.match(/<ScreenRow\b/gu)).toEqual(["<ScreenRow"]);
    expect(chat).toMatch(/withScreens\(threadRows\([^\n]*screenTimes/u);
    expect(chat).toMatch(/const screenTimes = useMemo\(\(\) => \([^\n]*chatScreens\(screens\)\)/u);
    const row = chat.slice(chat.indexOf("function RowView("), chat.indexOf("function RowView(") + 4000);
    expect(row).toMatch(/if \(row\.t === "screen"\) return <ScreenRow chatKey=\{chatKey\} sessionId=\{row\.sessionId\} \/>/u);
  });

  it("says which are live only in the title's bar, the one place it draws their mark", () => {
    expect(chat.match(/<ScreensLive\b/gu)).toEqual(["<ScreensLive"]);
    const title = chat.slice(chat.indexOf("function ChatTitle("), chat.indexOf("interface RowProps"));
    expect(title).toContain("<ScreensLive chatKey={chatKey} />");
  });

  it("has no strip of live screens left to pin", () => {
    expect(cards).not.toMatch(/export const ScreenStrip\b/u);
    expect(chat).not.toMatch(/\bScreenStrip\b/u);
  });
});
