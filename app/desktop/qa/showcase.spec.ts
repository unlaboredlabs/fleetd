// fleetd.sh's clips: the app on fixtures/showcase, recorded a few seconds at a time, one clip for each of the landing
// page's sections, in the light and the dark theme. `pnpm fixtures && pnpm qa:build && pnpm site:showcase` writes, for
// each clip, site/showcase-<clip>-<theme>.webm, its H.264 twin site/showcase-<clip>-<theme>.mp4 and its poster,
// site/showcase-<clip>-<theme>.jpg, each with a -small twin for small screens, over the files in the repo.
//
// - lead: you ask storefront's lead, it splits the work into three writers and #231 opens; cut to the merge line as
//   the train merges four PRs as one batch.
// - team: checkout's chat, which the team shares: Sam asks, Alice adds hers, the lead answers the two of them.
// - screens: an agent's live browser; cut to the iPhone's sign-in asking for you, Take over, the code, Hand back.
//
// And the still beside the section without a clip: site/showcase-relay-<theme>.jpg, at 2x, with a -small twin at 1x.
// - relay: storefront's chat, its lead texting billing's lead and hearing back (showcase-relay).
//
// And the pieces of the loop the section "What is a software factory?" draws: `showcase still factory <theme>` cuts
// the two bubbles, the agents' rows (at work, then finished) and their pull requests (in review, then approved) out of
// the app (showcase-factory) at 2x, as PNGs that become site/factory/<piece>-<theme>.webp (site/README.md).
//
// Each clip is one run of the app at a person's pace, from which it keeps its takes, a few seconds each, cut together
// tight; what QA does between them (taking the phone over for the lead's clip, opening the phone for the screens') is
// left out. Each clip loops: its last moments fade into the moments before its first take, so the end runs into the
// start without a cut.
//
// The frames are the window's own (CDP's screencast), with motion on: the app's beat, its entrances and the typing.
// They are laid out on a steady 60 fps, each frame showing the newest screencast frame by then, framed by the camera and
// with the cursor drawn on it (camera.ts works both out for every frame), then encoded as VP9 by the ffmpeg Playwright
// installs for its own videos (`pnpm exec playwright install ffmpeg`; FFMPEG=<path> to use another), and as H.264 by the
// app's WebCodecs encoder, both at a fixed quality that keeps UI text as sharp as the app's own.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { devNull, homedir } from "node:os";
import path from "node:path";
import { type ElectronApplication, type Locator, type Page, test } from "@playwright/test";
import { CODE } from "../fixtures/showcase/pages.ts";
import { DIGIT_MS, FACTORY_LATER, REQUEST, STEPS } from "../fixtures/showcase/index.ts";
import { LOOP, SECOND, STORY } from "../fixtures/showcase/story.ts";
import { TEAM_REQUEST, TEAM_STEPS } from "../fixtures/showcase/more.ts";
import { type Box, type Direction, direct, type Step } from "./camera.ts";
import { appMain, desktopDir, fixtureMeta, fixturesDir, launch, scale, settle, setView, show } from "./harness.ts";

const repo = path.resolve(desktopDir, "../..");
const STOREFRONT = "devbox/dcffccea-c5a7-40a6-940d-7f70239ffa22";
const CHAT = `#/project/${STOREFRONT}`;
const FPS = 60;
/** The loop's fade, in frames: the last ones fade into the ones before the first take. */
const FADE = 36;
/** The full-size clip's frame: the window at 2x, for a wide screen at 2x. */
const FULL = { width: 2800, height: 1800 } as const;

/** The request a few keys at a time, as a quick typist's keys land on the frames: about 1.2 s for the whole of it. */
const BURST = 3;
const BURST_MS = 45;

const ffmpeg = (): string => {
  if (process.env["FFMPEG"]) return process.env["FFMPEG"];
  const cache =
    process.env["PLAYWRIGHT_BROWSERS_PATH"] ??
    (process.platform === "darwin" ? path.join(homedir(), "Library/Caches/ms-playwright") : path.join(homedir(), ".cache/ms-playwright"));
  const dir = existsSync(cache) ? readdirSync(cache).find((d) => d.startsWith("ffmpeg-")) : undefined;
  const bin = dir === undefined ? undefined : path.join(cache, dir, process.platform === "darwin" ? "ffmpeg-mac" : "ffmpeg-linux");
  if (bin === undefined || !existsSync(bin)) throw new Error("no ffmpeg: run `pnpm exec playwright install ffmpeg` in app/desktop, or set FFMPEG");
  return bin;
};

/**
 * The frames (JPEGs) as H.264 MP4, for the browsers without VP9 WebM: the app window's WebCodecs encoder takes
 * every frame with its own timestamp (1/FPS s apart), so the file never depends on how fast this machine runs, and
 * nothing is dropped. Each frame at quantizer `qp`, a fixed quality, where the encoder offers it, else at a variable
 * rate of at most `bitrate`, which still UI holds well under.
 * `codec` names the profile and level asked for; the encoder's avcC says what it wrote, and anything above `maxLevel`
 * fails the run. A few frames at a time, so the window never holds the whole clip.
 */
async function mp4(page: Page, files: readonly Buffer[], size: { width: number; height: number }, codec: string, maxLevel: number, qp: number, bitrate: number, file: string) {
  await page.evaluate(
    async ({ size, codec, fps, qp, bitrate }) => {
      const w = window as unknown as { __mp4?: { encoder: VideoEncoder; chunks: Array<{ data: string; key: boolean }>; description?: string; failed?: string; qp?: number } };
      const b64 = (data: Uint8Array) => {
        let s = "";
        for (let i = 0; i < data.length; i += 0x8000) s += String.fromCharCode(...data.subarray(i, i + 0x8000));
        return btoa(s);
      };
      const state: NonNullable<typeof w.__mp4> = { chunks: [], encoder: undefined as unknown as VideoEncoder };
      state.encoder = new VideoEncoder({
        output: (chunk, meta) => {
          const data = new Uint8Array(chunk.byteLength);
          chunk.copyTo(data);
          state.chunks.push({ data: b64(data), key: chunk.type === "key" });
          const d = meta?.decoderConfig?.description;
          if (d !== undefined && state.description === undefined) state.description = b64(ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : new Uint8Array(d));
        },
        error: (e) => (state.failed = e.message),
      });
      const base = { codec, ...size, framerate: fps, latencyMode: "quality", avc: { format: "avc" } } as const;
      const fixed = { ...base, bitrateMode: "quantizer" } as const;
      if ((await VideoEncoder.isConfigSupported(fixed)).supported === true) {
        state.encoder.configure(fixed);
        state.qp = qp;
      } else state.encoder.configure({ ...base, bitrateMode: "variable", bitrate });
      w.__mp4 = state;
    },
    { size, codec, fps: FPS, qp, bitrate },
  );
  const samples: Array<{ data: Buffer; key: boolean }> = [];
  for (let i = 0; i < files.length; i += 8) {
    const batch = files.slice(i, i + 8).map((f) => f.toString("base64"));
    const chunks = await page.evaluate(
      async ({ batch, first, size, fps }) => {
        const w = window as unknown as { __mp4: { encoder: VideoEncoder; chunks: Array<{ data: string; key: boolean }>; qp?: number } };
        const { encoder } = w.__mp4;
        const step = 1_000_000 / fps;
        for (const [n, src] of batch.entries()) {
          const k = first + n;
          const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(src), (c) => c.charCodeAt(0))], { type: "image/jpeg" }), { resizeWidth: size.width, resizeHeight: size.height, resizeQuality: "high" });
          const frame = new VideoFrame(bitmap, { timestamp: Math.round(k * step), duration: Math.round(step) });
          // A key frame every 2 s, so a seek or a loop lands quickly.
          encoder.encode(frame, { keyFrame: k % (2 * fps) === 0, ...(w.__mp4.qp === undefined ? {} : { avc: { quantizer: w.__mp4.qp } }) });
          frame.close();
          bitmap.close();
          while (encoder.encodeQueueSize > 4) await new Promise((done) => encoder.addEventListener("dequeue", done, { once: true }));
        }
        return w.__mp4.chunks.splice(0);
      },
      { batch, first: i, size, fps: FPS },
    );
    samples.push(...chunks.map((c) => ({ data: Buffer.from(c.data, "base64"), key: c.key })));
  }
  const done = await page.evaluate(async () => {
    const w = window as unknown as { __mp4: { encoder: VideoEncoder; chunks: Array<{ data: string; key: boolean }>; description?: string; failed?: string; qp?: number } };
    await w.__mp4.encoder.flush();
    w.__mp4.encoder.close();
    return { chunks: w.__mp4.chunks.splice(0), description: w.__mp4.description, failed: w.__mp4.failed, fixed: w.__mp4.qp !== undefined };
  });
  if (done.failed !== undefined) throw new Error(`VideoEncoder: ${done.failed}`);
  samples.push(...done.chunks.map((c) => ({ data: Buffer.from(c.data, "base64"), key: c.key })));
  if (done.description === undefined) throw new Error(`${file}: the encoder gave no avcC`);
  if (samples.length !== files.length) throw new Error(`${file}: ${String(files.length)} frames in, ${String(samples.length)} out`);
  if (!done.fixed) console.log(`${path.basename(file)}: no fixed-quality H.264 here, so a variable rate up to ${String(bitrate / 1e6)} Mbps`);
  const avcC = Buffer.from(done.description, "base64");
  const level = avcC[3] ?? 0;
  if (level > maxLevel) throw new Error(`${file}: H.264 level ${String(level / 10)}, above ${String(maxLevel / 10)}`);
  writeFileSync(file, muxMp4(size, avcC, samples));
}

