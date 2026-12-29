// The real Claude Code goes on from the end of a long conversation. Our service gives a driver only that of one longer
// than its box can take: the line with the file's name, a note of ours, and the lines from the first message the last
// summary kept on. Told the same next message with all of a conversation and with its end, the program must ask its model
// the same, and what it saves of the end, put where the end was, must be the whole conversation again.
//
// `LONG` is such a conversation, saved by Claude Code 2.1.358 in the machine of this check: twelve messages to a
// stand-in model, two of whose answers said that the context was full, so that it summed up twice by itself. Taken out
// since are the requests it keeps beside its messages, and the texts of its prompt, tools and skills are shortened.
// `CUT` is where our service's own code (`Given`, in the service's repository) cut that file.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { must } from "../walls.ts";
import { model } from "./model.ts";
import type { Row } from "./rows.ts";
import { talk } from "./talk.ts";

export const AGENT = "claude-long";
export const SESSION = "5b0f4b7e-3c1d-4b6a-9f52-0c7d1e8a2b34";
export const LONG = readFileSync(join(import.meta.dir, "../../../../../test/fixtures/claude-sessions/2.1.358-summed-up-twice.jsonl"));
export const CUT = 45_088;
/** What the saved prompts in it say: an old request's, which no new one may repeat. */
export const OLD = "the prompt of an old request";

type Wire = Record<string, any>;
const headOf = (all: Buffer) => all.subarray(0, all.indexOf(10) + 1);
/** What our service says in the second line of an end, for who reads the file: the program must leave it alone. */
const NOTE = `${JSON.stringify({ type: "fleetd-note", note: "This file has only the newest part of this conversation." })}\n`;
const beginOf = (all: Buffer) => Buffer.concat([headOf(all), Buffer.from(NOTE)]);
export const endOf = (all: Buffer, cut: number) => Buffer.concat([beginOf(all), all.subarray(cut)]);
const NEWS = ["message-13, please", "message-14, please"];
const LATER = ["message-15, please"];
const PIN = ["result-9", "summary-2", "message-10", "answer-10", "message-12", "answer-12", ...NEWS];
const GONE = ["message-3", "message-7", "result-6"];

/** What it asked its model for its last answer: the conversation, whatever is marked for the cache. */
const said = (asked: string[]): string[] => {
  const last = asked.map((text) => JSON.parse(text || "{}") as Wire).findLast((body) => body.tools?.length && body.messages);
  must(last, "it asked its model nothing");
  return (last!.messages as Wire[]).map((message) => JSON.stringify(message, (key, value) => (key === "cache_control" ? undefined : value)));
};
const same = (asked: string[], other: string[], what: string) =>
  must(asked.join("\n") === other.join("\n"), `${what}: ${JSON.stringify([asked.filter((one) => !other.includes(one)), other.filter((one) => !asked.includes(one))]).slice(0, 4_000)}`);
/** The messages of a saved conversation, in order. */
const messages = (all: Buffer): string[] => all.toString().split("\n").slice(1, -1).map((line) => JSON.parse(line) as Wire).filter((line) => line.message).map((line) => `${line.uuid} ${JSON.stringify(line.message)}`);

export const RESUMED = "given only the end of a long conversation, it goes on as with all of it, and what it saves is the whole again";

export async function goesOn(stream: () => Promise<Duplex>, row: Row, from: Buffer, make: number, says: string[]) {
  const stand = model([]);
  const saw = { conversation: from, asked: [] };
  try {
    await talk(await stream(), row, { agent: AGENT, make, sessionId: SESSION, port: stand.port, saw, says });
    return { asked: said(stand.played.asked), saved: saw.conversation, old: stand.played.asked.some((text) => text.includes(OLD)) };
  } finally {
    stand.stop();
  }
}

export async function resumed(stream: () => Promise<Duplex>, row: Row, make = 1, all = LONG, cut = CUT): Promise<void> {
  const whole = await goesOn(stream, row, all, make, NEWS);
  const end = await goesOn(stream, row, endOf(all, cut), make + 1, NEWS);
  must(!end.old, "with the end, it repeats an old request's prompt");
  for (const what of PIN) must(end.asked.some((message) => message.includes(what)), `with the end, its model isn't told of ${what}`);
  for (const what of GONE) must(!end.asked.some((message) => message.includes(what)), `with the end, its model is told of ${what}`);
  same(end.asked, whole.asked, "with the end, its model is told something else than with the whole");

  const head = beginOf(all);
  must(end.saved.subarray(0, head.length).equals(head), "it saved another file, or without our note");
  const joined = Buffer.concat([all.subarray(0, cut), end.saved.subarray(head.length)]);
  const [before, after] = [messages(all), messages(joined)];
  must(after.slice(0, before.length).join("\n") === before.join("\n"), "what was said before isn't all in what it saved, put where the end was");
  must(NEWS.every((news) => after.slice(before.length).some((message) => message.includes(news))), "it didn't save what was new");
  // As on the way back to a computer: it goes on from that as from the one that was never cut.
  const [there, here] = [await goesOn(stream, row, whole.saved, make + 2, LATER), await goesOn(stream, row, joined, make + 3, LATER)];
  for (const what of [...PIN, ...LATER]) must(here.asked.some((message) => message.includes(what)), `with the two put together, its model isn't told of ${what}`);
  same(here.asked, there.asked, "with the two put together, its model is told something else than with one never cut");
}
