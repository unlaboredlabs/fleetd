import { describe, expect, it } from "vitest";
import type { HubError } from "./desktop";
import { hubSectionStore, noPrefs, reducePrefs, sectionsOf, type PrefsAction } from "./prefs";
import type { ChatRow } from "./lists";
import {
  foldOf,
  hiddenLast,
  hideChat,
  isFolded,
  isHidden,
  labelActions,
  labelWords,
  memorySections,
  moveChat,
  nameProblem,
  sectionChoices,
  sectionLines,
  Sections,
  type Section,
  type SectionCall,
} from "./sections";


const ref = (key: string) => ({ machineId: "m1", projectId: key.slice(3) });
const work: Section = { id: "s1", name: "Work", chats: ["m1/api", "m1/site"] };
const home: Section = { id: "s2", name: "Home", chats: ["m1/garden"] };


/** A hub that holds each call until the test answers it. */
const fakeCalls = () => {
  const calls: Array<{ tool: string; input: unknown; answer: (r: unknown) => void }> = [];
  const call = ((tool: string, input: unknown) => new Promise<unknown>((answer) => calls.push({ tool, input, answer }))) as SectionCall;
  const settle = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  /** Answers the oldest call still waiting. */
  const next = async (tool: string, r: { output: unknown } | { error: Partial<HubError> }) => {
    const c = calls.shift();
    expect(c?.tool).toBe(tool);
    c?.answer("output" in r ? { ok: true, output: r.output } : { ok: false, error: { message: "", fix: "", ...r.error } });
    await settle();
    return c?.input;
  };
  return { calls, call, next, settle };
};

const hubWork = { id: "s1", name: "Work", chats: [ref("m1/api"), ref("m1/site")] };

/** Sections that have read `onHub` from the hub: this phone's copy is the hub's own list. */
const readSections = async (hub: ReturnType<typeof fakeCalls>, store = memorySections(), onHub: readonly unknown[] = [], onRefused?: (words: string) => void) => {
  const sections = new Sections(hub.call, store, onRefused);
  void sections.read();
  await hub.next("chat_sections_get", { output: { sections: onHub } });
  return sections;
};

describe("Sections", () => {

  it("takes back a change the hub refuses, with the hub's list and its words", async () => {
    const hub = fakeCalls();
    const store = memorySections();
    const said: string[] = [];
    const sections = await readSections(hub, store, [hubWork], (words) => said.push(words));
    void sections.change((now) => [...now, { ...home, name: "Work" }]);
    expect(store.saved()).toHaveLength(2);
    await hub.next("chat_sections_set", { error: { code: "invalid", message: "Two sections are named “Work”." } });
    expect(said).toEqual(["Two sections are named “Work”."]);
    expect(store.pending()).toBe(false);
    // The hub's own list is read back over what was shown.
    await hub.next("chat_sections_get", { output: { sections: [hubWork] } });
    expect(store.saved()).toEqual([work]);
    expect(hub.calls).toHaveLength(0);
  });

  it("keeps a change made offline and sends it on the next read, over what the hub has", async () => {
    const hub = fakeCalls();
    const store = memorySections();
    const said: string[] = [];
    const sections = await readSections(hub, store, [], (words) => said.push(words));
    void sections.change(() => [work]);
    await hub.next("chat_sections_set", { error: { code: "offline" } });
    expect(store.saved()).toEqual([work]);
    expect(store.pending()).toBe(true);
    expect(said).toEqual([]);
    // The link is live again: the snapshot's read sends it instead of reading.
    void sections.read();
    expect(await hub.next("chat_sections_set", { output: { sections: [hubWork] } })).toEqual({ sections: [hubWork] });
    expect(store.pending()).toBe(false);
    expect(hub.calls).toHaveLength(0);
  });
});

