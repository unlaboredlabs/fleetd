// A section names the calls whose answers it waited for, never one answered before it opened or after it showed; the
// reports go a batch at a time, and a workspace without timings_report (an older hub) is sent nothing more.
import { expect, it } from "vitest";
import type { SectionTiming } from "../../../shared/contracts";
import { SectionTimings } from "./timings";

/** Timings on a clock the test moves, whose reports and waits the test holds. */
const kit = (answer: () => Promise<boolean> = () => Promise.resolve(true)) => {
  let now = 0;
  const sent: SectionTiming[][] = [];
  const waits: (() => void)[] = [];
  const timings = new SectionTimings(
    (sections) => {
      sent.push(sections);
      return answer();
    },
    () => now,
    (fn) => {
      waits.push(fn);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    },
  );
  return { timings, sent, waits, at: (ms: number) => void (now = ms) };
};

it("names the calls answered while the section waited, the slowest first, with their request ids", () => {
  const { timings, at } = kit();
  const before = timings.call("project_settings_get");
  at(50);
  before.answered(); // answered before the section opened: its data was there already
  at(100);
  const opened = 100;
  const settings = timings.call("project_settings_get");
  const picks = timings.call("ai_picks_get");
  const other = timings.call("sandbox_get");
  at(400);
  picks.answered();
  other.answered();
  at(2500);
  settings.answered();
  const late = timings.call("project_settings_get");
  const section = timings.shown("settings.bot.ai", opened, ["project_settings_get", "ai_picks_get"]);
  late.answered();
  expect(section).toEqual({
    name: "settings.bot.ai",
    ms: 2400,
    calls: [
      { tool: "project_settings_get", ms: 2400, rid: settings.rid },
      { tool: "ai_picks_get", ms: 300, rid: picks.rid },
    ],
  });
  expect(settings.rid).toMatch(/^[a-z0-9]{12}$/u);
});

it("reports a batch at a time, and stops for good when the workspace has no timings_report", async () => {
  let on = true;
  const { timings, sent, waits } = kit(() => Promise.resolve(on));
  timings.shown("settings.bot.repos", 0, []);
  timings.shown("settings.bot.env", 0, []);
  expect(sent).toEqual([]);
  // One wait for the batch, however many join it.
  expect(waits).toHaveLength(1);
  on = false;
  waits[0]?.();
  expect(sent.map((b) => b.map((s) => s.name))).toEqual([["settings.bot.repos", "settings.bot.env"]]);
  await Promise.resolve();
  await Promise.resolve();
  timings.shown("settings.bot.ai", 0, []);
  timings.flush();
  expect(sent).toHaveLength(1);
});
