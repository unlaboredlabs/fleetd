// The Sessions fixture (W46): many-agents' storefront with browser sessions, as a hub serving them sends them
// (contracts browser.rs, app.rs): live ones (one driving, one asking you to take over, both streaming frames), and
// ended ones recorded (with a video, without one), being saved, lost and expired, and an iOS simulator of Ada's, live
// and hers. Taking over and handing back answer
// as the hub does, the row changing hands. New screen (D239) answers too: a browser of your own opens on devbox, in your
// control, and the agents' Mac's screen, its one in use, waits for a slot until you cancel; an Android screen
// offers storefront's open PRs, whose build it would install; an iPhone Duo (D652) opens closed on the Mac, and its
// control strip opens it; Ada's iPhone 17 turns left from its strip. Their frames are the real Mac's (media/duo*.jpg,
// iphone17*.jpg). Ada's own Android on devbox has its strip too. Its pages, frames and video: pages.ts, html.ts, script.ts and media/
// (media.ts).
import fs from "node:fs";
import path from "node:path";
import { Fixture, type CallThen } from "../kit/fixture.ts";
import { defineGroup } from "../kit/group.ts";
import { asText, isObject, type JsonObject, type JsonValue } from "../kit/json.ts";
import { SESSION } from "./ids.ts";
import { screensPage } from "./page.ts";
import { phonePanel } from "./phone.ts";
import { CHECKOUT_FRAMES, PAYOUTS_FRAMES, PRICING, PRICING_MS, SHARE, SHARE_MS, type Step } from "./script.ts";

/** Every lane `laneId` in `v`, changed by `change`. */
const patchLane = (v: JsonValue, laneId: string, change: Record<string, JsonValue>): JsonValue => {
  if (Array.isArray(v)) return v.map((x) => patchLane(x, laneId, change));
  if (!isObject(v)) return v;
  const out = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, patchLane(x, laneId, change)]));
  return out["laneId"] === laneId && "title" in out ? { ...out, ...change } : out;
};

/** The first lane `laneId` in `v`. */
const findLane = (v: JsonValue, laneId: string): JsonObject | undefined => {
  if (Array.isArray(v)) return v.map((x) => findLane(x, laneId)).find((x) => x !== undefined);
  if (!isObject(v)) return undefined;
  if (v["laneId"] === laneId && "threadRef" in v) return v;
  return Object.values(v)
    .map((x) => findLane(x, laneId))
    .find((x) => x !== undefined);
};

const ASKS = "take over its browser; the sign-in sends a code to a phone";
/** An iOS simulator's controls as the Mac reports them (a Duo adds fold). */
const IOS_CONTROLS = ["rotate_left", "rotate_right", "home", "lock", "shake", "appearance", "location", "screenshot"];
/** The simulator models New screen picks from: simctl's device type ids, and the Duo's own runtime. */
const SIM = {
  iphone: "com.apple.CoreSimulator.SimDeviceType.iPhone-17",
  duo: "com.apple.CoreSimulator.SimDeviceType.iPhone-Duo",
  duoRuntime: "com.apple.CoreSimulator.SimRuntime.iOS-27-2-24B91016s",
} as const;
const REASON = "The sign-in sends a code to a phone, and I can’t read it. Enter the code, then hand back.";
const STOREFRONT = { machineId: "devbox", projectId: "dcffccea-c5a7-40a6-940d-7f70239ffa22" };
const MEDIA = path.join(import.meta.dirname, "media");
const b64 = (name: string) => fs.readFileSync(path.join(MEDIA, name)).toString("base64");
/** What browser_recording_get returns at most per call, decoded (contracts RECORDING_PART_BYTES). */
const PART = 512 * 1024;

