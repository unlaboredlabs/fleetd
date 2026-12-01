// The link's state never takes room on a screen: it is words in the title's place (and a spinner in the bar), so the
// list or thread under it stays where it is from the first frame, through a reconnect, to the next refresh.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LINK_GRACE_MS, linkStatus, unreachable } from "./link";

const SRC = import.meta.dirname;

const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sources(join(dir, e.name)) : e.name.endsWith(".tsx") ? [join(dir, e.name)] : []));

describe("linkStatus", () => {
  it("says nothing while live or before pairing", () => {
    expect(linkStatus({ phase: "live", hub: "h", protocol: 1 })).toBeUndefined();
    expect(linkStatus({ phase: "unpaired" })).toBeUndefined();
  });

  it("says Connecting… with a spinner while it dials, the first time or again", () => {
    expect(linkStatus({ phase: "connecting", hub: "h", attempt: 0 })).toEqual({ text: "Connecting…", busy: true });
    expect(linkStatus({ phase: "retrying", hub: "h", reason: "The hub can't be reached", retryAt: 0 })).toEqual({ text: "Connecting…", busy: true });
  });

  it("says Not Connected, still, once the key is refused", () => {
    expect(linkStatus({ phase: "refused", hub: "h", message: "The workspace refused the key." })).toEqual({ text: "Not Connected", busy: false });
  });
});

describe("the link's indicator", () => {
  const files = sources(SRC).map((f) => [f.slice(SRC.length + 1), readFileSync(f, "utf8")] as const);

  it("takes no layout space: no screen draws a connection bar or banner in its content", () => {
    for (const [name, text] of files) expect(text, name).not.toMatch(/Connection(Banner|Line)\b|connectionWords/u);
  });

  it("is the header's: the title's words and an item in the bar, set through the screen's options", () => {
    const hook = files.find(([name]) => name === "screens/linkHeader.tsx")?.[1] ?? "";
    expect(hook).toMatch(/navigation\.setOptions\(\{\s*title: text \?\? title,/u);
    expect(hook).toMatch(/unstable_headerLeftItems/u);
    expect(hook).toMatch(/headerLeft: /u);
    // It returns nothing to draw in the screen: a hook, not a view.
    expect(hook).toMatch(/\): void => \{/u);
  });

  it("is the chat list's title, which has none while there is nothing to say (hubWord.ts), with the spinner beside its words while it dials", () => {
    const chats = files.find(([name]) => name === "screens/Chats.tsx")?.[1] ?? "";
    // With no word from the hub, a newer build waiting in TestFlight may stand there (appBuild.ts), else nothing.
    expect(chats).toContain('title: text ?? buildTitle?.title ?? ""');
    expect(chats).toMatch(/headerTitle: \(\) =>\s+text === undefined \? \(\s+buildTitle === undefined \? null : <BuildButton words=\{buildTitle\} onPress=\{onBuild\} \/>/u);
    expect(chats).toMatch(/function BuildButton[\s\S]*?<Pressable onPress=\{onPress\} accessibilityRole="link"/u);
    // A tap on the word opens Settings, where Update says what happened.
    expect(chats).toMatch(/\) : \(\s+<WordButton text=\{text\} busy=\{busy\} color=\{color\} spinner=\{t\.secondary\} onPress=\{openSettings\} \/>/u);
    expect(chats).toMatch(/function WordButton[\s\S]*?<Pressable onPress=\{onPress\}[\s\S]*?accessibilityHint="Opens Settings"/u);
    // Beside the chat on iOS, the list's own top bar holds the same word, or the build's (BesideBars.tsx).
    expect(chats).toMatch(/titleWord !== undefined \? \(\s+<WordButton [\s\S]*?\) : buildTitle !== undefined \? \(\s+<BuildButton words=\{buildTitle\} onPress=\{onBuild\} \/>/u);
    expect(chats).toContain('meAvatar(state.meName, paired.hubName, link === undefined ? "live" : state.hub.phase, link?.restart === true ? link.text : undefined)');
    expect(chats).toContain('{busy ? <ActivityIndicator size="small" color={spinner} /> : null}');
  });

  it("is a ring round the avatar on the folded iPhone Duo, never the title there: a title brings back the hidden bar and pushes the list down", () => {
    const chats = files.find(([name]) => name === "screens/Chats.tsx")?.[1] ?? "";
    expect(chats).toContain("const titleWord = strip === undefined ? word : undefined;");
    expect(chats).toContain("const says = strip === undefined ? {} : stripSays(kept.current);");
    expect(chats).toContain('<MeRing key={says.ring} strip={strip} reduce={reduce} still={says.ring === "still"} color={wordColor} label={kept.current.text} />');
    // VoiceOver reads the ring as its own picture: Connecting…, Not Updated, Not Connected.
    expect(chats).toMatch(/accessible\s+accessibilityRole="image"\s+accessibilityLabel=\{label\}/u);
    // The capsule once per hub state, kept on this phone: not at each fold or launch.
    expect(chats).toContain("if (tellKey === undefined || says.words === undefined || prefs.told[paired.hub] === tellKey) return;");
    // The words, for a moment, over the list: absolute too.
    expect(chats).toMatch(/capsuleAt: \{ position: "absolute"/u);
    // Absolute, so it takes no room from the list.
    expect(chats).toMatch(/ring: \{ position: "absolute"/u);
  });

  it("waits two seconds before it says so: a wake's redial doesn't flash Connecting… on every resume", () => {
    expect(LINK_GRACE_MS).toBe(2000);
  });
});

describe("unreachable", () => {
  it("says so once a try failed, and while the next one dials, not on the first dial", () => {
    expect(unreachable({ phase: "connecting", hub: "http://devbox:4790", attempt: 0 })).toBe(false);
    expect(unreachable({ phase: "retrying", hub: "http://devbox:4790", reason: "Can't reach http://devbox:4790", retryAt: 1 })).toBe(true);
    expect(unreachable({ phase: "connecting", hub: "http://devbox:4790", attempt: 1 })).toBe(true);
    expect(unreachable({ phase: "live", hub: "http://devbox:4790", protocol: 1 })).toBe(false);
  });
});