/** One H.264 track as a plain MP4, its index (moov) first so a browser can start before the rest has come. */
function muxMp4(size: { width: number; height: number }, avcC: Buffer, samples: ReadonlyArray<{ data: Buffer; key: boolean }>): Buffer {
  const u8 = (n: number) => Buffer.from([n]);
  const u16 = (n: number) => Buffer.from([(n >> 8) & 0xff, n & 0xff]);
  const u32 = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n >>> 0);
    return b;
  };
  const box = (type: string, ...parts: Buffer[]) => {
    const body = Buffer.concat(parts);
    return Buffer.concat([u32(body.length + 8), Buffer.from(type, "latin1"), body]);
  };
  const full = (type: string, version: number, flags: number, ...parts: Buffer[]) => box(type, u8(version), u8(flags >> 16), u16(flags & 0xffff), ...parts);
  const matrix = Buffer.concat([0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000].map(u32));
  const scale = FPS * 1000;
  const delta = 1000;
  const duration = samples.length * delta;
  const movieDuration = Math.round((duration / scale) * 1000);
  const entry = box(
    "avc1",
    Buffer.alloc(6),
    u16(1),
    Buffer.alloc(16),
    u16(size.width),
    u16(size.height),
    u32(0x00480000),
    u32(0x00480000),
    u32(0),
    u16(1),
    Buffer.alloc(32),
    u16(0x18),
    u16(0xffff),
    box("avcC", avcC),
  );
  const moov = (offset: number) =>
    box(
      "moov",
      full("mvhd", 0, 0, u32(0), u32(0), u32(1000), u32(movieDuration), u32(0x00010000), u16(0x0100), Buffer.alloc(10), matrix, Buffer.alloc(24), u32(2)),
      box(
        "trak",
        full("tkhd", 0, 3, u32(0), u32(0), u32(1), u32(0), u32(movieDuration), Buffer.alloc(8), u16(0), u16(0), u16(0), u16(0), matrix, u32(size.width << 16), u32(size.height << 16)),
        box(
          "mdia",
          full("mdhd", 0, 0, u32(0), u32(0), u32(scale), u32(duration), u16(0x55c4), u16(0)),
          full("hdlr", 0, 0, u32(0), Buffer.from("vide", "latin1"), Buffer.alloc(12), Buffer.from("VideoHandler\0", "latin1")),
          box(
            "minf",
            full("vmhd", 0, 1, Buffer.alloc(8)),
            box("dinf", full("dref", 0, 0, u32(1), full("url ", 0, 1))),
            box(
              "stbl",
              full("stsd", 0, 0, u32(1), entry),
              full("stts", 0, 0, u32(1), u32(samples.length), u32(delta)),
              full("stss", 0, 0, u32(samples.filter((s) => s.key).length), ...samples.flatMap((s, i) => (s.key ? [u32(i + 1)] : []))),
              full("stsc", 0, 0, u32(1), u32(1), u32(samples.length), u32(1)),
              full("stsz", 0, 0, u32(0), u32(samples.length), ...samples.map((s) => u32(s.data.length))),
              full("stco", 0, 0, u32(1), u32(offset)),
            ),
          ),
        ),
      ),
    );
  const ftyp = box("ftyp", Buffer.from("isom", "latin1"), u32(0x200), Buffer.from("isomiso2avc1mp41", "latin1"));
  // The chunk offset is where mdat's payload starts, past the moov that holds it: moov's size doesn't depend on it.
  const offset = ftyp.length + moov(0).length + 8;
  return Buffer.concat([ftyp, moov(offset), box("mdat", ...samples.map((s) => s.data))]);
}

const hideByClass = async (page: Page, selector: string, text: string, how: "display: none" | "visibility: hidden") => {
  const target = page.locator(selector, { hasText: text }).first();
  await target.waitFor({ state: "attached", timeout: 10_000 });
  const rule = await target.evaluate((el) => [...el.classList].map((c) => `.${CSS.escape(c)}`).join(""));
  if (rule === "") throw new Error(`"${text}" has no class to hide it by`);
  await page.addStyleTag({ content: `${rule} { ${how} !important; }` });
};

const sleepUntil = (at: number) => new Promise((done) => setTimeout(done, Math.max(0, at - Date.now())));
/**
 * When a screen just opened by a click shows its first frame in the recording: its take starts no sooner, or it would
 * open on the screen still empty. Fails the recording when it hasn't painted within 5 s.
 */
const painted = async (page: Page, purpose: string, what: string) => {
  // Inside that screen's own view: the screen it was opened from can still be in the page, drawn, while this one mounts.
  const drawn = (purpose: string) =>
    [...document.querySelectorAll<HTMLElement>("section[aria-label]")]
      .filter((v) => v.getAttribute("aria-label")?.includes(purpose))
      .flatMap((v) => [...v.querySelectorAll<HTMLImageElement>('[aria-label^="The page"] img[data-seq]')])
      .some((i) => i.complete && i.naturalWidth > 0);
  await page.waitForFunction(drawn, purpose, { timeout: 5000 }).catch(() => {
    throw new Error(`${what} hadn't painted its first frame 5 s after it opened`);
  });
  // Painted isn't in the recording yet: the screencast runs behind the window, by up to half a second on a busy machine
  // (a take started 150 ms after the paint opened on 0.4 s of empty screen, 400 ms after on 0.1 s).
  return Date.now() + 800;
};

/**
 * The frames as the video plays them: from `first` on, the last FADE fading into the FADE before `first`, so its end
 * runs into its start. Blended in the app window's canvas, as JPEGs like the screencast's.
 */
async function looped(page: Page, ticks: readonly Buffer[], first: number): Promise<Buffer[]> {
  const out = ticks.slice(first);
  for (let j = 0; j < FADE; j++) {
    const k = out.length - FADE + j;
    const from = out[k];
    const to = ticks[first - FADE + j];
    if (from === undefined || to === undefined) continue;
    const jpeg = await page.evaluate(
      async ({ a, b, t }) => {
        const bitmap = (s: string) => createImageBitmap(new Blob([Uint8Array.from(atob(s), (c) => c.charCodeAt(0))], { type: "image/jpeg" }));
        const [x, y] = await Promise.all([bitmap(a), bitmap(b)]);
        const canvas = new OffscreenCanvas(x.width, x.height);
        const ctx = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
        ctx.drawImage(x, 0, 0);
        ctx.globalAlpha = t;
        ctx.drawImage(y, 0, 0, x.width, x.height);
        const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg", quality: 0.92 })).arrayBuffer());
        let s = "";
        for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return btoa(s);
      },
      { a: from.toString("base64"), b: to.toString("base64"), t: (j + 1) / (FADE + 1) },
    );
    out[k] = Buffer.from(jpeg, "base64");
  }
  return out;
}

/** A screencast frame as the page's poster: a JPEG at `quality`, `width` px wide. */
async function poster(page: Page, jpeg: Buffer, width: number, quality: number, file: string) {
  const out = await page.evaluate(
    async ({ src, width, quality }) => {
      const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(src), (c) => c.charCodeAt(0))], { type: "image/jpeg" }));
      const canvas = new OffscreenCanvas(width, Math.round((bitmap.height * width) / bitmap.width));
      (canvas.getContext("2d") as OffscreenCanvasRenderingContext2D).drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg", quality })).arrayBuffer());
      let s = "";
      for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return btoa(s);
    },
    { src: jpeg.toString("base64"), width, quality },
  );
  writeFileSync(file, Buffer.from(out, "base64"));
}

