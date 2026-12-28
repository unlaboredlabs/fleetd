// A file's trip on a weak link: a drop mid-upload or mid-read costs the piece it cut off, not the file, against a hub
// that resumes; an older hub still gets the whole file, sent again from its start, and sends whole files back.
import { describe, expect, it } from "vitest";
import { ATTACHMENT_PART_BYTES } from "./contracts";
import { FIRST_PIECE_BYTES, PIECE_TARGET_MS, READ_PIECE_BYTES, UP_LAST_PIECE_BYTES, UP_PIECE_TARGET_MS, readFile, sendFile, type TransferCall, type TransferOutcome } from "./transfer";

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
const unb64 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, "base64"));
const fileOf = (n: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (i * 7) % 251);
const noWait = () => Promise.resolve();
const ok = (output: unknown): TransferOutcome => ({ ok: true, output });
const refuse = (code: string, message: string): TransferOutcome => ({ ok: false, error: { code, message } });

/**
 * The hub's attachment calls as a hub keeps them, `resumes` as this one does (a piece sent again is taken, a put sent
 * again names its file, a read has offsets and previews) or not, as an older one. `drop(n, tool)` says what the link
 * does to the n-th call: "before" fails it on its way, "after" loses its answer once the hub has done it.
 */
const fakeHub = (resumes: boolean, drop: (n: number, tool: string) => "before" | "after" | undefined = () => undefined) => {
  const uploads = new Map<string, { chunks: Uint8Array[]; size: number; stored?: string }>();
  const join = (chunks: readonly Uint8Array[]): Uint8Array => new Uint8Array(Buffer.concat(chunks));
  const files = new Map<string, Uint8Array>();
  const calls: { tool: string; input: Record<string, unknown> }[] = [];
  let next = 0;
  const handle = (tool: string, input: Record<string, unknown>): TransferOutcome => {
    if (tool === "attachment_part") {
      const piece = unb64(String(input["dataB64"]));
      const id = input["uploadId"] as string | undefined;
      const up: { chunks: Uint8Array[]; size: number; stored?: string } | undefined = id === undefined ? { chunks: [], size: 0 } : uploads.get(id);
      if (up === undefined) return refuse("not_found", `No upload ${String(id)}.`);
      const key = id ?? `U${String(++next)}`;
      uploads.set(key, up);
      if (up.stored !== undefined) return refuse("invalid", `Upload ${key} is already stored, as ${up.stored}.`);
      const offset = Number(input["offset"] ?? 0);
      const same = () => Buffer.from(join(up.chunks).subarray(offset)).equals(Buffer.from(piece));
      if (resumes && offset + piece.length === up.size && same()) return ok({ uploadId: key, bytes: up.size });
      if (offset !== up.size) return refuse("invalid", `Upload ${key} holds ${String(up.size)} bytes, not ${String(offset)}.`);
      up.chunks.push(piece);
      up.size += piece.length;
      return ok({ uploadId: key, bytes: up.size });
    }
    if (tool === "attachment_put") {
      const id = input["uploadId"] as string | undefined;
      const up = id === undefined ? { chunks: [], size: 0 } : uploads.get(id);
      if (up === undefined) return refuse("not_found", `No upload ${String(id)}.`);
      if (up.stored !== undefined) return ok({ attachmentId: up.stored, bytes: files.get(up.stored)?.length });
      const whole = join([...up.chunks, unb64(String(input["dataB64"]))]);
      const attachmentId = `F${String(files.size + 1)}`;
      files.set(attachmentId, whole);
      if (id !== undefined) {
        if (resumes) up.stored = attachmentId;
        else uploads.delete(id);
      }
      return ok({ attachmentId, bytes: whole.length });
    }
    const file = files.get(String(input["attachmentId"]));
    if (file === undefined) return refuse("not_found", "No attachment.");
    const head = { attachmentId: input["attachmentId"], name: "a.zip", mime: "application/zip", bytes: file.length };
    if (resumes && input["maxSide"] !== undefined) return ok({ ...head, mime: "image/jpeg", dataB64: "c21hbGw=", preview: true });
    if (resumes && input["offset"] !== undefined) {
      const at = Number(input["offset"]);
      return ok({ ...head, offset: at, dataB64: b64(file.subarray(at, at + Number(input["length"] ?? ATTACHMENT_PART_BYTES))) });
    }
    return ok({ ...head, dataB64: b64(file) });
  };
  const call: TransferCall = (tool, input) => {
    calls.push({ tool, input });
    const how = drop(calls.length, tool);
    if (how === "before") return Promise.resolve(refuse("disconnected", "The app disconnected from the workspace."));
    const out = handle(tool, input);
    return Promise.resolve(how === "after" ? refuse("disconnected", "The connection to the workspace dropped before it answered.") : out);
  };
  return { call, calls, files };
};

