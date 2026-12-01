// The bot in the reply's place never blinks and never moves the chat (shared/wakeHold.ts), measured in the real app
// with motion on and the fixtures' timelines played on the real clock (fixtures/wake): every animation frame, where the
// newest messages stand and what the bot's row is.
// - wake-quiet: the lead's own turns, which end quietly, show no bot, and the messages never move.
// - wake-quiet-asks: the same turns while its question waits on you and its agents have DMed each other: nothing over
//   the composer comes and goes (no glyph, no Stop), and neither "Waiting on you" nor the composer moves.
// - wake-reply: your send brings the bot's slot; the bot showing in it a moment on moves nothing; the reply takes its
//   place, and nothing jumps back down after it.
// - wake-writing: "Writing… N words" counts on in place: no old count rises out beside the new.
import { expect, type Page, test } from "@playwright/test";
import { launch, setView, show } from "./harness.ts";
import type { FixtureName } from "./registry.ts";
import { QUIET_TURNS } from "../fixtures/wake/index.ts";

const CHAT = "#/project/devbox/dcffccea-c5a7-40a6-940d-7f70239ffa22";

interface Sample {
  readonly t: number;
  /** The newest three messages' tops, in the list's own space. */
  readonly tops: readonly number[];
  readonly texts: readonly string[];
  /** The bot's row: "slot" while kept empty, else its phase. */
  readonly row?: { readonly phase: string; readonly top: number; readonly height: number } | undefined;
  /** A line of the bot's rising out beside the new one, its words. */
  readonly leaving?: string | undefined;
  /** The island over the composer is drawn. */
  readonly island: boolean;
  /** The composer shows Stop. */
  readonly stop: boolean;
  /** "Waiting on you" in the top bar and the composer's pill: left, top, width, height. */
  readonly attention?: readonly number[] | undefined;
  readonly composer?: readonly number[] | undefined;
}

