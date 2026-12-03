// Opening a chat, frame by frame: what each frame from the click on draws of the conversation, and whether anything in
// it moves. Shared by the desktop budgets (perf/run.ts: the chat-long fixture's other chats, opened in the app) and
// the cloud recorder (perf/cloud-chat-open.ts: a real workspace in Google Chrome at 2×).
//
// An open's numbers (analyze):
//   - first: when the clicked chat's title and messages were first drawn, ms from the click, and how many frames in
//     between showed neither the chat before nor the clicked one's messages (blank: a "Loading…" line, an empty stage);
//   - full: when the visible rows last changed (a row, a height, a picture loading);
//   - moved: the most any row on screen moved between two frames from the first frame with messages on, px (CSS);
//   - last: how far the visible last message moved from where it rests, px, and whether it was there in the first frame;
//   - CLS: Chrome's layout-shift entries from the click on, counted with those after input (a click is input, and
//     Chrome leaves the next 500 ms out of its own score).
import type { Page } from "@playwright/test";

/** A row of the conversation as one frame drew it: `id` is the element's own, kept while React keeps the element. */
export interface FrameRow {
  readonly id: number;
  readonly top: number;
  readonly height: number;
  readonly message: boolean;
  readonly words: string;
}
export interface Frame {
  readonly t: number;
  readonly title: string;
  readonly screen: string;
  /** The stage's words (what is drawn where the conversation goes), for a frame without rows. */
  readonly stage: string;
  readonly rows: readonly FrameRow[];
  /** Pictures in view not yet decoded. */
  readonly pending: number;
  /** The conversation's scrollTop, scrollHeight and clientHeight. */
  readonly scroll: readonly number[];
}

/** Records every frame's conversation from now until `ms` on, and the layout shifts. Runs in the page. */
export function recordInPage(ms: number): Promise<{ frames: Frame[]; shifts: { t: number; value: number; input: boolean }[]; clickAt: number }> {
  const ids = new WeakMap<Element, number>();
  let next = 0;
  const idOf = (el: Element) => {
    let id = ids.get(el);
    if (id === undefined) ids.set(el, (id = ++next));
    return id;
  };
  const frames: Frame[] = [];
  const shifts: { t: number; value: number; input: boolean }[] = [];
  let clickAt = -1;
  addEventListener("pointerdown", (e) => (clickAt = e.timeStamp), { capture: true, once: true });
  const po = new PerformanceObserver((list) => {
    for (const e of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) shifts.push({ t: e.startTime, value: e.value, input: e.hadRecentInput });
  });
  po.observe({ type: "layout-shift" });
  const start = performance.now();
  return new Promise((done) => {
    const frame = (t: number) => {
      const screen = document.querySelector('[data-screen^="chat"]');
      const conv = document.querySelector('[aria-label="Conversation with the lead"]');
      const title = (document.querySelector('[data-opens="panel"]')?.getAttribute("aria-label")?.split(":")[0] ?? document.querySelector('[data-screen^="chat"] h1')?.textContent ?? "").trim();
      const rows: FrameRow[] = [];
      let pending = 0;
      if (conv !== null) {
        const box = conv.getBoundingClientRect();
        for (const row of conv.querySelectorAll("[data-index]")) {
          const r = row.getBoundingClientRect();
          if (r.bottom <= box.top || r.top >= box.bottom || r.height === 0) continue;
          rows.push({ id: idOf(row), top: r.top, height: r.height, message: row.querySelector("[data-part]") !== null, words: row.textContent.slice(0, 48) });
          for (const img of row.querySelectorAll("img")) if (!img.complete || img.naturalWidth === 0) pending++;
        }
      }
      const stage = (screen?.querySelector("[class*=stage]") ?? screen)?.textContent.slice(0, 80) ?? "";
      frames.push({ t, title, screen: screen?.getAttribute("data-screen") ?? "", stage, rows, pending, scroll: conv === null ? [] : [Math.round(conv.scrollTop), conv.scrollHeight, conv.clientHeight] });
      if (t - start < ms) requestAnimationFrame(frame);
      else {
        po.disconnect();
        done({ frames, shifts, clickAt });
      }
    };
    requestAnimationFrame(frame);
  });
}

export interface Open {
  readonly chat: string;
  /** Click to the first frame with the clicked chat's messages, ms. */
  readonly firstMs: number;
  /** Frames between the click and that one that showed no messages at all. */
  readonly blank: number;
  /** Click to the last frame whose visible rows changed, ms. */
  readonly fullMs: number;
  readonly movedPx: number;
  readonly lastPx: number;
  /** The visible last message was drawn in the first frame with messages. */
  readonly lastInFirst: boolean;
  readonly cls: number;
}