/**
 * The ticks as the clip shows them: each its screencast frame, framed by the camera and with the cursor drawn over it,
 * at the full size. Drawn in the app window's canvas, a few ticks at a time, each frame sent over once while in use.
 */
async function film(
  page: Page,
  frames: ReadonlyArray<{ jpeg: Buffer }>,
  ticks: ReadonlyArray<{ frame: number } & Direction>,
  view: { width: number; height: number },
): Promise<Buffer[]> {
  const out: Buffer[] = [];
  const sent = new Set<number>();
  const BATCH = 8;
  for (let i = 0; i < ticks.length; i += BATCH) {
    const batch = ticks.slice(i, i + BATCH);
    const next = new Set(ticks.slice(i + BATCH, i + 2 * BATCH).map((k) => k.frame));
    const fresh = [...new Set(batch.map((b) => b.frame))].filter((f) => !sent.has(f));
    for (const f of fresh) sent.add(f);
    const jpegs = await page.evaluate(
      async ({ batch, fresh, keep, size, view }) => {
        const w = window as unknown as { __film?: Map<number, ImageBitmap> };
        const cache = (w.__film ??= new Map());
        for (const [f, src] of fresh) cache.set(f, await createImageBitmap(new Blob([Uint8Array.from(atob(src), (c) => c.charCodeAt(0))], { type: "image/jpeg" })));
        const canvas = new OffscreenCanvas(size.width, size.height);
        const ctx = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
        ctx.imageSmoothingQuality = "high";
        // The pointer as macOS draws it, its size on a 1x screen, tip at (0, 0) in CSS px: black, with a white rim.
        const arrow = new Path2D("M0.5 0.5 L0.5 16.3 L4.4 12.6 L6.9 18.4 L9.4 17.3 L7 11.7 L12.3 11.7 Z");
        const results: string[] = [];
        for (const { frame, shot, pointer } of batch) {
          const bitmap = cache.get(frame);
          if (bitmap === undefined) throw new Error(`frame ${String(frame)} was not sent`);
          const px = bitmap.width / view.width;
          const vw = view.width / shot.zoom;
          const vh = view.height / shot.zoom;
          const left = shot.x - vw / 2;
          const top = shot.y - vh / 2;
          ctx.drawImage(bitmap, left * px, top * px, vw * px, vh * px, 0, 0, size.width, size.height);
          const k = size.width / vw;
          ctx.save();
          // Hidden while it rests (camera.ts's alpha).
          ctx.globalAlpha = pointer.alpha;
          ctx.translate((pointer.x - left) * k, (pointer.y - top) * k);
          // It dips as it clicks, about its tip.
          ctx.scale(k * pointer.scale, k * pointer.scale);
          ctx.lineJoin = "round";
          ctx.shadowColor = "rgba(0,0,0,0.32)";
          ctx.shadowBlur = 2.5 * k;
          ctx.shadowOffsetY = 0.75 * k;
          // The white rim, a px outside the arrow, casts the shadow; the black arrow sits on it.
          ctx.lineWidth = 2;
          ctx.strokeStyle = "#fff";
          ctx.fillStyle = "#fff";
          ctx.stroke(arrow);
          ctx.fill(arrow);
          ctx.shadowColor = "transparent";
          ctx.fillStyle = "#000";
          ctx.fill(arrow);
          ctx.restore();
          const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg", quality: 0.96 })).arrayBuffer());
          let s = "";
          for (let j = 0; j < bytes.length; j += 0x8000) s += String.fromCharCode(...bytes.subarray(j, j + 0x8000));
          results.push(btoa(s));
        }
        for (const [f, bitmap] of cache) {
          if (keep.includes(f)) continue;
          bitmap.close();
          cache.delete(f);
        }
        return results;
      },
      {
        batch,
        fresh: fresh.map((f) => [f, frames[f]?.jpeg.toString("base64") ?? ""] as const),
        keep: [...next],
        size: FULL,
        view,
      },
    );
    out.push(...jpegs.map((j) => Buffer.from(j, "base64")));
    for (const f of sent) if (!next.has(f)) sent.delete(f);
  }
  return out;
}

/**
 * Where on the page two screencast frames differ, CSS px, or null when they don't: compared at an eighth of the
 * window's size, a cell of 25 px counting once a few of its pixels changed.
 */
async function effect(page: Page, before: Buffer, after: Buffer, view: { width: number; height: number }): Promise<Box | null> {
  return page.evaluate(
    async ({ a, b, view }) => {
      const w = view.width / 8;
      const h = view.height / 8;
      const pixels = async (src: string) => {
        const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(src), (c) => c.charCodeAt(0))], { type: "image/jpeg" }), { resizeWidth: w, resizeHeight: h, resizeQuality: "medium" });
        const canvas = new OffscreenCanvas(w, h);
        const ctx = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
        ctx.drawImage(bitmap, 0, 0);
        bitmap.close();
        return ctx.getImageData(0, 0, w, h).data;
      };
      const [x, y] = await Promise.all([pixels(a), pixels(b)]);
      const CELL = 25 / 8;
      const cols = Math.ceil(w / CELL);
      const counts = new Map<number, number>();
      for (let i = 0; i < w * h; i++) {
        const d = Math.abs((x[i * 4] ?? 0) - (y[i * 4] ?? 0)) + Math.abs((x[i * 4 + 1] ?? 0) - (y[i * 4 + 1] ?? 0)) + Math.abs((x[i * 4 + 2] ?? 0) - (y[i * 4 + 2] ?? 0));
        if (d < 48) continue;
        const cell = Math.floor((i % w) / CELL) + cols * Math.floor(Math.floor(i / w) / CELL);
        counts.set(cell, (counts.get(cell) ?? 0) + 1);
      }
      let box: { x0: number; y0: number; x1: number; y1: number } | null = null;
      for (const [cell, n] of counts) {
        if (n < 3) continue;
        const cx = (cell % cols) * 25;
        const cy = Math.floor(cell / cols) * 25;
        box = box === null ? { x0: cx, y0: cy, x1: cx + 25, y1: cy + 25 } : { x0: Math.min(box.x0, cx), y0: Math.min(box.y0, cy), x1: Math.max(box.x1, cx + 25), y1: Math.max(box.y1, cy + 25) };
      }
      return box === null ? null : { x: box.x0, y: box.y0, width: box.x1 - box.x0, height: box.y1 - box.y0 };
    },
    { a: before.toString("base64"), b: after.toString("base64"), view },
  );
}

/** Each recording's steps, as QA takes them: what the cursor and camera follow (camera.ts). */
const timelines = new WeakMap<Page, Step[]>();

/** Where `target` is on the page, CSS px. */
async function where(target: ReturnType<Page["locator"]>): Promise<Box> {
  const box = await target.first().boundingBox();
  if (box === null) throw new Error("a step's target has no box");
  return box;
}

/** Notes a step in the page's timeline. */
const note = (page: Page, kind: Step["kind"], at: number, until: number, box: Box, hint: Hint = {}) => timelines.get(page)?.push({ kind, at, until, box, ...hint });

/** A step's hint for the camera: `zoom: false` to leave it where it is, or a zoom of its own. */
type Hint = Pick<Step, "zoom">;

/**
 * Points the camera at what `targets` show, together, from `from` to `until`, while the app moves on its own: a take
 * with nothing to click.
 */
async function look(page: Page, from: number, until: number, ...targets: Array<ReturnType<Page["locator"]>>) {
  const boxes = await Promise.all(targets.map(where));
  const x = Math.min(...boxes.map((b) => b.x));
  const y = Math.min(...boxes.map((b) => b.y));
  const width = Math.max(...boxes.map((b) => b.x + b.width)) - x;
  const height = Math.max(...boxes.map((b) => b.y + b.height)) - y;
  note(page, "look", from, until, { x, y, width, height });
}

/** Clicks what `target` finds, then leaves no hover or focus ring behind. */
async function press(page: Page, target: ReturnType<Page["locator"]>, hint: Hint = {}) {
  const box = await where(target);
  const at = Date.now();
  note(page, "click", at, at, box, hint);
  await target.first().click();
  await page.mouse.move(2, 2);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
}

