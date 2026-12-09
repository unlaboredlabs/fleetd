// Your sections of chats: each change to them, and the lines the sidebar draws of them.
import { describe, expect, it } from "vitest";
import type { ChatSection, ProjectRef } from "../../../shared/contracts";
import { hiddenLast, hideChat, isHidden, moveChat, removeSection, renameSection, roomForSection, sectionLines, sectionNameProblem, sectionOf, SECTIONS_MAX } from "./sections";

const chat = (projectId: string): ProjectRef => ({ machineId: "devbox", projectId });
const section = (id: string, name: string, ...chats: string[]): ChatSection => ({ id, name, chats: chats.map(chat) });
const WORK = section("s1", "Work", "api", "web");
const HOME = section("s2", "Home", "garden");
const said = (sections: readonly ChatSection[]) => sections.map((s) => `${s.name}: ${s.chats.map((c) => c.projectId).join(" ")}`);

describe("a chat moved between your sections", () => {
  it("joins the section last, leaves its own, and is in the first that names it", () => {
    expect(said(moveChat([WORK, HOME], chat("docs"), "s2"))).toEqual(["Work: api web", "Home: garden docs"]);
    expect(said(moveChat([WORK, HOME], chat("api"), "s2"))).toEqual(["Work: web", "Home: garden api"]);
    expect(sectionOf([WORK, section("s3", "Twice", "api")], "devbox/api")?.id).toBe("s1");
  });
});

describe("a section made, renamed, moved and removed", () => {

  it("has room up to the hub's limit, counting the one its chat would leave empty", () => {
    const full = Array.from({ length: SECTIONS_MAX }, (_, i) => section(`s${String(i)}`, `S${String(i)}`, `c${String(i)}`));
    expect(roomForSection(full, chat("docs"))).toBe(false);
    expect(roomForSection(full, chat("c7"))).toBe(true);
    expect(roomForSection(full.slice(1), chat("docs"))).toBe(true);
  });

  it("keeps its id and chats through a rename, and gives its chats back when removed", () => {
    expect(renameSection([WORK, HOME], "s1", " Job ")).toEqual([{ ...WORK, name: "Job" }, HOME]);
    expect(said(removeSection([WORK, HOME], "s1"))).toEqual(["Home: garden"]);
  });
});

describe("a bot hidden and unhidden", () => {
  const HIDDEN = section("~hidden", "Hidden", "old");
  it("goes into Hidden, made last with its first bot, and leaves its own section", () => {
    expect(said(hideChat([WORK, HOME], chat("api")))).toEqual(["Work: web", "Home: garden", "Hidden: api"]);
    expect(said(hideChat([HIDDEN, WORK], chat("garden")))).toEqual(["Hidden: old garden", "Work: api web"]);
    expect(isHidden([WORK, HIDDEN], chat("old"))).toBe(true);
    expect(isHidden([WORK, HIDDEN], chat("api"))).toBe(false);
  });

  it("comes back to the top unhidden, and Hidden goes with its last bot", () => {
    expect(said(moveChat([WORK, HIDDEN], chat("old"), null))).toEqual(["Work: api web"]);
  });

  it("is in Hidden drawn last, whatever order another device sent", () => {
    expect(said(hiddenLast([HIDDEN, WORK, HOME]))).toEqual(["Work: api web", "Home: garden", "Hidden: old"]);
    const kept = [WORK, HIDDEN];
    expect(hiddenLast(kept)).toBe(kept);
  });

  it("leaves Hidden's name free for a section of yours", () => {
    expect(sectionNameProblem([HIDDEN], "Hidden")).toBeUndefined();
    expect(sectionNameProblem([WORK], "Work")).toBe("You already have a section named “Work”");
  });
});

describe("the lines the sidebar draws", () => {
  const row = (key: string, more: { section?: string; want?: boolean; unread?: boolean } = {}) => ({ key, section: more.section, unread: more.unread ?? false, ...(more.want === true ? { want: "reply" } : {}) });
  const drawn = (lines: ReturnType<typeof sectionLines<ReturnType<typeof row>>>) =>
    lines.map((l) => (l.t === "chat" ? l.row.key : `[${l.section.name}${l.folded ? " folded" : ""}${l.dot === undefined ? "" : ` ${l.dot}`}]`));
  const HIDDEN = section("~hidden", "Hidden", "old", "quiet");

  it("have Hidden last, under its own label, and no Bots label while it is the only section", () => {
    const rows = [row("api"), row("old", { section: "~hidden" }), row("quiet", { section: "~hidden" })];
    expect(drawn(sectionLines(rows, [HIDDEN], () => false))).toEqual(["api", "[Hidden]", "old", "quiet"]);
    expect(drawn(sectionLines([...rows, row("garden", { section: "s2" })], [HIDDEN, HOME], () => false))).toEqual(["[Bots]", "api", "[Home]", "garden", "[Hidden]", "old", "quiet"]);
  });

  it("have a folded Hidden's dot only for a bot that waits on you, not for a new message", () => {
    const quiet = [row("old", { section: "~hidden", unread: true })];
    expect(drawn(sectionLines(quiet, [HIDDEN], () => true))).toEqual(["[Hidden folded]"]);
    expect(drawn(sectionLines([...quiet, row("quiet", { section: "~hidden", want: true })], [HIDDEN], () => true))).toEqual(["[Hidden folded you]"]);
  });
});