/** A recording's JSONL files from its steps: one action per step, and the page after each step that changed it. */
const recordingOf = (steps: readonly Step[], startMs: number) => {
  const iso = (ms: number) => new Date(startMs + ms).toISOString();
  const actions = steps.map((step, i) => ({
    seq: i + 1,
    at: iso(step.at),
    offsetMs: step.at,
    tool: step.tool,
    args: step.args,
    ok: true,
    ...(step.result === undefined ? {} : { result: step.result }),
    durationMs: 400,
    ...(step.url === undefined ? {} : { url: step.url }),
    ...(step.target === undefined ? {} : { target: step.target }),
  }));
  let url = "";
  const doms = steps.flatMap((step, i) => {
    url = step.url ?? url;
    if (step.html === undefined) return [];
    const title = /<title>([^<]*)<\/title>/u.exec(step.html)?.[1] ?? "";
    return [{ seq: i + 1, offsetMs: step.at + 400, url, title, html: step.html, ...(step.target === undefined ? {} : { target: step.target }) }];
  });
  const jsonl = (rows: readonly object[]) => Buffer.from(rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return { actions: jsonl(actions), dom: jsonl(doms) };
};

/** browser_recording_get's answers for one file, a piece at a time from each offset. */
const answerFile = (f: Fixture, sessionId: string, file: string, bytes: Buffer) => {
  for (let offset = 0; offset === 0 || offset < bytes.length; offset += PART) {
    const piece = bytes.subarray(offset, offset + PART);
    f.answer("browser_recording_get", { sessionId, file, offset }, {
      sessionId,
      file,
      mime: file === "video" ? "video/webm" : file === "video_mp4" ? "video/mp4" : "application/x-ndjson",
      offset,
      dataB64: piece.toString("base64"),
      bytes: bytes.length,
      done: offset + piece.length >= bytes.length,
    });
  }
};

const preview = (base: Fixture): Fixture => {
  const f = Fixture.from(base, "sessions-preview", "Screens: storefront's agents, one in a browser, one asking you to take over its browser.");
  const iso = (agoMs: number) => new Date(Date.parse(f.now) - agoMs).toISOString();
  // The hub says it serves browser sessions: the Agents section shows them (no other fixture's hub says so).
  if (f.state.phase !== "live") throw new Error("many-agents' workspace isn't live");
  f.state = { ...f.state, features: ["presence", "browser_sessions", "screen_open", "screen_thumbs"] };
  for (const tool of ["orders_board", "order_get"]) f.update(tool, (out) => patchLane(out, "T4", { status: "waiting", statusReason: ASKS }));
  // Its own work: the browser tools it called, the login filled from 1Password by reference, and why it asked.
  const thread = findLane(f.output("orders_board", {}) ?? f.answers("orders_board")[0]?.output ?? null, "T4")?.["threadRef"];
  if (!isObject(thread)) throw new Error("many-agents has no T4 with a thread");
  const action = (id: string, summary: string, ago: number): JsonObject => ({
    kind: "action",
    id,
    at: iso(ago),
    action: { at: iso(ago), kind: "tool_call", summary, status: "completed", failed: false },
  });
  const message = (id: string, role: string, text: string, ago: number): JsonObject => ({ kind: "message", id, at: iso(ago), role, text });
  f.answer(
    "agent_work",
    { machineId: asText(thread["machineId"]), threadId: asText(thread["threadId"]), limit: 40 },
    {
      steps: [
        message("b1", "user", "Download September's payouts report from the payments dashboard and check the export reads it.", 130_000),
        action("b2", "browser_start dashboard.pay.example.com/login", 100_000),
        action("b3", "browser_fill_login dashboard.pay.example.com from 1Password", 96_000),
        action("b4", "browser_click Continue", 93_000),
        message("b5", "assistant", "The sign-in sends a code to a phone, which I can't read. I've asked you to take over; I'll download the report once you hand back.", 90_000),
        action("b6", "browser_handoff the sign-in sends a code to a phone", 89_000),
      ],
      running: true,
    },
  );
  f.live.push({
    at: iso(0),
    full: false,
    lanes: [
      { laneId: "T3", status: "working", activity: { activity: { kind: "tool", name: "in a browser", detail: "staging.shop.example.com/checkout" }, since: iso(2_000) } },
      { laneId: "T4", status: "waiting" },
    ],
  });

  // The sessions, as browser_sessions lists them: newest first.
  const board = f.output("orders_board", {}) ?? f.answers("orders_board")[0]?.output ?? null;
  const threadOf = (task: string) => {
    const ref = findLane(board, task)?.["threadRef"];
    if (!isObject(ref)) throw new Error(`many-agents has no ${task} with a thread`);
    return asText(ref["threadId"]);
  };
  const now = Date.parse(f.now);
  const shareStart = now - 48 * 60_000;
  const pricingStart = now - 70 * 60_000;
  const share = recordingOf(SHARE, shareStart);
  const pricing = recordingOf(PRICING, pricingStart);
  const video = fs.readFileSync(path.join(MEDIA, "share.webm"));
  // An iPhone Duo's recording as the node makes it: the live stream itself, upright, the open inner panel; its log says
  // each display the stream showed (a `device` step).
  const duoStart = now - 20 * 60_000;
  const duoVideo = fs.readFileSync(path.join(MEDIA, "duoReplay.mp4"));
  const duoActions = Buffer.from(
    [
      { tool: "sim_start", at: 0, args: { device: "iPhone Duo on iOS 27.2", udid: "AD0B7ED0-0000-0000-0000-000000000000" } },
      { tool: "device", at: 380, args: { model: "iPhone Duo", panel: "primary-1", orientation: "landscape_left", width: 2853, height: 2007, fold: "open" } },
      { tool: "agent-device", at: 1_900, args: { command: "agent-device open com.apple.mobilesafari" } },
      { tool: "agent-device", at: 7_200, args: { command: "agent-device open com.apple.Maps" } },
      { tool: "sim_end", at: 12_600, args: {} },
    ]
      .map((a, i) => JSON.stringify({ seq: i + 1, at: new Date(duoStart + a.at).toISOString(), offsetMs: a.at, tool: a.tool, args: a.args, ok: true, durationMs: 0 }))
      .join("\n") + "\n",
  );
  const row = (id: string, task: string, purpose: string, startedAgoMs: number, more: JsonObject): JsonObject => ({
    sessionId: id,
    projectRef: STOREFRONT,
    threadId: threadOf(task),
    taskId: task,
    purpose,
    state: "live",
    control: "agent",
    startedAt: iso(startedAgoMs),
    ...more,
  });
  const checkout = row(SESSION.checkout, "T3", "Check the order summary takes the SAVE10 code on staging", 52_000, {});
  const payouts = row(SESSION.payouts, "T4", "Download September’s payouts report for the export", 100_000, {
    takeoverReason: REASON,
    // What the hub keeps of its asking (contracts BrowserAsk): the chat shows it as a card from then on.
    asked: { at: iso(89_000), reason: REASON },
    credentialsFilled: 1,
  });
  // How the live ones look once a person has them, and as they hand back: hidden until a takeover shows them.
  const yours = (r: JsonObject): JsonObject => {
    const { takeoverReason: _reason, ...rest } = r;
    return { ...rest, control: "human" };
  };
  const handing = (r: JsonObject): JsonObject => ({ ...yours(r), control: "handing_back" });
  const rows: JsonObject[] = [
    checkout,
    yours(checkout),
    payouts,
    yours(payouts),
    handing(payouts),
    row(SESSION.saving, "T7", "Check the receipt date reads in the shopper’s locale", 3 * 60_000, {
      state: "uploading",
      endedAt: iso(20_000),
      // It asked for you once, at staging's captcha, and ended: it needs no one now, so the chat shows no card for it.
      asked: { at: iso(150_000), reason: "Staging’s sign-in shows a captcha. Solve it, then hand back." },
    }),
    row(SESSION.share, "T5", "Reproduce the share link 404 on the live shop", now - shareStart, {
      state: "recorded",
      endedAt: new Date(shareStart + SHARE_MS).toISOString(),
      files: [
        { file: "actions", bytes: share.actions.length },
        { file: "dom", bytes: share.dom.length },
        { file: "video", bytes: video.length },
      ],
    }),
    row(SESSION.duoReplay, "T5", "Check the share sheet on the open iPhone Duo", now - duoStart, {
      kind: "ios",
      state: "recorded",
      endedAt: new Date(duoStart + 12_600).toISOString(),
      files: [
        { file: "actions", bytes: duoActions.length },
        { file: "video_mp4", bytes: duoVideo.length },
      ],
    }),
    row(SESSION.pricing, "T2", "Compare the home page copy with the PR’s wording", now - pricingStart, {
      state: "recorded",
      endedAt: new Date(pricingStart + PRICING_MS).toISOString(),
      files: [
        { file: "actions", bytes: pricing.actions.length },
        { file: "dom", bytes: pricing.dom.length },
      ],
      credentialsFilled: 1,
      note: "no video: this machine has no ffmpeg",
    }),
    row(SESSION.receipt, "T1", "Check the receipt email shows dates in the shopper’s locale", 2 * 3_600_000, {
      state: "lost",
      endedAt: iso(2 * 3_600_000 - 41_000),
      note: "the upload failed three times while the workspace was unreachable",
    }),
    row(SESSION.expired, "T8", "Check the pricing page on staging after the copy change", 33 * 86_400_000, { state: "expired", endedAt: iso(33 * 86_400_000 - 95_000) }),
  ];
  // A live page's frame, as the node streams it.
  const frame = (sessionId: string, seq: number, image: string, url: string, control: string): JsonObject => ({
    sessionId,
    seq,
    jpegB64: b64(`${image}.jpg`),
    width: 960,
    height: 600,
    url,
    control,
  });
  // New screen: your own browser, once you open it; and your wait for the Mac.
  const mine: JsonObject = {
    sessionId: SESSION.mine,
    projectRef: STOREFRONT,
    threadId: "screen-5e2c4a6f8d0b1a3c5e7f9d1b3a5c7e9f",
    purpose: "Browser opened by Ada",
    state: "live",
    control: "human",
    startedAt: iso(0),
    openedBy: { personId: "p_adaadaad", name: "Ada" },
  };
  const ended: JsonObject = { ...mine, state: "uploading", endedAt: iso(0) };
  const wait: JsonObject = { waitId: "W5e2c4a6f8d0b1a3c5e7f9d1b3a5c7e9f", projectRef: STOREFRONT, kind: "mac", machineId: "mac", since: iso(0), ahead: 0 };
  // An iOS simulator of Ada's on the Mac from before iOS screens were gone (D298), hers from the start, the shop's app
  // on it: past ones still show.
  const phone: JsonObject = {
    sessionId: SESSION.phone,
    projectRef: STOREFRONT,
    threadId: "screen-3c5e7a9b1d3f5a7c9e1b3d5f7a9c1e3d",
    purpose: "iPhone 17 · Ada",
    kind: "ios",
    // As a node reports a live screen: which device it is.
    model: "iPhone 17",
    state: "live",
    control: "human",
    startedAt: iso(34_000),
    openedBy: { personId: "p_adaadaad", name: "Ada" },
    controls: IOS_CONTROLS,
    orientation: "portrait",
    appearance: "light",
  };
  // Ada's iPhone 17 turned left: its frame comes on its side.
  const phoneLeft: JsonObject = { ...phone, orientation: "landscape_left" };
  // The iPhone Duo New screen opens, closed, and open.
  const duo: JsonObject = {
    ...phone,
    sessionId: SESSION.duo,
    threadId: "screen-8d0f2a4c6e8b0d2f4a6c8e0b2d4f6a8c",
    purpose: "iPhone Duo · Ada",
    model: "iPhone Duo",
    startedAt: iso(0),
    controls: [...IOS_CONTROLS, "fold"],
    fold: "closed",
    folds: ["closed", "half-open", "open"],
  };
  const duoOpen: JsonObject = { ...duo, fold: "open" };
  // Ada's own Android on devbox: its strip has an Android's controls.
  const android: JsonObject = {
    sessionId: SESSION.android,
    projectRef: STOREFRONT,
    threadId: "screen-2a4c6e8f0b2d4a6c8e0f2b4d6a8c0e2f",
    purpose: "Android · Ada",
    kind: "android",
    machineId: "devbox",
    state: "live",
    control: "human",
    startedAt: iso(12_000),
    openedBy: { personId: "p_adaadaad", name: "Ada" },
    controls: ["rotate_left", "rotate_right", "home", "back", "screenshot"],
    orientation: "portrait",
  };
  rows.unshift(mine, ended, duo, duoOpen, android, phone, phoneLeft);
  // An Android emulator on devbox with #14's build, past its wait: its build going in.
  const installing: JsonObject = {
    waitId: "W7a9c1e3f5b7d9f1a3c5e7b9d1f3a5c7e",
    projectRef: STOREFRONT,
    kind: "android",
    machineId: "devbox",
    since: iso(0),
    ahead: 0,
    stage: "installing",
    threadId: "screen-7a9c1e3f5b7d9f1a3c5e7b9d1f3a5c7e",
    pr: { repo: "acme/storefront", number: 14 },
  };
  f.answer("browser_sessions", { projectRef: STOREFRONT }, { sessions: rows, waits: [wait, installing], retention: { retentionDays: 30, maxGbPerProject: 20 } });
  const where = (r: JsonObject) => ({ tool: "browser_sessions", field: "sessions", where: { sessionId: asText(r["sessionId"]), control: asText(r["control"]) } });
  const mineAs = (state: string) => ({ tool: "browser_sessions", field: "sessions", where: { sessionId: SESSION.mine, state } });
  const waiting = { tool: "browser_sessions", field: "waits", where: { waitId: asText(wait["waitId"]) } };
  const building = { tool: "browser_sessions", field: "waits", where: { waitId: asText(installing["waitId"]) } };
  const phoneAs = (r: JsonObject) => ({ tool: "browser_sessions", field: "sessions", where: { sessionId: SESSION.phone, orientation: asText(r["orientation"]) } });
  const duoAs = (r: JsonObject) => ({ tool: "browser_sessions", field: "sessions", where: { sessionId: SESSION.duo, orientation: asText(r["orientation"]), fold: asText(r["fold"]) } });
  f.hidden.push(building, where(yours(checkout)), where(yours(payouts)), where(handing(payouts)), mineAs("live"), mineAs("uploading"), waiting, duoAs(duo), duoAs(duoOpen), phoneAs(phoneLeft));
  const check = (host: string, ready: boolean) => ({ host, ready, detail: ready ? "ready" : "not set up here" });
  const machine = (machineId: string, ready: readonly string[], live: number, max: number): JsonObject => ({
    machineId,
    name: machineId,
    online: true,
    roles: ["agents", "sessions"],
    maxSessions: max,
    maxSessionsWhy: "set",
    sessionsLive: live,
    hostsOthers: true,
    hosts: ["browser", "android", "desktop", "mac"].map((h) => check(h, ready.includes(h))),
  });
  // The agents' Mac: its own screen, one at a time and in use, and iPhones from its simulators, one of its two booted.
  const runtime = (v: string) => ({ id: `com.apple.CoreSimulator.SimRuntime.iOS-${v.replace(".", "-")}`, name: `iOS ${v}` });
  const mac: JsonObject = {
    ...machine("mac", ["mac"], 1, 1),
    mac: { on: true, ready: true },
    hosts: [
      check("mac", true),
      {
        ...check("ios", true),
        sims: {
          live: 1,
          max: 2,
          models: [
            { id: SIM.iphone, name: "iPhone 17", family: "iphone", runtimes: [runtime("27.2"), runtime("26.4")] },
            { id: SIM.duo, name: "iPhone Duo", family: "foldable", runtimes: [{ id: SIM.duoRuntime, name: "iOS 27.2" }] },
            { id: "com.apple.CoreSimulator.SimDeviceType.iPad-Pro-13-inch-M5", name: "iPad Pro 13-inch (M5)", family: "ipad", runtimes: [runtime("27.2")] },
          ],
        },
      },
    ],
  };
  f.drop("machine_roles");
  f.answer("machine_roles", undefined, { machines: [machine("devbox", ["browser", "android", "desktop"], 2, 8), mac] });
  // The open PRs an Android screen can take the build of.
  const pr = (number: number, title: string, state: string): JsonObject => ({
    repo: "acme/storefront",
    number,
    url: `https://github.com/acme/storefront/pull/${String(number)}`,
    title,
    state,
    review: { state: "pending", done: 0, needed: 1 },
    author: { login: "ada" },
    createdAt: iso(3_600_000),
    updatedAt: iso(600_000),
  });
  f.answer("pr_list", { projectRef: STOREFRONT }, { at: f.now, prs: [pr(14, "Checkout keeps the cart after sign-in", "open"), pr(11, "Receipts show the shop's local time", "draft")] });
  const opened = (kind: string, machineId: string, waits: boolean) => ({ projectRef: STOREFRONT, kind, machineId, wait: waits });
  const sessionEvent = (state: string) => ({
    ms: 50,
    kind: "event" as const,
    payload: { seq: 0, at: iso(0), type: "browser.session", summary: `screen ${state}`, ...STOREFRONT, data: { projectRef: STOREFRONT, sessionId: SESSION.mine, state, control: "human" } },
  });
  f.answer("screen_open", opened("browser", "devbox", false), { session: mine });
  f.then("screen_open", opened("browser", "devbox", false), {
    show: [mineAs("live")],
    frames: [sessionEvent("live"), { ms: 400, kind: "browser_frame", payload: frame(SESSION.mine, 1, "home", "https://staging.shop.example.com/", "human") }],
  });
  f.answer("screen_open", opened("mac", "mac", true), { waiting: wait });
  const withPr = { ...opened("android", "devbox", false), pr: { repo: "acme/storefront", number: 14 } };
  f.answer("screen_open", withPr, { waiting: installing });
  f.then("screen_open", withPr, { show: [building], frames: [] });
  f.then("screen_open", opened("mac", "mac", true), { show: [waiting], frames: [sessionEvent("live")] });
  // An iPhone Duo, opened from New screen: closed, on the Mac.
  const iphone = { ...opened("ios", "mac", false), sim: { model: SIM.duo, runtime: SIM.duoRuntime } };
  const duoEvent = (r: JsonObject, ms: number) => ({
    ms,
    kind: "event" as const,
    payload: { seq: 0, at: iso(0), type: "browser.session", summary: "screen live", ...STOREFRONT, data: { projectRef: STOREFRONT, sessionId: SESSION.duo, state: "live", control: asText(r["control"]) } },
  });
  const duoFrame = (seq: number, image: string, width: number, height: number) => ({ sessionId: SESSION.duo, seq, jpegB64: b64(image), width, height, control: "human" });
  f.answer("screen_open", iphone, { session: duo });
  f.then("screen_open", iphone, { show: [duoAs(duo)], frames: [duoEvent(duo, 50), { ms: 300, kind: "browser_frame", payload: duoFrame(1, "duoFolded.jpg", 600, 873) }] });
  // Its strip opens it: the inner panel, wide.
  const fold = { sessionId: SESSION.duo, control: "fold", value: "open" };
  f.answer("screen_control", fold, { session: duoOpen });
  f.then("screen_control", fold, { hide: [duoAs(duo)], show: [duoAs(duoOpen)], frames: [duoEvent(duoOpen, 50), { ms: 250, kind: "browser_frame", payload: duoFrame(2, "duoOpen.jpg", 1000, 703) }] });
  // Ada's iPhone 17 turned left from its strip: the orientation first, then its frame on its side.
  const left = { sessionId: SESSION.phone, control: "rotate_left" };
  f.answer("screen_control", left, { session: phoneLeft });
  f.then("screen_control", left, {
    hide: [phoneAs(phone)],
    show: [phoneAs(phoneLeft)],
    frames: [
      { ms: 50, kind: "event", payload: { seq: 0, at: iso(0), type: "browser.session", summary: "screen live", ...STOREFRONT, data: { projectRef: STOREFRONT, sessionId: SESSION.phone, state: "live", control: "human" } } },
      { ms: 300, kind: "browser_frame", payload: { sessionId: SESSION.phone, seq: 2, jpegB64: b64("iphone17Left.jpg"), width: 1200, height: 552, control: "human" } },
    ],
  });
  f.answer("screen_end", { waitId: asText(wait["waitId"]) }, {});
  f.then("screen_end", { waitId: asText(wait["waitId"]) }, { hide: [waiting], frames: [sessionEvent("live")] });
  f.answer("screen_end", { sessionId: SESSION.mine }, { session: ended });
  f.then("screen_end", { sessionId: SESSION.mine }, { hide: [mineAs("live")], show: [mineAs("uploading")], frames: [sessionEvent("uploading")] });

  // Their recordings.
  answerFile(f, SESSION.share, "actions", share.actions);
  answerFile(f, SESSION.share, "dom", share.dom);
  answerFile(f, SESSION.share, "video", video);
  answerFile(f, SESSION.duoReplay, "actions", duoActions);
  answerFile(f, SESSION.duoReplay, "video_mp4", duoVideo);
  answerFile(f, SESSION.pricing, "actions", pricing.actions);
  answerFile(f, SESSION.pricing, "dom", pricing.dom);

  // The live ones' pages: checkout's agent goes on, a page every 2.2 s; payouts waits on its code.
  const SHOP = "https://staging.shop.example.com";
  const urls: Readonly<Record<string, string>> = { home: `${SHOP}/`, signIn: `${SHOP}/account/sign-in`, signInFilled: `${SHOP}/account/sign-in`, product: `${SHOP}/products/linen-shirt`, productAdded: `${SHOP}/products/linen-shirt` };
  CHECKOUT_FRAMES.forEach((image, i) => f.later(i * 2_200, "browser_frame", frame(SESSION.checkout, i + 1, image, urls[image] ?? `${SHOP}/checkout`, "agent")));
  const PAY = "https://dashboard.pay.example.com";
  const [code, dashboard, downloaded] = PAYOUTS_FRAMES;
  f.later(0, "browser_frame", frame(SESSION.payouts, 1, code, `${PAY}/login/verify`, "agent"));
  f.later(0, "browser_frame", { sessionId: SESSION.phone, seq: 1, jpegB64: b64("iphone17.jpg"), width: 552, height: 1200, control: "human" });
  f.later(0, "browser_frame", { sessionId: SESSION.android, seq: 1, jpegB64: b64("androidInvoices.jpg"), width: 412, height: 915, control: "human" });
  // Each live one's small picture, as the hub sends it while the pill's strip shows them.
  const thumb = (sessionId: string, image: string, width: number, height: number): JsonObject => ({ sessionId, jpegB64: b64(image), width, height, at: iso(3_000) });
  f.later(0, "screen_thumb", thumb(SESSION.checkout, "checkoutApplied.jpg", 960, 600));
  f.later(0, "screen_thumb", thumb(SESSION.payouts, `${code}.jpg`, 960, 600));
  f.later(0, "screen_thumb", thumb(SESSION.phone, "iphone17.jpg", 552, 1200));
  f.later(0, "screen_thumb", thumb(SESSION.android, "androidInvoices.jpg", 412, 915));
  // Shot once its first pages are in, not after the whole run.
  f.settleAt(2_500);

  // Taking over and handing back answer as the hub does: the row changes hands, its event says so, frames go on.
  const control = (sessionId: string, to: "human" | "agent", session: JsonObject, then: CallThen) => {
    const input = { sessionId, control: to };
    f.answer("browser_control", input, { session });
    f.then("browser_control", input, then);
  };
  const changed = (r: JsonObject, ms: number) => ({
    ms,
    kind: "event" as const,
    // Main numbers a call's events as it sends them.
    payload: { seq: 0, at: iso(0), type: "browser.session", summary: `browser session ${asText(r["control"])}`, ...STOREFRONT, data: { projectRef: STOREFRONT, sessionId: asText(r["sessionId"]), state: "live", control: asText(r["control"]), taskId: asText(r["taskId"]) } },
  });
  for (const r of [checkout, payouts]) {
    control(asText(r["sessionId"]), "human", yours(r), {
      hide: [where(r)],
      show: [where(yours(r))],
      frames: [changed(yours(r), 50)],
    });
  }
  control(SESSION.payouts, "agent", handing(payouts), {
    hide: [where(yours(payouts))],
    show: [where(handing(payouts))],
    frames: [
      changed(handing(payouts), 50),
      { ms: 900, kind: "browser_frame", payload: frame(SESSION.payouts, 2, dashboard, `${PAY}/payouts`, "handing_back") },
      { ms: 3_000, kind: "browser_frame", payload: frame(SESSION.payouts, 3, downloaded, `${PAY}/payouts`, "agent") },
    ],
  });
  control(SESSION.checkout, "agent", handing(checkout), {
    hide: [where(yours(checkout))],
    show: [where(checkout)],
    frames: [changed(checkout, 50)],
  });
  return f;
};

export default defineGroup({
  fixtures: (base) => {
    const p = preview(base("many-agents"));
    const page = screensPage(p);
    return [p, page, phonePanel(p)];
  },
});