/** The app on `fixture`'s chat, its timeline started again from now, sampled every frame. */
async function sampled(fixture: FixtureName, run: (page: Page) => Promise<void>): Promise<Sample[]> {
  const { app, page, close } = await launch(fixture, undefined, { realClock: true });
  try {
    await setView(app, page, "medium", "light");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await show(page, "chat", CHAT);
    await page.reload();
    await page.locator('[aria-label="Conversation with the lead"] [data-part]').first().waitFor({ state: "visible", timeout: 10_000 });
    await page.evaluate(() => {
      const w = window as unknown as { samples: unknown[] };
      w.samples = [];
      const t0 = performance.now();
      const rect = (e: Element | null) => {
        const r = e?.getBoundingClientRect();
        return r === undefined ? undefined : [r.left, r.top, r.width, r.height].map((v) => Math.round(v * 10) / 10);
      };
      const tick = () => {
        const list = document.querySelector('[aria-label="Conversation with the lead"]');
        const top = list?.getBoundingClientRect().top ?? 0;
        const parts = [...(list?.querySelectorAll("[data-part]") ?? [])].slice(-3);
        const row = document.querySelector<HTMLElement>("[data-wake]");
        const r = row?.getBoundingClientRect();
        w.samples.push({
          t: performance.now() - t0,
          tops: parts.map((p) => Math.round((p.getBoundingClientRect().top - top) * 10) / 10),
          texts: parts.map((p) => p.textContent),
          row: row === null || r === undefined ? undefined : { phase: row.dataset["wake"] ?? "", top: Math.round((r.top - top) * 10) / 10, height: Math.round(r.height) },
          leaving: row?.querySelector("[data-leaving]")?.textContent ?? undefined,
          island: document.querySelector("[data-band] > [data-island]") !== null,
          stop: document.querySelector('[data-composer] button[aria-label^="Stop"]') !== null,
          attention: rect(document.querySelector("[data-attention]")),
          composer: rect(document.querySelector("[data-composer] > div")),
        });
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    await run(page);
    return await page.evaluate(() => (window as unknown as { samples: Sample[] }).samples);
  } finally {
    await close();
  }
}

const moved = (a: Sample, b: Sample) => a.tops.length !== b.tops.length || a.tops.some((top, i) => Math.abs(top - (b.tops[i] ?? 0)) > 0.5);

test("the lead's quiet turns of its own show nothing in the chat, and the messages never move", async () => {
  // All of QUIET_TURNS, the last ended.
  const samples = await sampled("wake-quiet", (page) => page.waitForTimeout((QUIET_TURNS.at(-1)?.[1] ?? 0) + 500));
  expect(samples.length).toBeGreaterThan(200);
  expect(samples.filter((s) => s.row !== undefined).map((s) => s.row?.phase)).toEqual([]);
  // Nor over the composer: no island coming and going with each turn.
  expect(samples.filter((s) => s.island).map((s) => `${s.t.toFixed(0)} ms`)).toEqual([]);
  const first = samples[0] as Sample;
  expect(samples.filter((s) => moved(first, s)).map((s) => `${s.t.toFixed(0)} ms: ${s.tops.join(", ")}`)).toEqual([]);
});

test("the lead's own turns while you're asked show nothing over the composer, and neither it nor 'Waiting on you' moves", async () => {
  const samples = await sampled("wake-quiet-asks", (page) => page.waitForTimeout((QUIET_TURNS.at(-1)?.[1] ?? 0) + 500));
  expect(samples.length).toBeGreaterThan(200);
  const first = samples[0] as Sample;
  expect(first.attention, "Waiting on you shows").toBeDefined();
  expect(first.composer, "the composer shows").toBeDefined();
  expect(samples.filter((s) => s.row !== undefined).map((s) => s.row?.phase)).toEqual([]);
  expect(samples.filter((s) => s.island).map((s) => `${s.t.toFixed(0)} ms`)).toEqual([]);
  expect(samples.filter((s) => s.stop).map((s) => `${s.t.toFixed(0)} ms`)).toEqual([]);
  const box = (b: readonly number[] | undefined) => (b ?? []).join(", ");
  expect(samples.filter((s) => box(s.attention) !== box(first.attention)).map((s) => `${s.t.toFixed(0)} ms: ${box(s.attention)}`)).toEqual([]);
  expect(samples.filter((s) => box(s.composer) !== box(first.composer)).map((s) => `${s.t.toFixed(0)} ms: ${box(s.composer)}`)).toEqual([]);
  expect(samples.filter((s) => moved(first, s)).map((s) => `${s.t.toFixed(0)} ms: ${s.tops.join(", ")}`)).toEqual([]);
});

test("your send brings the bot's slot, the bot shows in it without moving a message, and the reply takes its place", async () => {
  const samples = await sampled("wake-reply", async (page) => {
    const box = page.getByRole("textbox").last();
    await box.fill("Why is checkout slow on phones?");
    await box.press("Enter");
    await page.waitForTimeout(4_500);
  });
  const slot = samples.findIndex((s) => s.row?.phase === "slot");
  const shown = samples.findIndex((s) => s.row !== undefined && s.row.phase !== "slot");
  const replied = samples.findIndex((s) => s.texts.some((t) => t.startsWith("The product photos")));
  expect(slot, "the slot came").toBeGreaterThanOrEqual(0);
  expect(shown, "the bot showed").toBeGreaterThan(slot);
  expect(replied, "the reply came").toBeGreaterThan(shown);
  const at = (i: number) => samples[i] as Sample;
  // No blink: the bot shows a moment after the send, not at once.
  expect(at(shown).t - at(slot).t).toBeGreaterThan(300);
  // The slot is the bot's own room: the same height, and showing the bot in it moves nothing.
  expect(at(slot).row?.height).toBe(at(shown).row?.height);
  const settled = samples.findIndex((s, i) => i > slot && s.t >= at(slot).t + 900);
  for (let i = Math.max(shown, settled) + 1; i < replied; i++) expect(moved(at(i - 1), at(i)), `${at(i).t.toFixed(0)} ms`).toBe(false);
  // The reply takes the bot's place: no bot after it, and nothing drops back down as the bot goes.
  expect(samples.slice(replied).filter((s) => s.row !== undefined).length).toBe(0);
  for (let i = replied + 1; i < samples.length; i++) {
    const down = at(i).tops.some((top, k) => top - (at(i - 1).tops[k] ?? top) > 1);
    expect(down, `moved down at ${at(i).t.toFixed(0)} ms`).toBe(false);
  }
});

test("'Writing… N words' counts on in place, and the messages hold still while it does", async () => {
  const samples = await sampled("wake-writing", (page) => page.waitForTimeout(3_000));
  const writing = samples.filter((s) => s.row?.phase === "writing");
  expect(writing.length).toBeGreaterThan(50);
  // The step before it may rise out once as "Writing" rises in; no count ever does.
  expect(new Set(writing.flatMap((s) => (s.leaving === undefined ? [] : [s.leaving]))).size).toBeLessThanOrEqual(1);
  expect(writing.filter((s) => s.leaving?.includes("word") === true).map((s) => `${s.t.toFixed(0)} ms: ${s.leaving ?? ""}`)).toEqual([]);
  const first = writing[0] as Sample;
  expect(writing.filter((s) => moved(first, s)).map((s) => `${s.t.toFixed(0)} ms: ${s.tops.join(", ")}`)).toEqual([]);
});
