import { describe, expect, it } from "vitest";
import type { AppUpdate } from "../shared/updates";
import { step, type UpdateInput } from "./update-state";

const run = (inputs: readonly UpdateInput[], deb = false, from: AppUpdate = { kind: "idle" }) => {
  let app = from;
  const effects: string[] = [];
  for (const input of inputs) {
    const [next, effect] = step({ app, deb }, input);
    app = next;
    if (effect !== null) effects.push(effect);
  }
  return { app, effects };
};

describe("the app update", () => {

  it("restarts the moment the download is in once asked", () => {
    const asked = run([{ type: "available", version: "0.6.0" }, { type: "install" }, { type: "downloaded", version: "0.6.0" }]);
    expect(asked.effects).toEqual(["quit-and-install"]);
  });

  it("keeps a ready update offered while a newer one downloads", () => {
    const ready: AppUpdate = { kind: "ready", version: "0.6.0" };
    expect(run([{ type: "check", manual: true }, { type: "available", version: "0.7.0" }], false, ready).app).toBe(ready);
    expect(run([{ type: "downloaded", version: "0.7.0" }], false, ready).app).toEqual({ kind: "ready", version: "0.7.0" });
  });
});
