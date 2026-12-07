// Your sections of chats: each change to them, and the lines the sidebar draws of them.
import { describe, expect, it } from "vitest";
import type { ChatSection, ProjectRef } from "../../../shared/contracts";
import { moveChat, removeSection, renameSection, roomForSection, sectionOf, SECTIONS_MAX } from "./sections";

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
