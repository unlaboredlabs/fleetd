import { describe, expect, it } from "vitest";
import { changed, draftOf, setupFrom } from "./setupModel";

describe("setup commands", () => {
  const saved = { commands: ["pnpm install --frozen-lockfile", "pnpm codegen"], inputs: ["pnpm-lock.yaml"] };

  it("reads one command and one file a line, in order, and round-trips", () => {
    const draft = draftOf(saved);
    expect(draft.commands).toBe("pnpm install --frozen-lockfile\npnpm codegen");
    expect(setupFrom(draft)).toEqual({ ok: true, setup: saved });
    expect(changed(draft, saved)).toBe(false);
    expect(changed({ ...draft, commands: `${draft.commands}\n\n  ` }, saved)).toBe(false);
    expect(changed({ ...draft, inputs: "" }, saved)).toBe(true);
    expect(setupFrom({ ...draft, inputs: "pnpm-lock.yaml\npnpm-lock.yaml\napp/Cargo.lock" })).toMatchObject({
      ok: true,
      setup: { inputs: ["pnpm-lock.yaml", "app/Cargo.lock"] },
    });
  });
});
