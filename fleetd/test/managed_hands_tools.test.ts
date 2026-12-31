import { describe, expect, test } from "bun:test";
import { FakeKeeper } from "./fake-managed.ts";
import { waitFor } from "./helpers.ts";
import { OK, setup, useCgroup } from "./managed_hands_kit.ts";

const install = `git init -q
echo node_modules/ > .gitignore
mkdir -p packages/a/node_modules/pkg
cd packages/a/node_modules/pkg
for i in $(seq 2500); do echo "$i" > f$i; done
cd ../../../..
echo lock > package-lock.json`;
const last = "packages/a/node_modules/pkg/f999";

describe.skipIf(!useCgroup())("ignored tool folders on a computer", () => {
  test("a keeper that does not ask for it still has every file at the end", async () => {
    const a = await setup();
    a.join();
    a.begin("install", install);
    expect(await a.end("install")).toEqual(OK);
    expect(a.has(last)).toBe("999\n");
  });

  test("edits and consecutive commands pass the install, even across a new keeper and process", async () => {
    const a = await setup();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    a.begin("install", install);
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    expect(a.op("install").end?.tools).toBe(true);
    expect(a.has("package-lock.json")).toBe("lock\n");
    expect(a.has(last)).toBeUndefined();
    const next = a.keeper.gate(false, true, "next");
    await waitFor(() => a.keeper.gated.has(next), 5_000);
    expect(a.has("packages/a/node_modules/pkg/f1")).toBe("1\n");
    expect(a.has(last)).toBeUndefined();
    await a.place.close();
    await a.open();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    a.edit({ [a.file("edit")]: "new" });
    a.begin("read", `cat edit ${last} > answer`);
    await a.end("read");
    expect(a.has("answer")).toBe("new999\n");
    a.begin("again", "cp answer another");
    await a.end("again");
    expect(a.has("another")).toBe("new999\n");
    expect(a.has(last)).toBeUndefined();
    // A new edit of the same file cannot silently replace a version the keeper has never seen.
    a.edit({ [a.file(last)]: "other" });
    await a.gate();
    expect(a.record.refused.size).toBe(1);
    expect(a.read(last)).toBe("999\n");
    expect(a.has(last)).toBe("999\n");
    expect(a.ran()).toEqual(["install", "read", "again"]);
  }, 20_000);

  test.each(["git add -f " + last, "rm .gitignore", "rm -rf .git", "git init -q packages/a/node_modules/pkg"])("rechecks the whole directory at the next end after %s", async (change) => {
    const a = await setup();
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    a.begin("install", install);
    await a.end("install");
    expect(a.has(last)).toBeUndefined();
    a.begin("change", change);
    expect(await a.end("change")).toEqual(OK);
    expect(a.has(last)).toBe("999\n");
    expect(a.has("packages/a/node_modules/pkg/f1")).toBe("1\n");
  });
});
