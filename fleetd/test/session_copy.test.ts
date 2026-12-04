// The copy's pure parts (src/shared/session_copy.ts), as the node, the workspace and fleetd cloud's boxes read them:
// pieces cut at a line's end and hashed so a copy goes on from where the workspace's ends, key shapes masked, claude's
// path for a session, and a copy taken over by a new session id.
import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { sessionFile } from "../src/node/runner/claude.ts";
import { copyPiece, KEY_HIDDEN, maskKeyShapes, rehomeTranscript, SESSION_COPY_PIECE, sessionFileAt, wholeLines } from "../src/shared/session_copy.ts";

const bytes = (s: string) => new TextEncoder().encode(s);
const sha = (s: Uint8Array) => new Bun.CryptoHasher("sha256").update(s).digest("hex");

test("only whole lines are copied", () => {
  expect(new TextDecoder().decode(wholeLines(bytes("a\nb\nc")))).toBe("a\nb\n");
  expect(wholeLines(bytes("no newline yet")).length).toBe(0);
});

test("a piece goes on from what the workspace holds while it is the start, else from 0", () => {
  const all = bytes("one\ntwo\nthree\n");
  const whole = copyPiece(all);
  expect(whole).toEqual({ offset: 0, end: all.length, sha256: sha(all), more: false });
  expect(copyPiece(all, { offset: 4, sha256: sha(all.subarray(0, 4)) })).toEqual({ offset: 4, end: all.length, sha256: sha(all), more: false });
  expect(copyPiece(all, { offset: 4, sha256: "x" }).offset).toBe(0);
  // A copy longer than the text now (the file was cut): from 0.
  expect(copyPiece(all, { offset: all.length + 1, sha256: sha(all) }).offset).toBe(0);
});

test("a piece is cut at a line's end within SESSION_COPY_PIECE, and says more is left", () => {
  const lineOf = "x".repeat(1023) + "\n";
  const all = bytes(lineOf.repeat((SESSION_COPY_PIECE / 1024) * 2 + 3));
  const first = copyPiece(all);
  expect(first.offset).toBe(0);
  expect(first.end).toBe(SESSION_COPY_PIECE);
  expect(first.more).toBe(true);
  const second = copyPiece(all, { offset: first.end, sha256: first.sha256 });
  expect(second.offset).toBe(first.end);
  expect(second.end).toBe(2 * SESSION_COPY_PIECE);
  const third = copyPiece(all, { offset: second.end, sha256: second.sha256 });
  expect(third).toMatchObject({ end: all.length, more: false, sha256: sha(all) });
  // One line longer than a piece goes in pieces of its own.
  const long = bytes(`${"y".repeat(SESSION_COPY_PIECE + 10)}\n`);
  expect(copyPiece(long)).toMatchObject({ end: SESSION_COPY_PIECE, more: true });
});

test("well-known key shapes are masked, and a JSON line stays JSON", () => {
  const keys = [
    `sk-ant-api03-${"madeUp".repeat(6)}`,
    `ghp_${"MadeUpTok".repeat(5)}`,
    `github_pat_${"Made_Up0".repeat(8)}`,
    "AKIAMADEUPEXAMPLE123",
    `AIza${"MadeUp_Key-".repeat(3)}xx`,
    `xoxb-${"1234567890"}-madeup`,
    `sk_live_${"MadeUp0".repeat(4)}`,
    `eyJ${"hbGciOiJIUzI1"}.eyJ${"zdWIiOiIxMjM0"}.${"SflKxwRJSMeKKF2QT4"}`,
  ];
  for (const key of keys) {
    const masked = maskKeyShapes(JSON.stringify({ out: `token: ${key} done` }));
    expect(masked).not.toContain(key);
    expect(JSON.parse(masked)).toEqual({ out: `token: ${KEY_HIDDEN} done` });
  }
  // Just after a JSON escape: a key that starts a line of output, or one the Read tool numbered.
  for (const key of keys) {
    const nested = [
      // What `gh api` prints of a comment with the key on a line of its own: JSON text, then filed as a string.
      JSON.stringify({ body: `Here is the token:\r\n${key}\r\nthanks` }),
      // An MCP tool's answer, one level deeper again.
      JSON.stringify([{ type: "text", text: JSON.stringify({ result: `line one\n${key}` }) }]),
      // A command the lead typed that prints an escape before it.
      `printf 'A=1\\n${key}\\n' > .env`,
      // Coloured output: a colour code just before it, and the same output as JSON text, and a control character.
      `token: \x1b[1;32m${key}\x1b[0m`,
      JSON.stringify({ out: `\x1b[33m${key}\x1b[0m` }),
      JSON.stringify({ out: `\x01${key}` }),
      `printf '\\033[32m${key}\\e[0m'`,
    ];
    for (const out of [`.env:\nA=1\n${key}\n`, `     1\t${key}`, `"${key}"`, ...nested]) {
      const masked = maskKeyShapes(JSON.stringify({ out }));
      expect(masked).not.toContain(key);
      expect(JSON.parse(masked).out).toBe(out.replace(key, KEY_HIDDEN));
    }
  }
  // A line that isn't JSON is masked as text.
  expect(maskKeyShapes(`plain ${keys[0]}\n`)).toBe(`plain ${KEY_HIDDEN}\n`);
  // Plain words, shas and ids are left alone.
  const plain = JSON.stringify({ out: "commit 95d29aaa8368be402fd37da3676fc007a4447fba, task-runner, sk-short" });
  expect(maskKeyShapes(plain)).toBe(plain);
});