/** What a clip's run hands back: its takes, each [from, to] in this machine's ms, and its poster's moment. */
interface Run {
  readonly takes: ReadonlyArray<readonly [number, number]>;
  readonly poster: number;
}

/** A clip's run: QA at work in the app, from `start` (the screencast is up and the fade's frames are in). */
type Script = (page: Page, start: number) => Promise<Run>;

const tab = (page: Page, name: RegExp) => page.getByRole("tab", { name }).or(page.getByRole("radio", { name }));
/** A sidebar's row. */
const item = (page: Page, name: string | RegExp) => page.getByRole("button", { name }).or(page.getByRole("link", { name }));

/**
 * Types `text` into the chat's composer as a quick typist would, and sends it. `typing` is the first frame with a key
 * typed in it, where a clip that opens on the ask starts.
 */
async function ask(page: Page, text: string, frames: ReadonlyArray<{ at: number }>): Promise<{ typing: number; sent: number }> {
  const field = page.locator("[data-composer] textarea");
  const clicked = Date.now();
  note(page, "click", clicked, clicked, await where(field), { zoom: false });
  await field.click();
  let typed = 0;
  for (let i = 0; i < text.length; i += BURST) {
    const next = Date.now() + BURST_MS;
    await page.keyboard.insertText(text.slice(i, i + BURST));
    if (typed === 0) typed = Date.now();
    await sleepUntil(next);
  }
  const box = await where(page.locator("[data-composer]"));
  await sleepUntil(Date.now() + 150);
  await page.keyboard.press("Enter");
  const sent = Date.now();
  note(page, "type", typed, sent, box);
  return { typing: frames.find((x) => x.at > typed)?.at ?? typed, sent };
}

/** The phone's code, a digit as each shows after Take over. */
async function typeCode(page: Page, takenAt: number) {
  const from = takenAt + DIGIT_MS.first - 120;
  for (const [k, digit] of Array.from(CODE).entries()) {
    await sleepUntil(from + k * DIGIT_MS.every);
    await page.keyboard.type(digit);
  }
  note(page, "type", from, Date.now(), await where(page.getByLabel(/: your clicks and keys go to it/u)));
}

/** The clips, in the page's order. */
const clips = (frames: ReadonlyArray<{ at: number }>): Record<"lead" | "team" | "screens", Script> => ({
  // The ask, the lead's split and its three writers, #231 up; then the merge line as the batch goes through CI and
  // merges. Between them QA takes the phone over and hands it back, as the screens clip shows, so the order runs on.
  lead: async (page) => {
    const { typing, sent } = await ask(page, REQUEST, frames);
    // The screens are rows of the Agents list, under its agents.
    await sleepUntil(sent + 10_200);
    await press(page, page.getByRole("link", { name: /Tap through the saved cart/u }));
    await sleepUntil(sent + STEPS.phoneAsks + 1200);
    await press(page, page.getByRole("button", { name: "Take over", exact: true }));
    await typeCode(page, sent + STEPS.phoneAsks + 1200);
    await sleepUntil(sent + STEPS.phoneAsks + 3400);
    await press(page, page.getByRole("button", { name: /^Hand back/u }));
    // Well before the take: the panel still shows the phone's ended screen until the Shipping tab has drawn, which on a
    // busy machine can take a second.
    await sleepUntil(sent + STEPS.batch - 2400);
    await press(page, tab(page, /^Shipping/u));
    await page.locator('[data-screen^="prs"], [data-screen^="train"]').first().waitFor({ state: "visible", timeout: 10_000 });
    await look(page, sent + STEPS.batch + 200, sent + STEPS.merged + 600, page.locator('[data-screen^="prs"], [data-screen^="train"]'));
    await sleepUntil(sent + STEPS.merged + 2200);
    return { takes: [[typing, sent + 4900], [sent + STEPS.batch - 500, sent + STEPS.merged + 2200]], poster: sent + 4700 };
  },
  // checkout's chat: Sam's ask, Alice's beside it, and the lead's answer to both.
  team: async (page) => {
    const { typing, sent } = await ask(page, TEAM_REQUEST, frames);
    await sleepUntil(sent + TEAM_STEPS.said + 200);
    // The conversation, from Sam's ask to the lead's answer, once it is all there.
    await look(page, sent + 700, sent + TEAM_STEPS.said + 600, page.getByText(TEAM_REQUEST).first(), page.getByText(/^Sam, Alice: one order/u));
    await sleepUntil(sent + TEAM_STEPS.said + 1800);
    return { takes: [[typing, sent + TEAM_STEPS.said + 1800]], poster: sent + TEAM_STEPS.said + 1000 };
  },
  // The web writer's browser, live; then the phone asks for you, and you take it over, type the code and hand back.
  screens: async (page) => {
    const { sent } = await ask(page, REQUEST, frames);
    await sleepUntil(sent + STEPS.screens + 800);
    await press(page, page.getByRole("link", { name: /signed-in shopper/u }));
    const web = Math.max(sent + STEPS.screens + 1000, await painted(page, "signed-in shopper", "screens: the web screen"));
    await look(page, sent + STEPS.screens + 1500, sent + 8500, page.getByLabel(/^The page/u));
    await sleepUntil(sent + 9600);
    await press(page, page.getByRole("button", { name: "All screens" }));
    await sleepUntil(sent + 10_200);
    await press(page, page.getByRole("link", { name: /Tap through the saved cart/u }));
    const phone = Math.max(sent + STEPS.phoneAsks - 300, await painted(page, "Tap through the saved cart", "screens: the phone's screen"));
    const takeOver = sent + STEPS.phoneAsks + 800;
    await sleepUntil(takeOver);
    await press(page, page.getByRole("button", { name: "Take over", exact: true }));
    // The rest from when the phone's screen shows, yours: on a busy machine the click and the screen's first frame can
    // come a second or two late, and on fixed times the code, Hand back and the take's end would leave it out.
    await page.getByLabel(/: your clicks and keys go to it/u).first().waitFor({ state: "visible", timeout: 10_000 });
    const shown = Date.now();
    console.log(`screens: the phone's screen showed ${String(shown - takeOver)} ms after Take over was due`);
    await typeCode(page, shown);
    const typed = shown + DIGIT_MS.first + CODE.length * DIGIT_MS.every;
    await sleepUntil(typed + 600);
    await press(page, page.getByRole("button", { name: /^Hand back/u }));
    // The take ends from when the phone is the agent's again, so the hand-back and the saved cart after it are in it.
    await page.getByLabel(/: your clicks and keys go to it/u).first().waitFor({ state: "hidden", timeout: 10_000 });
    const back = Date.now();
    console.log(`screens: handed back ${String(back - typed - 600)} ms after Hand back was due`);
    // The phone's screen ends 600 ms before #233 opens; a take that ran into it would show its blank saving pane.
    if (back + 2400 > sent + STEPS.pr233 - 600) throw new Error(`screens: the take runs ${String(back + 2400 - sent - STEPS.pr233 + 600)} ms into the phone's screen ending`);
    await sleepUntil(back + 2400);
    return {
      takes: [[web, sent + 9300], [phone, back + 2400]],
      // The whole code in: the screencast runs behind the window, so a poster just after the last digit can miss it.
      poster: typed + 500,
    };
  },
});

/** Where each clip opens, after the storefront's Agents. */
const opening: Partial<Record<keyof ReturnType<typeof clips>, (page: Page) => Promise<void>>> = {
  // checkout's chat, the panel hidden: the clip is the conversation.
  team: async (page) => {
    await press(page, item(page, /^checkout\b/u));
    await page.locator("[data-composer] textarea").waitFor({ state: "visible", timeout: 10_000 });
    await press(page, page.locator('[data-opens="panel"]'));
  },
};

