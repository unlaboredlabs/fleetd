// chat_file's file (src/node/actions/image.ts readImage): relative to the agent's working directory, or absolute
// inside it, as the tool says; never outside it.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readImage } from "../../src/node/actions/image.ts";

const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-image-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("a chat file is read by a path relative to the working directory, or absolute inside it, never outside", async () => {
  const wt = join(root, "wt");
  mkdirSync(join(wt, "shots"), { recursive: true });
  writeFileSync(join(wt, "shots/a.csv"), "a,b\n1,2\n");
  writeFileSync(join(root, "outside.csv"), "x\n");
  expect((await readImage(wt, "shots/a.csv", 0, true)).name).toBe("a.csv");
  expect((await readImage(wt, join(wt, "shots/a.csv"), 0, true)).name).toBe("a.csv");
  await expect(readImage(wt, join(root, "outside.csv"), 0, true)).rejects.toThrow("is outside your working directory");
  await expect(readImage(wt, "../outside.csv", 0, true)).rejects.toThrow("is outside your working directory");
});

test("a scratch dir swapped for a link is no root: a file through it is refused, a link into it from the work still read", async () => {
  const wt = join(root, "wt3");
  const scratch = join(root, "scratch3");
  const home = join(root, "home3");
  mkdirSync(wt, { recursive: true });
  mkdirSync(scratch, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(scratch, "shot.png"), Buffer.from("89504e470d0a1a0a0000", "hex"));
  writeFileSync(join(home, "key.png"), Buffer.from("89504e470d0a1a0a0000", "hex"));
  symlinkSync(join(scratch, "shot.png"), join(wt, "shot.png"));
  expect((await readImage(wt, "shot.png", 0, false, scratch)).name).toBe("shot.png");
  rmSync(scratch, { recursive: true });
  symlinkSync(home, scratch);
  await expect(readImage(wt, join(scratch, "key.png"), 0, false, scratch)).rejects.toThrow("is outside your working directory");
});
