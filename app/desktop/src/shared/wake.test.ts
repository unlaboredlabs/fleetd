import { expect, it } from "vitest";
import { chatWake, checkModelHold, heldWords, needsModel, workingLine, type WakeIn } from "./wake";

it("recovers Connect from provider state when a reload lost the send reason and billing also blocks the bot", () => {
  const blocked = "This workspace has no plan or credits";
  const companies = checkModelHold("billing") ? [{ connected: false }] : undefined;
  expect(needsModel(heldWords({ blocked, companies }))).toBe(true);
  expect(needsModel(heldWords({ blocked, companies: [{ connected: false }, { connected: true }] }))).toBe(false);
  expect(needsModel(heldWords({ blocked, companies: [] }))).toBe(false);
});

it("a message held as no model is switched on says so with where to, whichever way it is read", () => {
  const said = "No model is switched on. Switch one on in Settings › AI & models on desktop or web.";
  expect(heldWords({ blocked: said })).toBe(said);
  expect(heldWords({ leadWaiting: `${said} Your message goes in by itself then.` })).toBe(said);
});

it("says for how long the bot has done nothing but think, once that is over a minute", () => {
  const started = 1_000_000;
  const wait = { working: true, waiting: true, asked: started, asleep: false, writing: false, activity: { kind: "thinking" }, activitySince: started } as WakeIn;
  const thinking = chatWake(wait);
  expect(thinking?.phase).toBe("thinking");
  const line = (after: number, doing?: string) => thinking && workingLine(thinking, doing, started + after);
  expect(line(59_000)).toEqual({ words: "Thinking" });
  expect(line(38 * 60_000 + 5_000)).toEqual({ words: "Thinking", count: "38m 05s" });
  // The phone holds the word itself between two steps.
  expect(line(65_000, "Thinking")).toEqual({ words: "Thinking", count: "1m 05s" });
  expect(line(65_000, "Editing `index.html`")).toEqual({ words: "Editing `index.html`" });
});