const send = (call: TransferCall, bytes: Uint8Array, progress?: (d: number) => void) =>
  sendFile(call, bytes.length, (start, end) => b64(bytes.subarray(start, end)), "a.zip", "application/zip", progress, noWait);

describe("sending a file", () => {
  const bytes = fileOf(ATTACHMENT_PART_BYTES * 2 + 10);

  it("goes on after a piece whose answer was lost, sending only that piece again", async () => {
    const hub = fakeHub(true, (n) => (n === 2 ? "after" : n === 3 ? "before" : undefined));
    const seen: number[] = [];
    const sent = await send(hub.call, bytes, (d) => seen.push(d));
    expect(sent).toEqual({ ok: true, attachmentId: "F1", bytes: bytes.length });
    expect(Buffer.from(hub.files.get("F1") ?? []).equals(Buffer.from(bytes))).toBe(true);
    // part (small, the first), part (answer lost), part again (link still down), part again, put.
    expect(hub.calls.map((c) => [c.tool, c.input["offset"]])).toEqual([
      ["attachment_part", undefined],
      ["attachment_part", FIRST_PIECE_BYTES],
      ["attachment_part", FIRST_PIECE_BYTES],
      ["attachment_part", FIRST_PIECE_BYTES],
      ["attachment_put", undefined],
    ]);
    expect(seen.at(-1)).toBe(1);
  });

  it("sends the file again from its start to an older hub, which refuses the piece it had", async () => {
    const hub = fakeHub(false, (n) => (n === 2 ? "after" : undefined));
    expect(await send(hub.call, bytes)).toEqual({ ok: true, attachmentId: "F1", bytes: bytes.length });
    expect(Buffer.from(hub.files.get("F1") ?? []).equals(Buffer.from(bytes))).toBe(true);
    expect(hub.calls.filter((c) => c.tool === "attachment_part" && c.input["uploadId"] === undefined)).toHaveLength(2);
  });

  it("goes again from its start, once, when a new key doesn't know its upload: at a piece or at the put", async () => {
    for (const cut of ["attachment_part", "attachment_put"]) {
      const hub = fakeHub(true);
      let gone = 0;
      const call: TransferCall = (tool, input, ms) =>
        tool === cut && input["uploadId"] !== undefined && gone++ === 0 ? Promise.resolve({ ok: false, error: { code: "not_found", message: "No upload." } }) : hub.call(tool, input, ms);
      expect(await send(call, bytes)).toEqual({ ok: true, attachmentId: "F1", bytes: bytes.length });
      expect(Buffer.from(hub.files.get("F1") ?? []).equals(Buffer.from(bytes))).toBe(true);
      const never: TransferCall = (tool, input, ms) =>
        input["uploadId"] !== undefined ? Promise.resolve({ ok: false, error: { code: "not_found", message: "No upload." } }) : hub.call(tool, input, ms);
      expect(await send(never, bytes)).toEqual({ ok: false, message: "No upload." });
    }
  });
});

describe("reading a file", () => {
  const stored = async (resumes: boolean, size: number, drop?: (n: number, tool: string) => "before" | "after" | undefined) => {
    const hub = fakeHub(resumes, drop);
    const bytes = fileOf(size);
    expect((await send(hub.call, bytes)).ok).toBe(true);
    hub.calls.length = 0;
    return { hub, bytes };
  };
  const ref = { projectRef: { machineId: "devbox", projectId: "app" }, attachmentId: "F1" };

  it("reads it in pieces that join as its base64, going on from where a drop stopped", async () => {
    const { hub, bytes } = await stored(true, READ_PIECE_BYTES * 2 + 5, (n, tool) => (tool === "attachment_get" && n === 2 ? "after" : undefined));
    const got = await readFile(hub.call, ref, undefined, noWait);
    expect(got.ok && Buffer.from(got.file.dataB64, "base64").equals(Buffer.from(bytes))).toBe(true);
    expect(got.ok && got.file.offset).toBeUndefined();
    // A small first, then the second and third together at the size this fast link takes; the second again once the
    // link is back.
    const third = FIRST_PIECE_BYTES + READ_PIECE_BYTES;
    expect(hub.calls.map((c) => c.input["offset"])).toEqual([0, FIRST_PIECE_BYTES, third, FIRST_PIECE_BYTES]);
  });
});