test("claude's path for a session is the node's, for a resolved folder", () => {
  expect(sessionFileAt("/home/u/.claude", "/work/my repo", "abc")).toBe("/home/u/.claude/projects/-work-my-repo/abc.jsonl");
  const real = realpathSync(tmpdir());
  expect(sessionFileAt("/c", real, "id")).toBe(sessionFile("/c", real, "id")!);
  expect(sessionFileAt("/c", `/${"a".repeat(220)}`, "id")).toBeUndefined();
});

test("a copy taken over by a new session id names it in each record, and keeps every other byte", () => {
  const text = [
    JSON.stringify({ type: "user", sessionId: "old", uuid: "u1", message: { content: "say sessionId" } }),
    "not json",
    JSON.stringify({ type: "summary", summary: "no id here" }),
    JSON.stringify({ type: "assistant", sessionId: "old", parentUuid: "u1" }),
    "",
  ].join("\n");
  const moved = rehomeTranscript(text, "new");
  const lines = moved.split("\n");
  expect(JSON.parse(lines[0]!)).toEqual({ type: "user", sessionId: "new", uuid: "u1", message: { content: "say sessionId" } });
  expect(lines[1]).toBe("not json");
  expect(lines[2]).toBe(text.split("\n")[2]);
  expect(JSON.parse(lines[3]!).sessionId).toBe("new");
  expect(lines[4]).toBe("");
  expect(rehomeTranscript(moved, "new")).toBe(moved);
});

test("an image's base64 data is left alone, though it may look like a key", () => {
  const data = `iVBOR+AIza${"MadeUp_Key-".repeat(3)}xx/sk-ant-${"madeUp".repeat(6)}`;
  const line = JSON.stringify({
    message: { content: [{ type: "image", source: { type: "base64", media_type: "image/png", data } }] },
    toolUseResult: { type: "image", file: { base64: data, type: "image/png" } },
  });
  expect(maskKeyShapes(`${line}\n`)).toBe(`${line}\n`);
});

test("a thinking block's signature and a redacted one's data are left alone, so the resumed session's API call takes them", () => {
  const opaque = `Eq0B+AIza${"MadeUp_Key-".repeat(3)}xx/sk-ant-${"madeUp".repeat(6)}`;
  const line = JSON.stringify({
    type: "assistant",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "plan the release", signature: opaque },
        { type: "redacted_thinking", data: opaque },
      ],
    },
  });
  expect(maskKeyShapes(`${line}\n`)).toBe(`${line}\n`);
  // A field of the same name elsewhere is text: masked.
  const other = JSON.stringify({ toolUseResult: { type: "text", data: `sk-ant-${"madeUp".repeat(6)}`, signature: `ghp_${"MadeUpTok".repeat(5)}` } });
  expect(JSON.parse(maskKeyShapes(other)).toolUseResult).toEqual({ type: "text", data: KEY_HIDDEN, signature: KEY_HIDDEN });
});

