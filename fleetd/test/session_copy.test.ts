// The copy's pure parts (src/shared/session_copy.ts), as the node, the workspace and fleetd cloud's boxes read them:
// pieces cut at a line's end and hashed so a copy goes on from where the workspace's ends, key shapes masked, claude's
// path for a session, and a copy taken over by a new session id.
import { expect, test } from "bun:test";
import { KEY_HIDDEN, maskKeyShapes } from "../src/shared/session_copy.ts";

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