describe("Sections in the phone's prefs", () => {
  const HUB = "http://devbox:4790";

  it("keeps each hub's sections apart, and which wait to be sent", () => {
    let prefs = noPrefs;
    const dispatch = (a: PrefsAction) => {
      prefs = reducePrefs(prefs, a);
    };
    const store = hubSectionStore(() => prefs, dispatch, HUB);
    expect(store.saved()).toEqual([]);
    store.save([work]);
    store.setPending(true);
    expect(sectionsOf(prefs, HUB)).toEqual([work]);
    expect(sectionsOf(prefs, "http://other:4790")).toEqual([]);
    expect(store.pending()).toBe(true);
    expect(hubSectionStore(() => prefs, dispatch, "http://other:4790").pending()).toBe(false);
    // The same list again changes nothing: the list isn't drawn again for it.
    const was = prefs;
    store.save([{ ...work, chats: [...work.chats] }]);
    expect(prefs).toBe(was);
    store.setPending(false);
    expect(prefs.sectionsPending).toEqual([]);
  });
});

describe("a bot hidden and unhidden (W1358)", () => {
  const hidden: Section = { id: "~hidden", name: "Hidden", chats: ["m1/old"] };
  const said = (sections: readonly Section[]) => sections.map((s) => `${s.name}: ${s.chats.join(" ")}`);

  it("goes into Hidden, made last with its first bot, and back to the top unhidden", () => {
    expect(said(hideChat([work, home], "m1/api"))).toEqual(["Work: m1/site", "Home: m1/garden", "Hidden: m1/api"]);
    expect(said(hideChat([hidden, work], "m1/garden"))).toEqual(["Hidden: m1/old m1/garden", "Work: m1/api m1/site"]);
    expect(isHidden([work, hidden], "m1/old")).toBe(true);
    expect(said(moveChat([work, hidden], "m1/old", null))).toEqual(["Work: m1/api m1/site"]);
    expect(said(hiddenLast([hidden, work]))).toEqual(["Work: m1/api m1/site", "Hidden: m1/old"]);
  });

  it("is no place Move to Section offers, has no label menu, and leaves its name free", () => {
    expect(sectionChoices([work, hidden], "m1/old").map((c) => `${c.ticked ? "✓ " : ""}${c.label}`)).toEqual(["Work", "No Section", "New Section…"]);
    expect(labelActions("~hidden", ["s1"])).toEqual([]);
    expect(nameProblem([hidden], "Hidden")).toBeUndefined();
  });

  it("is folded until opened, which is what the phone keeps for it", () => {
    expect(isFolded([], "~hidden")).toBe(true);
    expect(foldOf("~hidden", false)).toEqual({ id: "~hidden:open", on: true });
    expect(isFolded(["~hidden:open"], "~hidden")).toBe(false);
    expect(foldOf("s1", true)).toEqual({ id: "s1", on: true });
  });

  const row = (key: string, more: Partial<Pick<ChatRow, "want" | "unread">> = {}) => ({ key, want: undefined, approvals: 0, unread: 0, muted: false, markedUnread: false, ...more }) as unknown as ChatRow;
  const drawn = (lines: ReturnType<typeof sectionLines>) => lines.map((l) => (l.t === "chat" ? l.row.key : `[${l.section.name}${l.folded ? " folded" : ""}${l.dot ? " •" : ""}]`));

  it("is drawn last, with no Bots label while it is the only section, its dot only for a bot that needs you", () => {
    const rows = [row("m1/api"), row("m1/old", { unread: 2 }), row("m1/garden")];
    expect(drawn(sectionLines(rows, [hidden], []))).toEqual(["m1/api", "m1/garden", "[Hidden folded]"]);
    expect(drawn(sectionLines(rows, [hidden, home], ["~hidden:open"]))).toEqual(["[Bots]", "m1/api", "[Home]", "m1/garden", "[Hidden]", "m1/old"]);
    const waits = [row("m1/old", { want: "reply" })];
    expect(drawn(sectionLines(waits, [hidden], []))).toEqual(["[Hidden folded •]"]);
    const label = sectionLines(waits, [hidden], []).find((l) => l.t === "section");
    expect(label?.t === "section" && labelWords(label)).toBe("Hidden, folded, 1 chat, one waits on you");
  });
});