/**
 * A link of `bytesPerSec` both ways on a clock of its own: each call's frame takes its bytes' time, and frames queue
 * behind each other as on one socket, and the workspace takes `answerMs` over each. `gaps` hears how long the socket went without a frame arriving.
 */
const slowLink = (hub: ReturnType<typeof fakeHub>, bytesPerSec: number, answerMs = 0) => {
  let clock = 0;
  let free = 0;
  let lastFrame = 0;
  const gaps: number[] = [];
  const now = () => clock;
  const call: TransferCall = async (tool, input, ms) => {
    const out = await hub.call(tool, input, ms);
    const up = typeof input["dataB64"] === "string" ? input["dataB64"].length : 0;
    const down = out.ok ? ((out.output as { dataB64?: string }).dataB64?.length ?? 0) : 0;
    const bytes = up + down;
    free = Math.max(free, clock) + (bytes / bytesPerSec) * 1000;
    // Two in flight: the clock moves to when this one's frame has come, never back.
    clock = Math.max(clock, free) + answerMs;
    gaps.push(clock - lastFrame);
    lastFrame = clock;
    return out;
  };
  return { call, now, gaps };
};

describe("pieces sized to the link", () => {
  const ref = { projectRef: { machineId: "devbox", projectId: "app" }, attachmentId: "F1" };

  it("sends and reads a photo on a 256 kbit/s link in pieces of a few seconds, never a 22 s frame", async () => {
    const hub = fakeHub(true);
    const bytes = fileOf(1_800_000);
    const up = slowLink(hub, 32_000);
    const sent = await sendFile(up.call, bytes.length, (s, e) => b64(bytes.subarray(s, e)), "a.jpg", "image/jpeg", undefined, noWait, up.now);
    expect(sent.ok).toBe(true);
    expect(Buffer.from(hub.files.get("F1") ?? []).equals(Buffer.from(bytes))).toBe(true);
    // base64's third included: a piece up is the link's UP_PIECE_TARGET_MS, give or take its first, which is smaller.
    expect(Math.max(...up.gaps)).toBeLessThan(UP_PIECE_TARGET_MS * 1.5);
    hub.calls.length = 0;
    const down = slowLink(hub, 32_000);
    const got = await readFile(down.call, ref, undefined, noWait, down.now);
    expect(got.ok && Buffer.from(got.file.dataB64, "base64").equals(Buffer.from(bytes))).toBe(true);
    expect(Math.max(...down.gaps)).toBeLessThan(PIECE_TARGET_MS * 1.5);
    // Whole 512 KiB pieces would have been ~22 s each.
    expect((READ_PIECE_BYTES * 4) / 3 / 32_000).toBeGreaterThan(20);
  });
});