async function record(app: ElectronApplication, page: Page, settled: () => Promise<void>, clip: keyof ReturnType<typeof clips>, theme: "light" | "dark") {
  // A running clock from the fixture's "now": QA's fixed one never moves, and the merge line redraws only when a read's
  // answer is newer than the last (TrainPane's dataUpdatedAt stamp).
  const { now } = fixtureMeta(path.join(fixturesDir, "showcase-order.json"));
  await page.clock.install({ time: new Date(now ?? Date.now()) });
  await page.reload();
  await setView(app, page, "medium", theme);
  await show(page, "chat", `${CHAT}/agents`);
  await settled();
  // As on the site's shots (site.spec.ts): no sample-data banner or chip.
  // The hubs' rows name the two hubs, Acme and Personal, rather than sample data: they stay.
  await hideByClass(page, '[role="status"]', "Sample data, not connected", "display: none");
  await page.emulateMedia({ colorScheme: theme, reducedMotion: "no-preference" });
  await opening[clip]?.(page);
  await settle(page);

  const frames: Array<{ at: number; jpeg: Buffer }> = [];
  const steps: Step[] = [];
  timelines.set(page, steps);
  const cdp = await page.context().newCDPSession(page);
  // Each frame at when it was drawn (its swap time, seconds since the epoch), not when it arrived: on a busy machine a
  // big frame comes seconds late, and the cursor and camera, timed by the clicks themselves, would run ahead of it.
  cdp.on("Page.screencastFrame", ({ data, sessionId, metadata }) => {
    frames.push({ at: metadata.timestamp === undefined ? Date.now() : metadata.timestamp * 1000, jpeg: Buffer.from(data, "base64") });
    void cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 92, everyNthFrame: 1 });
  // The fade's frames come first.
  const start = Date.now() + (FADE * 1000) / FPS;
  await sleepUntil(start);
  const run = await clips(frames)[clip](page, start);
  await cdp.send("Page.stopScreencast");
  if (frames.length < 10) throw new Error(`the screencast sent ${String(frames.length)} frames`);

  // A steady rate: each tick shows the newest frame by then. The screencast sends one only when something drew. The
  // first take starts the fade's frames early, which the video then starts after.
  const at = (t: number) => Math.max(0, frames.findLastIndex((x) => x.at <= t));
  const ticks: Array<{ t: number; frame: number }> = [];
  run.takes.forEach(([from, to], n) => {
    for (let t = n === 0 ? from - (FADE * 1000) / FPS : from; t <= to; t += 1000 / FPS) ticks.push({ t, frame: at(t) });
  });
  const view = { width: 1400, height: 900 };
  // What each click changed: the camera frames it with the click.
  for (const [n, step] of steps.entries()) {
    if (step.kind !== "click" || step.zoom === false) continue;
    const after = Math.min(step.at + 800, (steps[n + 1]?.at ?? Infinity) - 50);
    const a = frames[at(step.at - 30)]?.jpeg;
    const b = frames[at(after)]?.jpeg;
    if (a === undefined || b === undefined) continue;
    const changed = await effect(page, a, b, view);
    if (changed !== null) steps[n] = { ...step, effect: changed };
  }
  // As far in as the recording's pixels go at the full size, so text stays as sharp as unzoomed.
  const cap = Math.min(1.8, (view.height * scale) / FULL.height);
  const directions = direct(steps, run.takes, { view, cap, fade: (FADE * 1000) / FPS }, ticks.map((k) => k.t));
  const video = await looped(page, await film(page, frames, ticks.map((k, n) => ({ frame: k.frame, ...(directions[n] as Direction) })), view), FADE);
  pacing(clip, frames, run.takes, directions.slice(FADE));
  // For ffmpeg, one after another in a file.
  const mjpeg = test.info().outputPath("frames.mjpeg");
  mkdirSync(path.dirname(mjpeg), { recursive: true });
  writeFileSync(mjpeg, "");
  for (const jpeg of video) appendFileSync(mjpeg, jpeg);
  const out = path.join(repo, "site", `showcase-${clip}-${theme}`);
  // The poster, lighter than a screencast frame: the page shows it until the video plays, and instead of it with
  // reduced motion. The whole window, without the cursor.
  const still = frames.findLast((x) => x.at <= run.poster)?.jpeg;
  if (still === undefined) throw new Error("no frame for the poster");
  await poster(page, still, 2800, 0.78, `${out}.jpg`);
  await poster(page, still, 1400, 0.8, `${out}-small.jpg`);
  // Two sizes: the window at 2x for a wide screen, and 720 rows for a small one (the page picks by the frame's pixels).
  // VP9 at a fixed quality (CRF), in two passes: UI text as sharp as the app's own on the big one.
  for (const [width, height, file, crf] of [[FULL.width, FULL.height, `${out}.webm`, 22], [1120, 720, `${out}-small.webm`, 30]] as const) {
    const log = path.join(test.info().outputPath(), `vp9-${String(height)}`);
    for (const pass of [1, 2]) {
      const encode = spawnSync(
        ffmpeg(),
        ["-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", String(FPS), "-c:v", "mjpeg", "-i", mjpeg, "-vf", `scale=${String(width)}:${String(height)}:flags=lanczos`, "-c:v", "libvpx-vp9", "-pix_fmt", "yuv420p", "-crf", String(crf), "-b:v", "0", "-pass", String(pass), "-passlogfile", log, "-g", String(2 * FPS), "-row-mt", "1", "-tile-columns", "2", "-threads", "4", "-auto-alt-ref", "1", "-lag-in-frames", "25", "-deadline", "good", "-cpu-used", pass === 1 ? "4" : "2", "-an", ...(pass === 1 ? ["-f", "webm", devNull] : [file])],
        { maxBuffer: 1 << 26 },
      );
      if (encode.status !== 0) throw new Error(`ffmpeg failed: ${String(encode.stderr)}`);
    }
  }
  // And as H.264, for Safari on an older iPhone or Mac, at about what x264's CRF 18 gives.
  // H.264 level 4.2 holds at most 8,704 macroblocks a frame and 522,240 a second: 1792x1152 at 60 fps (8,064 and
  // 483,840) is the most 14:9 under it, which older iPhones and iPads decode.
  await mp4(page, video, { width: 1792, height: 1152 }, "avc1.64002A", 42, 20, 12_000_000, `${out}.mp4`);
  await mp4(page, video, { width: 1120, height: 720 }, "avc1.640028", 40, 26, 5_000_000, `${out}-small.mp4`);
}

/**
 * Logs the clip's frame pacing: how often the screencast sent a frame over its takes (it sends one only when the app
 * drew), and how evenly the cursor and camera move from one 60 fps frame to the next while they move.
 */
function pacing(clip: string, frames: ReadonlyArray<{ at: number }>, takes: ReadonlyArray<readonly [number, number]>, moves: readonly Direction[]) {
  const gaps = takes.flatMap(([from, to]) => {
    const at = frames.filter((f) => f.at >= from && f.at <= to).map((f) => f.at);
    return at.slice(1).map((t, n) => t - (at[n] ?? t));
  });
  const sorted = gaps.toSorted((a, b) => a - b);
  const q = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0;
  const speed = (a: Direction, b: Direction) => Math.hypot(b.pointer.x - a.pointer.x, b.pointer.y - a.pointer.y);
  // A jump: a frame whose move is more than twice the larger of its neighbours', while moving faster than 2 px a frame.
  let jumps = 0;
  for (let n = 2; n < moves.length - 1; n++) {
    const [a, b, c, d] = [moves[n - 2], moves[n - 1], moves[n], moves[n + 1]];
    if (a === undefined || b === undefined || c === undefined || d === undefined) continue;
    const now = speed(b, c);
    if (now > 2 && now > 2 * Math.max(speed(a, b), speed(c, d))) jumps++;
  }
  console.log(`${clip}: screencast ${String(gaps.length + takes.length)} frames, every ${String(Math.round(q(0.5)))} ms (p95 ${String(Math.round(q(0.95)))}, longest ${String(Math.round(q(1)))}); ${String(moves.length)} frames at ${String(FPS)} fps, ${String(jumps)} cursor jumps`);
}

for (const clip of ["lead", "team", "screens"] as const) {
  for (const theme of ["light", "dark"] as const) {
    test(`showcase ${clip} ${theme}`, async () => {
      // Encoding four files at QA_SCALE=3 takes most of it on a busy machine.
      test.setTimeout(1_200_000);
      const { app, page, settled, close } = await launch("showcase-order", appMain, { realClock: true });
      try {
        await record(app, page, settled, clip, theme);
      } finally {
        await close();
      }
    });
  }
}