test("a thinking block whose text holds a key goes whole, signature and all; the rest of the turn stays", () => {
  const key = `ghp_${"MadeUpTok".repeat(5)}`;
  const record = (content: unknown[]) => JSON.stringify({ type: "assistant", message: { role: "assistant", content } });
  const clean = { type: "thinking", thinking: "plan the release", signature: "EqSig0" };
  const keyed = { type: "thinking", thinking: `the token is ${key}`, signature: "EqSig1" };
  const said = { type: "text", text: "Done." };
  const out = JSON.parse(maskKeyShapes(record([clean, keyed, said]))).message.content;
  expect(out).toEqual([clean, said]);
  // A thinking block the caller's own finder flags (one of the bot's values) goes too; a clean one stays byte for byte.
  const line = record([{ type: "thinking", thinking: "use made-up-value-7Qp here", signature: "EqSig2" }, said]);
  expect(JSON.parse(maskKeyShapes(line, (t) => t.includes("made-up-value-7Qp"))).message.content).toEqual([said]);
  expect(maskKeyShapes(record([clean, said]), (t) => t.includes("made-up-value-7Qp"))).toBe(record([clean, said]));
});

test("a record left with no block goes, and the records under it hang where it hung", () => {
  const key = `sk-ant-${"madeUp".repeat(6)}`;
  const rec = (uuid: string, parentUuid: string | null, content: unknown[]) =>
    JSON.stringify({ type: "assistant", uuid, parentUuid, sessionId: "s", message: { id: "m1", role: "assistant", content } });
  const lines = [
    rec("u1", null, [{ type: "text", text: "hi" }]),
    // Claude files each block of a turn as a record of its own: two thinking blocks holding the key, then the answer.
    rec("u2", "u1", [{ type: "thinking", thinking: `try ${key}`, signature: "S2" }]),
    rec("u3", "u2", [{ type: "thinking", thinking: `still ${key}`, signature: "S3" }]),
    rec("u4", "u3", [{ type: "text", text: "Done." }]),
    rec("u5", "u4", [{ type: "text", text: "And more." }]),
    "",
  ].join("\n");
  const out = maskKeyShapes(lines).split("\n");
  expect(out).toHaveLength(4);
  expect(out[0]).toBe(lines.split("\n")[0]);
  expect(JSON.parse(out[1]!)).toMatchObject({ uuid: "u4", parentUuid: "u1", message: { content: [{ type: "text", text: "Done." }] } });
  expect(out[2]).toBe(lines.split("\n")[4]);
  expect(out[3]).toBe("");
  expect(maskKeyShapes(lines)).not.toContain(key);
  // A copy goes on from what the workspace holds: each line's result is the same with the text cut after it.
  const cut = lines.split("\n").slice(0, 4).join("\n");
  expect(maskKeyShapes(lines).startsWith(maskKeyShapes(cut))).toBe(true);
});

test("a turn the machine left unfinished, whose thinking held a key, is cut: the copy ends on the person's message", () => {
  const key = `sk-ant-${"madeUp".repeat(6)}`;
  const user = (uuid: string, parentUuid: string | null, content: unknown) => JSON.stringify({ type: "user", uuid, parentUuid, message: { role: "user", content } });
  const said = (uuid: string, parentUuid: string, content: unknown[]) => JSON.stringify({ type: "assistant", uuid, parentUuid, message: { role: "assistant", content } });
  const done = [
    user("u1", null, "what's left for the release?"),
    said("a1", "u1", [{ type: "thinking", thinking: "check the branch", signature: "S1" }]),
    said("a2", "a1", [{ type: "text", text: "Only the changelog." }]),
  ];
  const unfinished = [
    user("u2", "a2", "ship it"),
    said("a3", "u2", [{ type: "thinking", thinking: `deploy with ${key}`, signature: "S3" }]),
    said("a4", "a3", [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "deploy" } }]),
  ];
  const text = (lines: string[]) => `${lines.join("\n")}\n`;
  // Mid-turn: a tool call, with or without its result yet. The message stays, so the moved lead answers it.
  const cut = text([...done, unfinished[0]!]);
  expect(maskKeyShapes(text([...done, ...unfinished]))).toBe(cut);
  const result = user("u3", "a4", [{ type: "tool_result", tool_use_id: "t1", content: "deployed" }]);
  expect(maskKeyShapes(text([...done, ...unfinished, result]))).toBe(cut);
  // Once the turn ends with its answer, only the thinking goes, and the copy holds the cut one as its start.
  const finished = text([...done, ...unfinished, result, said("a5", "u3", [{ type: "text", text: "Shipped." }])]);
  const whole = maskKeyShapes(finished);
  expect(whole.startsWith(cut)).toBe(true);
  expect(whole).toContain("Shipped.");
  expect(whole).not.toContain(key);
  expect(whole.split("\n")).toHaveLength(8);
  // An unfinished turn whose thinking held nothing stays as it is.
  const clean = text([...done, user("u2", "a2", "ship it"), said("a3", "u2", [{ type: "tool_use", id: "t1", name: "Bash", input: {} }])]);
  expect(maskKeyShapes(clean)).toBe(clean);
});

