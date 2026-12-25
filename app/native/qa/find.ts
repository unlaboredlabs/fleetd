// Find in a chat, the jump far back and the palette in the real app, on a throwaway hub of this checkout whose first
// chat is long: something said near its start is looked for, opened, and the chat read on from there.
//
//   bun scripts/net-app/hub.ts --history 2000 --projects 24 >rig.json &
//   xvfb-run -a bun app/native/qa/find.ts rig.json <out> [light|dark]
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { open } from "./drive.ts";

const [file, dir, theme = "light"] = process.argv.slice(2);
if (!file || !dir) throw new Error("find.ts <rig.json> <out> [light|dark]");
const out = resolve(dir);
mkdirSync(out, { recursive: true });
const rig: { hub: string; key: string; control: number } = JSON.parse(readFileSync(file, "utf8").split("\n")[0] ?? "");
const truth: { seq: number; messageId: string; text: string }[] = await (
  await fetch(`http://127.0.0.1:${String(rig.control)}/truth`)
).json();

/** Seven words of the 21st message: as one word with dashes, the hub finds them only in this order. */
const old = truth[20];
if (!old) throw new Error("the rig's chat is too short");
const words = (/(?:[a-z]+ ){6}[a-z]+/u.exec(old.text)?.[0] ?? "").replaceAll(" ", "-");
const row = (at: number) => `row.${truth[at]?.messageId ?? ""}`;

const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "native-find-"));
const app = await open(home, theme, { width: 1100, height: 720 });
const took: Record<string, number> = {};
const timed = async (what: string, act: () => Promise<unknown>) => {
  const from = performance.now();
  await act();
  took[what] = Math.round(performance.now() - from);
};
const snap = (name: string) => app.snap(join(out, `${name}-${theme}.png`));
try {
  await app.tap("signin.own");
  await app.tap("signin.toggle");
  await app.tap("signin.address");
  await app.type(rig.hub);
  await app.tap("signin.key");
  await app.type(rig.key);
  await app.key("Enter");
  await app.see("Lab bot 24");

  await app.key("k", { cmd: true });
  await app.at("palette.field");
  await app.type("lab pro");
  await snap("palette");
  await app.key("Enter");
  await app.at(row(truth.length - 1));

  await app.key("f", { cmd: true });
  await app.at("find.field");
  await timed("found", async () => {
    await app.type(words);
    await app.at("find.0");
  });
  await snap("found");
  await timed("opened", async () => {
    await app.key("Enter");
    await app.at(row(20));
  });
  await snap("far-back");
  await app.key("Escape");
  await app.at(row(truth.length - 1));
  await snap("closed");
  console.log(JSON.stringify({ messages: truth.length, words, ...took }));
} catch (error) {
  await snap("failed");
  throw error;
} finally {
  await app.end();
  rmSync(home, { recursive: true, force: true });
}