// The landing page's "Agents message each other" section (site/home.html): storefront's chat where its lead texts
// billing's lead and hears back (the showcase-relay fixture). Each text between the leads is only the quiet centred
// "Message to / from [avatar] billing" line (BotRelay.tsx). The chat's column, as on a Mac (no scroll bar), at 2x:
// site/showcase-relay-<theme>.jpg, with a -small twin at 1x. RELAY_PART is that column in the window's CSS pixels.
const RELAY_PART = { x: 262, y: 100, width: 710, height: 392 } as const;
for (const theme of ["light", "dark"] as const) {
  test(`showcase still relay ${theme}`, async () => {
    test.setTimeout(120_000);
    const { app, page, settled, close } = await launch("showcase-relay", appMain, { realClock: true });
    try {
      const { now } = fixtureMeta(path.join(fixturesDir, "showcase-relay.json"));
      await page.clock.install({ time: new Date(now ?? Date.now()) });
      await page.reload();
      await setView(app, page, "medium", theme);
      await show(page, "chat", CHAT);
      await settled();
      await hideByClass(page, '[role="status"]', "Sample data, not connected", "display: none");
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "no-preference" });
      await page.addStyleTag({ content: "*::-webkit-scrollbar { display: none !important; } * { scrollbar-width: none !important; } [data-island] { visibility: hidden !important; }" });
      await page.mouse.move(2, 2);
      await settle(page);
      // Everything the still tells must be inside its part, so a change to the chat's layout fails the run rather than
      // cropping something else.
      for (const text of ["Message to", "Message from", "Add Apple Pay to the checkout.", "a reviewer is on it"]) {
        // The chat's own line, among the sidebar's preview of it and the screen reader's copy.
        const boxes = await Promise.all((await page.getByText(text, { exact: false }).all()).map((l) => l.boundingBox()));
        const p = RELAY_PART;
        const inside = boxes.some((b) => b !== null && b.width > 4 && b.x >= p.x && b.y >= p.y && b.x + b.width <= p.x + p.width && b.y + b.height <= p.y + p.height);
        if (!inside) throw new Error(`"${text}" isn't inside the relay still's part of the window (${JSON.stringify(boxes)}): move RELAY_PART`);
      }
      const full = test.info().outputPath(`relay-${theme}.png`);
      await page.screenshot({ path: full, type: "png", caret: "hide" });
      console.log(`relay: ${full}`);
      const shot = await page.screenshot({ clip: RELAY_PART, type: "jpeg", quality: 95, animations: "disabled", caret: "hide" });
      const out = path.join(repo, "site", `showcase-relay-${theme}`);
      await poster(page, shot, RELAY_PART.width * 2, 0.85, `${out}.jpg`);
      await poster(page, shot, RELAY_PART.width, 0.85, `${out}-small.jpg`);
    } finally {
      await close();
    }
  });
}

// The landing page's hero film (site/home.html): the app's window as on a Mac, filling a 14-inch laptop's screen under
// its menu bar (1344x840 points: the laptop's next larger text size, so it reads on the page), on the showcase-story
// fixture: you type a request and send it, the lead answers, its agents start and work in the panel, their PRs open and
// merge, and a second request goes the same way, which leaves the window as it was at the start: the film goes round. The app draws every frame itself: as in "showcase simple" below, the page's clock and animations, and the
// fixture's own timers in main, all move one 60th of a second at a time, so the film is even whatever this machine's
// speed. The frames are PNGs at just over 2x (QA_SCALE=2.3125, twice the pixels the page shows them at), which
// scripts/hero/render.py makes the film and its still from (site/README.md).
const HERO_SCALE = 2.3125;
/** The film's beats, in ms: the window at rest, a character each `key` ms, a breath before the send, then STORY; the
 * bots come to rest for the last `still` ms. */
const HERO_MS = { open: 500, key: 26, think: 380, still: 700 } as const;
const HERO_SEED = Number(process.env["HERO_SEED"] ?? 7);
/** HERO_EVERY=30 shoots two frames a second, to judge the pace before the whole film. */
const EVERY = Number(process.env["HERO_EVERY"] ?? 1);
test("showcase hero", async () => {
  test.setTimeout(1_800_000);
  if (scale !== HERO_SCALE) throw new Error(`record the hero's film at QA_SCALE=${String(HERO_SCALE)}: twice the pixels the page shows it at`);
  const { app, page, settled, close } = await launch("showcase-story", appMain, { realClock: true });
  try {
    const { now } = fixtureMeta(path.join(fixturesDir, "showcase-story.json"));
    await page.clock.install({ time: new Date(now ?? Date.now()) });
    // The bots' blinks and glances fall alike in every take.
    await page.addInitScript((seed) => {
      let n = seed;
      Math.random = () => (n = (n * 48_271) % 2_147_483_647) / 2_147_483_647;
    }, HERO_SEED);
    await page.reload();
    await setView(app, page, "hero", "light");
    await show(page, "chat", `${CHAT}/agents`);
    await settled();
    await asOnAMac(page);
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "no-preference" });
    // The window rests at the start as it does at the end, the caret in the empty composer: the film loops there. It
    // stays lit instead of blinking on the machine's clock, which the film's isn't.
    await page.addStyleTag({ content: "* { caret-animation: manual; }" });
    await page.mouse.move(2, 2);
    await page.locator("[data-composer] textarea").focus();
    await botsStill(page, true);
    await settle(page);
    // Their springs have settled within 0.6 s.
    await page.waitForTimeout(800);

    const dir = test.info().outputPath("frames");
    mkdirSync(dir, { recursive: true });
    const stage = await stepped(page);
    await botsStill(page, false);
    let frames = 0;
    const film = async (ms: number, each: () => Promise<void> = async () => {}) => {
      for (const end = stage.clock() + ms; stage.clock() < end - 0.5; ) {
        await stage.tick();
        await each();
        if (frames++ % EVERY === 0) await page.screenshot({ type: "png", caret: "initial", path: path.join(dir, `${String(frames - 1).padStart(4, "0")}.png`) });
      }
    };
    const asks = [
      { text: REQUEST, rest: HERO_MS.open, until: STORY.second - SECOND.length * HERO_MS.key - HERO_MS.think - HERO_MS.open },
      { text: SECOND, rest: HERO_MS.open, until: Infinity },
    ];
    for (const ask of asks) {
      await film(ask.rest);
      let typed = 0;
      const from = stage.clock();
      await film(ask.text.length * HERO_MS.key, async () => {
        for (; typed < ask.text.length && typed * HERO_MS.key <= stage.clock() - from; typed++) await page.keyboard.insertText(ask.text[typed] ?? "");
      });
      await film(HERO_MS.think);
      // The send: main's answer sets a timer for each beat of the story. They are held, and fire on the film's clock.
      await app.evaluate(() => {
        const main = globalThis as unknown as { __held: Array<{ ms: number; run: () => void }>; __set: typeof setTimeout };
        main.__held = [];
        main.__set = globalThis.setTimeout;
        globalThis.setTimeout = ((run: () => void, ms = 0) => main.__held.push({ ms, run })) as unknown as typeof setTimeout;
      });
      await page.keyboard.press("Enter");
      const sent = stage.clock();
      // The app asks main over IPC, on the machine's clock.
      const held = () => app.evaluate(() => (globalThis as unknown as { __held: Array<{ ms: number }> }).__held.map((h) => h.ms));
      for (const until = Date.now() + 5000; (await held()).filter((ms) => ms > 1000).length < 6; await film(1)) {
        if (Date.now() > until) throw new Error("the send set none of the story's timers");
      }
      const beats = await app.evaluate(() => {
        const main = globalThis as unknown as { __held: Array<{ ms: number }>; __set: typeof setTimeout };
        globalThis.setTimeout = main.__set;
        return main.__held.map((h) => h.ms);
      });
      console.log(`hero: sent at ${String(Math.round(sent))} ms, ${String(beats.length)} timers held`);
      let played = -1;
      let still = false;
      await film(Math.min(ask.until - (stage.clock() - sent), LOOP - stage.clock()), async () => {
        if (!still && stage.clock() >= LOOP - HERO_MS.still) await botsStill(page, (still = true));
        const at = stage.clock() - sent;
        if (!beats.some((ms) => ms > played && ms <= at)) return;
        await app.evaluate(
          (_, { played, at }) => {
            for (const h of (globalThis as unknown as { __held: Array<{ ms: number; run: () => void }> }).__held) if (h.ms > played && h.ms <= at) h.run();
          },
          { played, at },
        );
        played = at;
        // What main sent, and what the app reads because of it, come over IPC: on the machine's clock, not the film's.
        await new Promise((done) => setTimeout(done, 120));
      });
    }
    // One more, the next round's first: render.py checks it is the film's first, and leaves it out.
    await stage.tick();
    await page.screenshot({ type: "png", caret: "initial", path: path.join(dir, `${String(frames).padStart(4, "0")}.png`) });
    console.log(`hero: ${String(frames)} frames in ${dir}, and the next round's first`);
  } finally {
    await close();
  }
});