test("a message the person sent while the lead worked stays in a cut copy, and doesn't hide the turn's lost thinking", () => {
  const key = `sk-ant-${"madeUp".repeat(6)}`;
  const rec = (type: string, uuid: string, parentUuid: string | null, content: unknown, more: Record<string, unknown> = {}) =>
    JSON.stringify({ type, uuid, parentUuid, ...more, message: { role: type, content } });
  const lines = [
    rec("user", "u1", null, "ship it"),
    rec("assistant", "a1", "u1", [{ type: "thinking", thinking: `deploy with ${key}`, signature: "S1" }]),
    rec("assistant", "a2", "a1", [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "deploy" } }]),
    rec("user", "u2", "a2", [{ type: "tool_result", tool_use_id: "t1", content: "deployed" }]),
    rec("user", "u3", "u2", "also bump the version", { turnOrigin: "sdk" }),
    rec("assistant", "a3", "u3", [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "bump" } }]),
    rec("user", "u4", "a3", [{ type: "text", text: "[Request interrupted by user]" }]),
  ];
  const out = maskKeyShapes(`${lines.join("\n")}\n`);
  const records = out.trimEnd().split("\n").map((l) => JSON.parse(l));
  // No tool call is left without its thinking: claude's answer so far and its results went, the person's words stayed.
  expect(records.some((r) => r.message.content[0]?.type === "tool_use" || r.message.content[0]?.type === "tool_result")).toBe(false);
  expect(records.map((r) => [r.uuid, r.parentUuid])).toEqual([["u1", null], ["u3", "u1"], ["u4", "u3"]]);
  expect(out.startsWith(`${lines[0]}\n`)).toBe(true);
  expect(out).not.toContain(key);
  // Taken just after the person's message, before claude's next record: the same.
  const early = maskKeyShapes(`${lines.slice(0, 5).join("\n")}\n`).trimEnd().split("\n").map((l) => JSON.parse(l));
  expect(early.map((r) => [r.uuid, r.parentUuid])).toEqual([["u1", null], ["u3", "u1"]]);
});

test("a message claude filed as a queued command while the lead worked stays in a cut copy too", () => {
  const key = `sk-ant-${"madeUp".repeat(6)}`;
  const rec = (type: string, uuid: string, parentUuid: string | null, content: unknown) =>
    JSON.stringify({ type, uuid, parentUuid, message: { role: type, content } });
  const queued = (uuid: string, parentUuid: string, prompt: string) =>
    JSON.stringify({ type: "attachment", uuid, parentUuid, attachment: { type: "queued_command", prompt, commandMode: "prompt", hostsOwnTurn: true } });
  const lines = [
    rec("user", "u1", null, "ship it"),
    rec("assistant", "a1", "u1", [{ type: "thinking", thinking: `deploy with ${key}`, signature: "S1" }]),
    rec("assistant", "a2", "a1", [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "deploy" } }]),
    rec("user", "u2", "a2", [{ type: "tool_result", tool_use_id: "t1", content: "deployed" }]),
    queued("q1", "u2", "also bump the version"),
    rec("assistant", "a3", "q1", [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "bump" } }]),
  ];
  const out = maskKeyShapes(`${lines.join("\n")}\n`);
  expect(out).toContain("also bump the version");
  expect(out).not.toContain(key);
  const records = out.trimEnd().split("\n").map((l) => JSON.parse(l));
  expect(records.map((r) => [r.uuid, r.parentUuid])).toEqual([["u1", null], ["q1", "u1"]]);
  expect(records[1].attachment).toEqual({ type: "queued_command", prompt: "also bump the version", commandMode: "prompt", hostsOwnTurn: true });
  // Queued after a finished answer, it opens the turn: the answer before it stays.
  const after = [
    rec("user", "u0", null, "what's left?"),
    rec("assistant", "a0", "u0", [{ type: "text", text: "Only the changelog." }]),
    queued("q0", "a0", "ship it"),
    rec("assistant", "a1", "q0", [{ type: "thinking", thinking: `deploy with ${key}`, signature: "S1" }]),
    rec("assistant", "a2", "a1", [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "deploy" } }]),
  ];
  expect(maskKeyShapes(`${after.join("\n")}\n`)).toBe(`${after.slice(0, 3).join("\n")}\n`);
});
