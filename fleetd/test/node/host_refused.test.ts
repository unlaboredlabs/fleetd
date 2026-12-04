// The session host takes a refused turn out of the conversation before claude resumes it (src/node/runner/host/
// refused.ts): with it there, claude sends the refused request again and is refused again on every later turn.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withoutRefused } from "../../src/node/runner/host/refused.ts";
import { claudeSessionFile } from "../../src/node/sessions/state.ts";

const ID = "00000000-0000-4000-8000-0000000000aa";
let dir: string;
let config: string;
let cwd: string;
let logged: string[];

beforeEach(() => {
  dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "host-refused-"));
  config = join(dir, "config");
  cwd = join(dir, "work");
  mkdirSync(cwd);
  logged = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const file = () => claudeSessionFile(config, realpathSync(cwd), ID);
function write(lines: object[]): void {
  mkdirSync(join(file(), ".."), { recursive: true });
  writeFileSync(file(), lines.map((l) => `${JSON.stringify(l)}\n`).join(""), { mode: 0o600 });
}
const run = (args: string[]) => withoutRefused({ CLAUDE_CONFIG_DIR: config }, args, cwd, (l) => logged.push(l));

const asked = (text: string, uuid: string) => ({ type: "user", uuid, isSidechain: false, message: { role: "user", content: text } });
const answered = (text: string, uuid: string) => ({
  type: "assistant",
  uuid,
  isSidechain: false,
  message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "thinking", thinking: "t", signature: "c2ln" }, { type: "text", text }] },
});
// As claude 2.1.332 writes a refused turn: its notice, then its synthetic error with the API's stop reason.
const refused = (uuid: string) => [
  { type: "system", subtype: "model_refusal_no_fallback", uuid: `${uuid}-n`, api_refusal_category: "reasoning_extraction", content: "declined" },
  {
    type: "assistant",
    uuid,
    isSidechain: false,
    error: "invalid_request",
    isApiErrorMessage: true,
    message: { role: "assistant", model: "<synthetic>", stop_reason: "refusal", content: [{ type: "text", text: "API Error: declined" }] },
  },
];

test("a resume takes the refused turn out of the conversation, and leaves every turn before it as it was", () => {
  write([asked("hello", "u1"), answered("hi", "a1"), asked("go on", "u2"), ...refused("a2")]);
  const before = readFileSync(file(), "utf8");
  const args = ["-p", "--resume", ID, "--verbose"];
  expect(run(args)).toEqual(args);
  const after = readFileSync(file(), "utf8");
  expect(after).toBe(before.split("\n").slice(0, 2).join("\n") + "\n");
  expect(after).not.toContain("refusal");
  expect(after).toContain('"signature":"c2ln"');
  expect(statSync(file()).mode & 0o777).toBe(0o600);
  expect(logged).toEqual([`turns the model refused came out of the session's conversation before it resumes {"sessionId":"${ID}","turns":1}`]);
});

test("a conversation the model refused from its first turn keeps its opening message (a task's brief) and resumes", () => {
  write([asked("Task: add dark mode", "u1"), ...refused("a1")]);
  expect(run(["-p", "--resume", ID])).toEqual(["-p", "--resume", ID]);
  expect(readFileSync(file(), "utf8")).toBe(`${JSON.stringify(asked("Task: add dark mode", "u1"))}\n`);
  expect(logged).toHaveLength(1);
});

test("a conversation whose last turn was answered, a fresh start, and a missing conversation are left alone", () => {
  write([asked("hello", "u1"), ...refused("a1"), asked("again", "u2"), answered("sure", "a2")]);
  const before = readFileSync(file(), "utf8");
  expect(run(["-p", "--resume", ID])).toEqual(["-p", "--resume", ID]);
  expect(run(["-p", "--session-id", ID])).toEqual(["-p", "--session-id", ID]);
  expect(readFileSync(file(), "utf8")).toBe(before);
  rmSync(file());
  expect(run(["-p", "--resume", ID])).toEqual(["-p", "--resume", ID]);
  expect(logged).toEqual([]);
});