/** Every bot settles into its still pose and stays there, as the app has them do in a window without the focus
 * (botLife.ts), or comes back to life: the round begins and ends on that one pose. Only the bots ask hasFocus on a focus
 * event; the app's beat goes on, as the focus never left. */
async function botsStill(page: Page, still: boolean) {
  await page.evaluate((focused) => {
    document.hasFocus = () => focused;
    window.dispatchEvent(new Event("focus"));
  }, !still);
}

/** The window as on a Mac: its traffic lights where hiddenInset puts them (shared/frame.ts's TRAFFIC_LIGHTS, macOS 26's
 * size and pitch, recordConfig.ts's trafficLights), the sidebar's first row left to them (tokens.css), a Mac's shortcuts,
 * and no scroll bar (a Mac's hide while nothing scrolls). And no sample-data banner, nor the glass it leaves. */
async function asOnAMac(page: Page) {
  await hideByClass(page, '[role="status"]', "Sample data, not connected", "display: none");
  await page.evaluate(() => {
    document.documentElement.dataset["platform"] = "darwin";
    const top = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--top-bar-height")) || 52;
    const lights = document.createElement("div");
    lights.setAttribute("aria-hidden", "true");
    lights.style.cssText = `position:fixed;z-index:2147483647;left:21px;top:${(top - 16) / 2 + 1}px;display:flex;gap:9px;pointer-events:none`;
    for (const [fill, edge] of [["#ff5f57", "#e0443e"], ["#febc2e", "#dea123"], ["#28c840", "#1aab29"]]) {
      const dot = document.createElement("span");
      dot.style.cssText = `width:14px;height:14px;border-radius:50%;background:${fill};box-shadow:inset 0 0 0 .5px ${edge}`;
      lights.append(dot);
    }
    document.body.append(lights);
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) if (n.textContent?.includes("Ctrl+")) n.textContent = n.textContent.replaceAll("Ctrl+", "⌘");
    // The top row's glass sheet for the banner (layout.module.css .bannered): a lighter band across the window's top.
    const row = document.querySelector("main ~ header[data-floats]");
    const glass = [...(row?.classList ?? [])].map((c) => `.${CSS.escape(c)}`).join("");
    if (glass === "") throw new Error("no top row to take the banner's glass from");
    const style = document.createElement("style");
    style.textContent = `${glass}::before { display: none !important; } *::-webkit-scrollbar { display: none !important; } * { scrollbar-width: none !important; }`;
    document.head.append(style);
  });
}

/** One clock for a film: the page's timeline held still and its timers paused, both moved a frame at a time by `tick`. */
async function stepped(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Animation.enable");
  await cdp.send("Animation.setPlaybackRate", { playbackRate: 0 });
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 50);
  let clock = 0;
  let ran = 0;
  const tick = async () => {
    clock += 1000 / FPS;
    const due = Math.round(clock) - ran;
    if (due > 0) await page.clock.runFor(due);
    ran += due;
    await page.evaluate((t) => {
      const w = window as unknown as { __born?: Map<Animation, number> };
      const born = (w.__born ??= new Map());
      for (const a of document.getAnimations()) {
        if (!born.has(a)) born.set(a, t - Number(a.currentTime ?? 0));
        a.currentTime = Math.max(0, t - (born.get(a) ?? t));
      }
    }, clock);
  };
  return { tick, clock: () => clock };
}

// The landing page's "What is a software factory?" (site/home.html): the loop drawn with the app's own pieces, each cut
// out of the real app at 2x on a transparent ground (site/factory/, made from these PNGs as site/README.md says).
// On showcase-factory with no motion: you ask to save carts; your bubble, its three agents' rows, then on the Shipping
// tab each agent's pull request as it opens, in review with its checks running, and again once three models approved
// it with its checks passed; then each agent finished, its row under Finished in the order's own view (the Agents
// tab lists only agents at work); then the lead's bubble once the batch merged. The bubbles and the finished rows are
// cut at their columns' widths on the page (FACTORY_WIDTHS), so they wrap and sit there as the app sets them.
/** The order the agents are on (showcase ORDER): its own view lists them once finished. */
const ORDER_ID = "W21";
const FACTORY_AGENTS = ["Save carts per shopper", "Bring the saved cart back on the web", "Bring the saved cart back in the iPhone app"];
const FACTORY_PRS = ["Carts are saved per shopper", "The web cart comes back at sign-in", "The iPhone app picks up the saved cart"];
const FACTORY_WIDTHS = { ask: 236, agent: 396, done: 404, wide: 900 } as const;
/** One piece: the element alone, every ancestor's background and shadow cleared so only it shows. */
async function piece(page: Page, target: Locator, file: string, width?: number) {
  await target.waitFor({ state: "visible", timeout: 10_000 });
  const clip = await target.evaluate((el, w) => {
    for (let n = el.parentElement; n; n = n.parentElement) n.classList.add("qa-bare");
    if (w > 0 && el instanceof HTMLElement) el.style.maxWidth = `${String(w)}px`;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  }, width ?? 0);
  await page.screenshot({ path: file, clip, omitBackground: true, animations: "disabled", caret: "hide", type: "png" });
  await target.evaluate((el) => {
    if (el instanceof HTMLElement) el.style.maxWidth = "";
    for (const n of document.querySelectorAll(".qa-bare")) n.classList.remove("qa-bare");
  });
  console.log(`factory: ${file} (${String(Math.round(clip.width))}x${String(Math.round(clip.height))} css px)`);
}
for (const theme of ["light", "dark"] as const) {
  test(`showcase still factory ${theme}`, async () => {
    test.setTimeout(120_000);
    if (scale !== 2) throw new Error("cut the factory's pieces at QA_SCALE=2: the page shows them at 2x");
    const { app, page, settled, close } = await launch("showcase-factory", appMain, { realClock: true });
    try {
      const { now } = fixtureMeta(path.join(fixturesDir, "showcase-factory.json"));
      await page.clock.install({ time: new Date(now ?? Date.now()) });
      await page.reload();
      await setView(app, page, "medium", theme);
      await show(page, "chat", `${CHAT}/agents`);
      await settled();
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await page.addStyleTag({ content: ".qa-bare, .qa-bare::before, .qa-bare::after { background: transparent !important; box-shadow: none !important; }" });
      await settle(page);
      const field = page.locator("[data-composer] textarea");
      await field.click();
      await field.fill(REQUEST);
      await page.keyboard.press("Enter");
      const sent = Date.now();
      await page.mouse.move(2, 2);
      const out = (name: string) => test.info().outputPath(`${name}-${theme}.png`);
      const row = (text: string) => page.getByText(text, { exact: true }).first().locator("xpath=ancestor::a[1]");
      const bubble = (text: string | RegExp) =>
        page.getByText(text, { exact: true }).first().locator('xpath=ancestor::div[contains(@class,"bubble")][1]');
      await sleepUntil(sent + 2700);
      await piece(page, bubble(REQUEST), out("ask"), FACTORY_WIDTHS.ask);
      for (const [i, text] of FACTORY_AGENTS.entries()) await piece(page, row(text), out(`agent-${String(i + 1)}`));
      await page.getByRole("tab", { name: /^Shipping/u }).or(page.getByRole("radio", { name: /^Shipping/u })).click();
      // Each in review as it opens, and #231 approved before the other two open.
      const prAt = async (i: number, at: number, state: "review" | "ready") => {
        await sleepUntil(sent + at);
        const word = state === "review" ? "in review" : "ready to merge";
        await piece(page, row(FACTORY_PRS[i] ?? "").filter({ hasText: word }), out(`pr-${String(i + 1)}-${state}`));
      };
      await prAt(0, STEPS.pr231 + 900, "review");
      await prAt(0, STEPS.approve231 + 900, "ready");
      await prAt(1, STEPS.pr232 + 900, "review");
      await prAt(2, STEPS.pr233 + 600, "review");
      // Approved together, before the batch takes them to its final checks.
      await prAt(1, STEPS.approved, "ready");
      await prAt(2, STEPS.approved, "ready");
      // Each writer finished once its PR opened: off the Agents tab, under Finished in its order's own view.
      await page.getByRole("tab", { name: /^Agents/u }).or(page.getByRole("radio", { name: /^Agents/u })).click();
      await page.evaluate((order) => (window.location.hash = window.location.hash.replace(/\/agents(?=[?]|$)/u, `/agents/${order}`)), ORDER_ID);
      for (const [i, text] of FACTORY_AGENTS.entries()) await piece(page, row(text).filter({ hasText: /done$/u }), out(`agent-${String(i + 1)}-done`), FACTORY_WIDTHS.agent);
      await sleepUntil(sent + STEPS.merged + FACTORY_LATER + 1200);
      await piece(page, bubble(/merged as one batch/u), out("done"), FACTORY_WIDTHS.done);
      await piece(page, bubble(/merged as one batch/u), out("done-wide"), FACTORY_WIDTHS.wide);
    } finally {
      await close();
    }
  });
}

