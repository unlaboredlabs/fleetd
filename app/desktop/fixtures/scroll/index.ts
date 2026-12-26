// A busy bot's chat to scroll through (W733): a long history with pictures, image blocks, code and lists, its older
// pages answering after 300 ms as a hub over the network does.
import fs from "node:fs";
import { firstProject, writeChat, type Draft, type Ref } from "../kit/chat.ts";
import { longChat } from "../kit/chatText.ts";
import { Fixture } from "../kit/fixture.ts";
import { defineGroup } from "../kit/group.ts";
import { arr, obj } from "../kit/stress.ts";
import { asText, isObject } from "../kit/json.ts";

const shot = (name: string) => fs.readFileSync(new URL(`../sessions/media/${name}.jpg`, import.meta.url));
// Landscape, as most screenshots are: a portrait picture in an image block lets its caption's line run out sideways (a
// finding of its own, not this fixture's point).
const SHOTS = ["checkout", "shopApp", "macDesktop", "linuxDesktop", "product", "payDashboard"] as const;

/** How many messages the chat holds. */
const HISTORY = 600;
/** Once QA has opened the chat and scrolled up (settled at SETTLE_MS), long enough to see. */
const SETTLE_MS = 3_000;
/** An older page's answer time. */
const OLDER_MS = 300;

/** The long diff's lines: more than a diff block shows before "Show all". */
const FOLD_LINES = 120;

const block = (id: string, caption: string) => ({ v: 1, kind: "image", attachmentId: id, caption });

/** The history: chat-long's lines, every 9th lead message with a picture and every 13th with an image block. */
const drafts = (): { drafts: Draft[]; blocks: { id: string; name: string }[] } => {
  const blocks: { id: string; name: string }[] = [];
  let lead = 0;
  const out = longChat(HISTORY).map((l, i): Draft => {
    if (l.from === "you") return { author: "human", text: l.text };
    lead++;
    const name = SHOTS[i % SHOTS.length] ?? "checkout";
    if (lead % 9 === 0) return { author: "lead", text: l.text, attachments: [{ name: `${name}.jpg`, mime: "image/jpeg", data: shot(name) }] };
    if (lead % 13 === 0) {
      const id = `F${String(500 + blocks.length + 1)}`;
      blocks.push({ id, name });
      const intro = l.text;
      const b = block(id, `The ${name} screen after the change`);
      const text = `${intro}\n\n\`\`\`fleetd-block\n${JSON.stringify(b)}\n\`\`\``;
      return { author: "lead", text, parts: [{ start: 0, end: intro.length }, { start: intro.length + 2, end: text.length, block: b }] };
    }
    if (lead % 17 === 0) return { author: "system", text: `Agent T${String(4000 + i)} opened a PR for ${l.text.slice(0, 30)}…` };
    return { author: "lead", text: l.text };
  });
  // A long diff a dozen messages from the end, its first lines shown and the rest one press away (QA's chat~fold).
  const intro = "The whole change, for the record:";
  const diff = { v: 1, kind: "diff", title: "Totals", files: [{ path: "src/receipt/totals.ts", hunks: [`@@ -0,0 +1,${String(FOLD_LINES)} @@\n${Array.from({ length: FOLD_LINES }, (_, i) => `+const line${String(i + 1)} = ${String(i + 1)};`).join("\n")}`] }] };
  const text = `${intro}\n\n\`\`\`fleetd-block\n${JSON.stringify(diff)}\n\`\`\``;
  out.splice(out.length - 12, 0, { author: "lead", text, parts: [{ start: 0, end: intro.length }, { start: intro.length + 2, end: text.length, block: diff }] });
  return { drafts: out, blocks };
};

const answerPicture = (f: Fixture, ref: Ref, id: string, name: string) => {
  const data = shot(name);
  f.answer("attachment_get", { projectRef: { ...ref }, attachmentId: id }, { attachmentId: id, name: `${name}.jpg`, mime: "image/jpeg", bytes: data.length, dataB64: data.toString("base64") });
};