/** What one open's frames say, from the click on. */
export function analyze(chat: string, frames: readonly Frame[], shifts: readonly { t: number; value: number }[], clickAt: number, before: string): Open {
  const after = frames.filter((f) => f.t >= clickAt);
  const isNew = (f: Frame) => f.title === chat || (f.title !== before && f.title !== "");
  const first = after.findIndex((f) => isNew(f) && f.rows.some((r) => r.message));
  const blank = after.slice(0, first === -1 ? after.length : first).filter((f) => !f.rows.some((r) => r.message)).length;
  const shown = first === -1 ? [] : after.slice(first);
  const key = (f: Frame) => `${f.rows.map((r) => `${String(r.id)}@${r.top.toFixed(0)}+${r.height.toFixed(0)}`).join()} ${String(f.pending)}`;
  let full = shown[0];
  let moved = 0;
  shown.forEach((f, i) => {
    const prev = shown[i - 1];
    if (prev === undefined) return;
    if (key(f) !== key(prev)) full = f;
    const was = new Map(prev.rows.map((r) => [r.id, r.top]));
    for (const r of f.rows) {
      const top = was.get(r.id);
      if (top !== undefined) moved = Math.max(moved, Math.abs(r.top - top));
    }
  });
  const final = shown.at(-1);
  const last = final?.rows.findLast((r) => r.message);
  let lastPx = 0;
  if (last !== undefined)
    for (const f of shown) {
      const r = f.rows.find((x) => x.id === last.id);
      if (r !== undefined) lastPx = Math.max(lastPx, Math.abs(r.top + r.height - (last.top + last.height)));
    }
  return {
    chat,
    firstMs: shown[0] === undefined ? -1 : Math.round(shown[0].t - clickAt),
    blank,
    fullMs: full === undefined ? -1 : Math.round(full.t - clickAt),
    movedPx: Math.round(moved),
    lastPx: Math.round(lastPx),
    lastInFirst: last !== undefined && shown[0]?.rows.some((r) => r.id === last.id) === true,
    cls: Number(shifts.filter((s) => s.t >= clickAt).reduce((s, x) => s + x.value, 0).toFixed(4)),
  };
}

/** The sidebar's chats: a chat's line starts with its name, then its time. */
export const chatButtons = (): { name: string; x: number; y: number }[] =>
  [...document.querySelectorAll("nav button")].flatMap((b) => {
    const walk = document.createTreeWalker(b, NodeFilter.SHOW_TEXT);
    const words: string[] = [];
    for (let n = walk.nextNode(); n !== null && words.length < 2; n = walk.nextNode()) if ((n.textContent ?? "").trim() !== "") words.push((n.textContent ?? "").trim());
    const [name, when] = words;
    if (name === undefined || when === undefined || !/\d:\d\d|day|\d\/\d|^\w{3} \d/u.test(when)) return [];
    const r = b.getBoundingClientRect();
    return [{ name, x: r.left + r.width / 2, y: r.top + r.height / 2 }];
  });

/** The title of the chat on screen, as its panel button names it. */
export const chatTitle = (): string => (document.querySelector('[data-opens="panel"]')?.getAttribute("aria-label")?.split(":")[0] ?? "").trim();

/**
 * Opens `chat` from the sidebar as a hand does, the pointer resting on its row `hoverMs` first (0: straight to the
 * click), recording every frame from just before the press until `settleMs` on. `before` is the chat on screen.
 * `onPress` runs just before the press (a screencast's clock).
 */
export async function openFromSidebar(page: Page, chat: string, before: string, { settleMs, hoverMs = 0, onPress }: { settleMs: number; hoverMs?: number; onPress?: () => void }): Promise<{ open: Open; frames: Frame[]; clickAt: number }> {
  const at = (await page.evaluate(chatButtons)).find((c) => c.name === chat);
  if (at === undefined) throw new Error(`no chat ${chat} in the sidebar`);
  await page.mouse.move(at.x, at.y);
  if (hoverMs > 0) await page.waitForTimeout(hoverMs);
  const recording = page.evaluate(recordInPage, settleMs);
  await page.waitForTimeout(50);
  onPress?.();
  await page.mouse.down();
  await page.mouse.up();
  const { frames, shifts, clickAt } = await recording;
  return { open: analyze(chat, frames, shifts, clickAt, before), frames: frames.filter((f) => f.t >= clickAt), clickAt };
}