describe("the rest of a file in one call", () => {
  const photo = fileOf(3_000_000);
  const sendOn = (link: { call: TransferCall; now: () => number }, bytes = photo) =>
    sendFile(link.call, bytes.length, (s, e) => b64(bytes.subarray(s, e)), "a.jpg", "image/jpeg", undefined, noWait, link.now, UP_LAST_PIECE_BYTES.desktop);
  const same = (hub: ReturnType<typeof fakeHub>, bytes = photo) => Buffer.from(hub.files.get("F1") ?? []).equals(Buffer.from(bytes));
  const tools = (hub: ReturnType<typeof fakeHub>) => hub.calls.map((c) => c.tool);

  it("sends a 3 MB picture in three calls on a good link, though the workspace takes most of a second over each", async () => {
    const hub = fakeHub(true);
    expect(await sendOn(slowLink(hub, 12_000_000, 700))).toMatchObject({ ok: true, bytes: photo.length });
    expect(same(hub)).toBe(true);
    expect(tools(hub)).toEqual(["attachment_part", "attachment_part", "attachment_put"]);
  });

  it("keeps to pieces of a few seconds on a slow link", async () => {
    const hub = fakeHub(true);
    const link = slowLink(hub, 32_000);
    expect((await sendOn(link)).ok).toBe(true);
    expect(same(hub)).toBe(true);
    expect(Math.max(...link.gaps)).toBeLessThan(UP_PIECE_TARGET_MS * 1.5);
  });

  const began = (hub: ReturnType<typeof fakeHub>) => hub.calls.filter((c) => c.tool === "attachment_part" && c.input["uploadId"] === undefined).length;

  it.each(["before", "after"] as const)("sends a put cut off %s it reached the workspace again as it was, never the file from its start", async (when) => {
    const hub = fakeHub(true, (n) => (n === 3 ? when : undefined));
    expect(await sendOn(slowLink(hub, 12_000_000, 700))).toMatchObject({ ok: true, attachmentId: "F1", bytes: photo.length });
    expect(hub.files.size).toBe(1);
    expect(same(hub)).toBe(true);
    // The last piece again, which says whether the put is there, then the same put.
    expect(tools(hub)).toEqual(["attachment_part", "attachment_part", "attachment_put", "attachment_part", "attachment_put"]);
    expect(hub.calls[3]).toEqual(hub.calls[1]);
    expect(hub.calls[4]).toEqual(hub.calls[2]);
  });

  it("goes in pieces, as a new upload, once a second put is cut off", async () => {
    const hub = fakeHub(true, (n) => (n === 3 || n === 5 ? "before" : undefined));
    expect((await sendOn(slowLink(hub, 12_000_000, 700))).ok).toBe(true);
    expect(same(hub)).toBe(true);
    expect(began(hub)).toBe(2);
    for (const c of hub.calls.slice(6)) expect(unb64(String(c.input["dataB64"])).length).toBeLessThanOrEqual(ATTACHMENT_PART_BYTES);
  });

  it("goes in pieces, as a new upload, when the link came back slow after a put was cut off", async () => {
    const hub = fakeHub(true, (n) => (n === 3 ? "before" : undefined));
    const good = slowLink(hub, 12_000_000, 700);
    let late = 0;
    const call: TransferCall = async (tool, input, ms) => {
      const out = await good.call(tool, input, ms);
      if (hub.calls.length > 3) late += String(input["dataB64"]).length / 32;
      return out;
    };
    expect((await sendOn({ call, now: () => good.now() + late })).ok).toBe(true);
    expect(same(hub)).toBe(true);
    expect(tools(hub).slice(0, 5)).toEqual(["attachment_part", "attachment_part", "attachment_put", "attachment_part", "attachment_part"]);
    expect(began(hub)).toBe(2);
  });

  // A socket the app gave up may still deliver what it had queued, after calls made on the new one.
  it.each([
    ["one put", [3]],
    ["two puts", [3, 5]],
  ] as const)("stores the file once and whole however late %s cut off still arrives", async (_, cuts) => {
    for (let after = 0; after < 12; after++) {
      const hub = fakeHub(true);
      const due: { at: number; input: Readonly<Record<string, unknown>> }[] = [];
      let n = 0;
      const call: TransferCall = async (tool, input, ms) => {
        n++;
        if ((cuts as readonly number[]).includes(n)) {
          due.push({ at: n + after, input });
          return refuse("disconnected", "The network changed.");
        }
        const out = await hub.call(tool, input, ms);
        for (const d of due) if (d.at === n) await hub.call("attachment_put", d.input, ms);
        return out;
      };
      const sent = await sendOn(slowLink({ ...hub, call }, 12_000_000, 700));
      expect(sent).toMatchObject({ ok: true, bytes: photo.length });
      const id = sent.ok ? sent.attachmentId : "";
      expect(Buffer.from(hub.files.get(id) ?? []).equals(Buffer.from(photo))).toBe(true);
    }
  });

  it("sends the file again to an older hub that stored it and forgot its upload", async () => {
    const hub = fakeHub(false, (n) => (n === 3 ? "after" : undefined));
    expect((await sendOn(slowLink(hub, 12_000_000, 700))).ok).toBe(true);
    expect(same(hub)).toBe(true);
  });
});