const still = (base: Fixture): Fixture => {
  const f = Fixture.from(base, "scroll-still", "The busy chat's history alone: pictures, image blocks and code, older pages answering after 300 ms, nothing arriving.");
  const ref = firstProject(f);
  const { drafts: history, blocks } = drafts();
  writeChat(f, ref, history);
  for (const b of blocks) answerPicture(f, ref, b.id, b.name);
  // Older pages take a moment, as over the network.
  for (const a of f.answers("chat_history")) if (a.input?.["before"] !== undefined) f.answer("chat_history", a.input, a.output, OLDER_MS);
  f.settleAt(SETTLE_MS);
  return f;
};

/** A JPEG's width and height in pixels, from its frame header. */
const jpegSize = (data: Buffer): { width: number; height: number } => {
  for (let i = 2; i + 9 < data.length; i += 2 + data.readUInt16BE(i + 2)) {
    const marker = data[i + 1] ?? 0;
    if (marker >= 0xc0 && marker <= 0xc2) return { width: data.readUInt16BE(i + 7), height: data.readUInt16BE(i + 5) };
  }
  throw new Error("no JPEG frame header");
};

/** A cloud workspace's round trip, ms: what a chat's read takes in scroll-open, for the bots but the first. */
export const OPEN_READ_MS = 150;
/** What billing's machine takes to list its working copies in scroll-open: Settings › Bots shows without waiting for it. */
export const MACHINE_READ_MS = 2_000;

/**
 * The busy chat's history in billing's chat, the window opening on storefront's, and every read of the other bots'
 * chats and pictures taking a cloud round trip: perf/run.ts opens each from the sidebar, cold and again, and counts
 * the frames drawn with no messages and how far anything on screen moved.
 */
const opening = (base: Fixture): Fixture => {
  const f = Fixture.from(base, "scroll-open", "The busy chat's history in billing's chat, opened from storefront's, each read of another bot's chat or picture answering after a cloud round trip (perf/run.ts's chat opens).");
  const first = firstProject(f);
  const projects = arr(f.snapshot?.["projects"]).filter(isObject);
  const billing = projects.find((p) => p["title"] === "billing") ?? {};
  const ref = { machineId: asText(billing["machineId"]), projectId: asText(billing["projectId"]) };
  const { drafts: history, blocks } = drafts();
  writeChat(f, ref, history);
  for (const b of blocks) answerPicture(f, ref, b.id, b.name);
  // Each picture with its size, as the hub sends it once the message is final: the app keeps its box from the start.
  const named = new Map(blocks.map((b) => [b.id, b.name]));
  for (const a of f.answers("chat_history"))
    for (const m of arr(obj(a.output)["messages"]).filter(isObject)) {
      for (const file of arr(m["attachments"]).filter(isObject)) Object.assign(file, jpegSize(shot(asText(file["name"]).replace(/\.jpg$/u, ""))));
      for (const part of arr(m["parts"]).filter(isObject)) {
        const block = obj(part["block"]);
        const name = named.get(asText(block["attachmentId"]));
        if (name !== undefined) Object.assign(block, jpegSize(shot(name)));
      }
    }
  for (const tool of ["chat_history", "attachment_get"])
    for (const a of f.answers(tool)) if (obj(a.input?.["projectRef"])["projectId"] !== first.projectId) f.answer(tool, a.input, a.output, OPEN_READ_MS);
  // Settings › Bots › billing (perf/run.ts botSettingsOpen): the workspace answers its settings after a round trip; its
  // machine, asked for its working copies beside, after MACHINE_READ_MS.
  const settings = obj(obj(f.answers("project_settings_get").find((a) => obj(a.input)["projectId"] === ref.projectId)?.output)["settings"]);
  f.answer("project_settings_get", { ...ref, machine: false }, { settings }, OPEN_READ_MS);
  f.answer("project_settings_get", { ...ref }, { settings: { ...settings, worktrees: { dir: "/home/dev/.fleetd/node/worktrees/billing", worktrees: [] } } }, MACHINE_READ_MS);
  if (f.state.phase === "live") f.state = { ...f.state, features: [...(f.state.features ?? []), "settings_quick"] };
  return f;
};

export default defineGroup({
  fixtures: (base) => [
    still(base("chat-long")),
    opening(base("chat-long")),
  ],
});