// The landing page's section "Others chase complexity" (site/home.html): the app in a small window, as on a Mac (traffic
// lights, ⌘ shortcuts), on storefront's chat (the showcase-simple fixture: a morning of short asks, no screens). The
// sidebar closes with the app's own slide (⌘B), then the panel with its own (⌥⌘B), the chat gliding to the middle,
// leaving the conversation alone. Every frame is the app drawn at that frame's time on one clock: the page's own
// timeline is held still (CDP's Animation.setPlaybackRate 0) and every animation on it set to the frame's time, and
// the page's timers (Playwright's clock: the agents' glyphs step on the app's beat) run to the same time, so the
// glyphs keep their tempo through the slides, whatever this machine's speed. The slides are slowed to SIMPLE_MS on
// SIMPLE_EASE: the app's take 120 ms and 220 ms on curves that do most of their way in the first frames, quick under
// a key but, slowed, a jolt and then a crawl:
// site/showcase-simple-<theme>.webm (VP9) and .mp4 (H.264) at the window's 2x, its first frame the poster,
// showcase-simple-open-<theme>.jpg, and its last the still for reduced motion, showcase-simple-folded-<theme>.jpg.
const SIMPLE = { width: 1024, height: 640 } as const;
/** The clip's beats, in ms: the window as it is, the sidebar's slide, a breath, the panel's, the settled end. */
const SIMPLE_MS = { open: 400, sidebar: 520, between: 140, panel: 580, end: 360 } as const;
/** A calm ease in and out for the slowed slides: it sets off gently, travels, and comes to rest. */
const SIMPLE_EASE = "cubic-bezier(0.4, 0, 0.2, 1)";
for (const theme of ["light", "dark"] as const) {
  test(`showcase simple ${theme}`, async () => {
    test.setTimeout(300_000);
    if (scale !== 2) throw new Error("record the simple clip at QA_SCALE=2: the page shows it at the window's 2x");
    const { app, page, settled, close } = await launch("showcase-simple", appMain, { realClock: true });
    try {
      const { now } = fixtureMeta(path.join(fixturesDir, "showcase-simple.json"));
      await page.clock.install({ time: new Date(now ?? Date.now()) });
      await page.reload();
      await setView(app, page, "window", theme);
      await show(page, "chat", `${CHAT}/agents`);
      await settled();
      await asOnAMac(page);
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "no-preference" });
      const rest = async () => {
        await page.mouse.move(2, 2);
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await settle(page);
      };
      await rest();
      const shoot = () => page.screenshot({ type: "jpeg", quality: 95, caret: "hide" });
      const frames: Buffer[] = [];
      const { tick, clock } = await stepped(page);
      const film = async (ms: number) => {
        for (const end = clock() + ms; clock() < end - 0.5; ) {
          await tick();
          frames.push(await shoot());
        }
      };
      // One slide: its shortcut as one key event with its modifiers on it (a held ⌘ shows the sidebar's quick-switch
      // numbers), then what it starts moving (the side's transition, the chat's and the pill's glides) slowed to `ms`
      // on SIMPLE_EASE. The side's fallback for a missed transitionend (useSlide's 400 ms) waits for the slower end.
      const slide = async (key: string, alt: boolean, ms: number) => {
        await page.evaluate(async ({ alt, mac, ms, SIMPLE_EASE }) => {
          const w = window as unknown as { __born?: Map<Animation, number>; __set?: typeof setTimeout };
          const set = (w.__set ??= window.setTimeout.bind(window));
          window.setTimeout = ((f: TimerHandler, wait?: number, ...rest: unknown[]) => set(f, wait === 400 ? ms + 400 : wait, ...rest)) as typeof setTimeout;
          const init = { key: "b", code: "KeyB", ctrlKey: !mac, metaKey: mac, altKey: alt, bubbles: true, cancelable: true };
          const at = document.activeElement ?? document;
          at.dispatchEvent(new KeyboardEvent("keydown", init));
          at.dispatchEvent(new KeyboardEvent("keyup", init));
          // React commits the key's update after the event, in a microtask: a message (not on the paused clock) comes after.
          await new Promise<void>((done) => {
            const { port1, port2 } = new MessageChannel();
            port1.onmessage = () => done();
            port2.postMessage(null);
          });
          // The sides' slides and the app's own glides with them (the chat's rows, the composer's width), not CSS animations.
          const moves = (a: Animation) => (a instanceof CSSTransition ? a.transitionProperty === "transform" : !(a instanceof CSSAnimation));
          const started = document.getAnimations().filter((a) => !w.__born?.has(a) && moves(a));
          for (const a of started) a.effect?.updateTiming({ duration: ms, easing: SIMPLE_EASE });
          window.setTimeout = set;
          return started.length;
        }, { alt, mac: process.platform === "darwin", ms, SIMPLE_EASE }).then((n) => {
          if (n === 0) throw new Error(`${key} started no slide`);
          console.log(`simple ${theme}: ${key} moves ${String(n)} things over ${String(ms)} ms`);
        });
        await film(ms);
      };
      await film(SIMPLE_MS.open);
      const first = frames[0];
      if (first === undefined) throw new Error("no first frame");
      await slide("⌘B", false, SIMPLE_MS.sidebar);
      await film(SIMPLE_MS.between);
      if (await page.getByRole("navigation", { name: "Sidebar" }).count()) throw new Error("the sidebar is still there after its slide");
      await slide("⌥⌘B", true, SIMPLE_MS.panel);
      await film(SIMPLE_MS.end);
      if (await page.getByRole("complementary", { name: "Bot panel" }).count()) throw new Error("the panel is still there after its slide");
      const last = frames.at(-1) ?? first;
      const out = path.join(repo, "site", `showcase-simple-${theme}`);
      const size = { width: SIMPLE.width * 2, height: SIMPLE.height * 2 };
      await poster(page, first, size.width, 0.85, path.join(repo, "site", `showcase-simple-open-${theme}.jpg`));
      await poster(page, last, size.width, 0.85, path.join(repo, "site", `showcase-simple-folded-${theme}.jpg`));
      const mjpeg = test.info().outputPath("frames.mjpeg");
      mkdirSync(path.dirname(mjpeg), { recursive: true });
      writeFileSync(mjpeg, "");
      for (const jpeg of frames) appendFileSync(mjpeg, jpeg);
      const log = path.join(test.info().outputPath(), "vp9");
      for (const pass of [1, 2]) {
        const encode = spawnSync(
          ffmpeg(),
          ["-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", String(FPS), "-c:v", "mjpeg", "-i", mjpeg, "-c:v", "libvpx-vp9", "-pix_fmt", "yuv420p", "-crf", "20", "-b:v", "0", "-pass", String(pass), "-passlogfile", log, "-g", String(2 * FPS), "-row-mt", "1", "-tile-columns", "2", "-threads", "4", "-auto-alt-ref", "1", "-lag-in-frames", "25", "-deadline", "good", "-cpu-used", pass === 1 ? "4" : "2", "-an", ...(pass === 1 ? ["-f", "webm", devNull] : [`${out}.webm`])],
          { maxBuffer: 1 << 26 },
        );
        if (encode.status !== 0) throw new Error(`ffmpeg failed: ${String(encode.stderr)}`);
      }
      // 2048x1280 is past H.264 level 4.2's frame size: level 5.1, which every Mac and iPhone Safari runs on decodes.
      await mp4(page, frames, size, "avc1.640033", 51, 20, 12_000_000, `${out}.mp4`);
      console.log(`simple ${theme}: ${String(frames.length)} frames`);
    } finally {
      await close();
    }
  });
}

