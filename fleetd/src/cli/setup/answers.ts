// What `fleetd init` was told once and never asks again: a Claude login the person skipped (the app's Connect a model
// has every other way). Kept beside setup.json in the workspace home, in a file of its own, as setup.json's writers keep
// only the fields they know.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mkdirPrivate, writePrivate } from "../common.ts";

export type Answers = { claudeLogin?: "skipped" };

const file = (home: string) => join(home, "init.json");

export function readAnswers(home: string): Answers {
  try {
    const v = JSON.parse(readFileSync(file(home), "utf8"));
    return v?.claudeLogin === "skipped" ? { claudeLogin: "skipped" } : {};
  } catch {
    return {};
  }
}

/** Best effort: an answer that can't be kept is asked again next time, nothing worse. */
export function keepAnswer(home: string, answer: Answers): void {
  try {
    mkdirPrivate(home);
    writePrivate(file(home), `${JSON.stringify({ ...readAnswers(home), ...answer }, null, 2)}\n`);
  } catch {}
}
