import { describe, expect, it } from "vitest";
import type { BrowserSession as HubSession } from "../../../shared/contracts";
import type { LiveAgent } from "../../src/data/selectors";
import { actionLine, type SessionAction } from "./model";
import { agentOf, browserWords, fromHub, jsonLines, modelIn, pageFor, shellWords, stepOf, stepsOf, stepWords, viewState, type HubAction, type HubDom } from "./hub";

const ref = { machineId: "devbox", projectId: "storefront" };
const row = (more: Partial<HubSession> = {}): HubSession => ({
  sessionId: "B68722f97b065412024c7cda6c636fd9a",
  projectRef: ref,
  threadId: "6aacd21e-ee9a-45f1-b2d1-55ced592d265",
  taskId: "T3",
  purpose: "Check the order summary",
  state: "live",
  control: "agent",
  startedAt: "2026-10-19T10:00:00.000Z",
  ...more,
});
const act = (seq: number, tool: string, args: unknown, more: Partial<HubAction> = {}): HubAction => ({ seq, offsetMs: seq * 1000, tool, args, ok: true, ...more });

describe("a hub session's state", () => {
  it("says who drives a live one, and whether it asks for you", () => {
    expect(viewState(row())).toBe("running");
    expect(viewState(row({ takeoverReason: "a code" }))).toBe("asking");
    expect(viewState(row({ control: "human", takeoverReason: "a code" }))).toBe("yours");
    expect(viewState(row({ control: "handing_back" }))).toBe("handingBack");
  });

  it("says how an ended one stands, and reads a newer hub's state as ended", () => {
    expect(viewState(row({ state: "uploading" }))).toBe("saving");
    expect(viewState(row({ state: "recorded" }))).toBe("ended");
    expect(viewState(row({ state: "lost" }))).toBe("lost");
    expect(viewState(row({ state: "expired" }))).toBe("expired");
    expect(viewState(row({ state: "archived" }))).toBe("ended");
  });
});

describe("a hub session as the views show it", () => {
  const agent = (taskId: string, title: string): LiveAgent => ({
    id: `devbox/storefront/${taskId}`,
    project: "devbox/storefront",
    row: { laneId: taskId, taskId, role: "qa", status: "working", title, projectRef: ref, projectTitle: "storefront" },
  });

  it("names its agent by task, the lead when it has none, and no id for one that finished", () => {
    expect(agentOf([agent("T3", "Test checkout summary")], row())).toEqual({ laneId: "T3", title: "Test checkout summary", role: "qa" });
    const { taskId: _task, ...lead } = row();
    expect(agentOf([], lead)).toEqual({ laneId: "lead:devbox/storefront", title: "Lead", role: "lead" });
    expect(agentOf([], row({ taskId: "T99" }))).toEqual({ laneId: "T99", title: "Its agent" });
  });

  it("has its recording's length and files once recorded, its logins filled and its note", () => {
    const view = fromHub(
      row({
        state: "recorded",
        endedAt: "2026-10-19T10:02:41.000Z",
        files: [
          { file: "actions", bytes: 10 },
          { file: "video", bytes: 2000 },
        ],
        credentialsFilled: 1,
        note: "no video",
      }),
      { laneId: "T3", title: "x" },
    );
    expect(view).toMatchObject({ state: "ended", recording: { durationMs: 161_000, files: ["actions", "video"] }, credentialsFilled: 1, note: "no video" });
    expect(fromHub(row(), { laneId: "T3", title: "x" }).recording).toBeUndefined();
    const ios = fromHub(row({ state: "recorded", endedAt: "2026-10-19T10:02:41.000Z", files: [{ file: "video_mp4", bytes: 2000 }] }), { laneId: "T3", title: "x" });
    expect(ios.recording?.files).toEqual(["video_mp4"]);
    expect(fromHub(row({ takeoverReason: "a code" }), { laneId: "T3", title: "x" }).handoff?.reason).toBe("a code");
  });
});

describe("a live screen's latest step", () => {
  const step = (tool: string, args: Record<string, unknown>, ok = true) => ({ seq: 4, at: "2026-10-19T10:01:00.000Z", offsetMs: 60_000, tool, args, ok, durationMs: 40 });

  it("is what its agent does now while it is live, and nothing once it ended", () => {
    const live = fromHub(row({ step: step("agent-browser", { command: "agent-browser fill @e12 SAVE10" }) }), { laneId: "T3", title: "x" });
    expect(live.now).toBe("Typed “SAVE10”");
    const ended = fromHub(row({ state: "recorded", endedAt: "2026-10-19T10:02:41.000Z", step: step("agent-browser", { command: "click @e3" }) }), { laneId: "T3", title: "x" });
    expect(ended.now).toBeUndefined();
  });

  it("says a browser's, a device's and a desktop's step in words", () => {
    expect(stepWords(step("agent-browser", { command: "agent-browser open https://shop.example.com/cart" }))).toBe("Opened shop.example.com");
    expect(stepWords({ ...step("agent-browser", { command: "agent-browser open https://en.wikipedia.org/wiki/Web_browser" }), result: "✓ Web browser - Wikipedia" })).toBe("Opened Wikipedia");
    expect(stepWords(step("agent-browser", { command: "agent-browser click @e3" }, false))).toBe("Clicked on the page · failed");
    expect(stepWords(step("agent-device", { command: 'agent-device tap "Add to cart"' }))).toBe("Tapped “Add to cart”");
    expect(stepWords(step("agent-device", { command: "agent-device open sh.acme.storefront" }))).toBe("Opened sh.acme.storefront");
    expect(stepWords(step("agent-device", { command: "agent-device rotate landscape" }))).toBe("Ran rotate landscape");
    expect(stepWords(step("desktop", { action: "type", text: "cargo run --bin invoice-preview" }))).toBe("Typed “cargo run --bin invoice-preview”");
    expect(stepWords(step("desktop", { action: "key", text: "ctrl+s" }))).toBe("Pressed ctrl+s");
    expect(stepWords(step("desktop", { action: "left_click", coordinate: [10, 20] }))).toBe("Clicked");
    // Args a heartbeat cut short: the tool's own words.
    expect(stepWords(step("desktop", {}))).toBe("Used the desktop");
    expect(stepWords(step("agent-device", {}))).toBe("Drove the device");
  });
});

describe("an agent-browser command", () => {
  it("splits as a shell would", () => {
    expect(shellWords(`agent-browser fill "#q" 'linen shirt' && echo "a \\"b\\""`)).toEqual(["agent-browser", "fill", "#q", "linen shirt", "&", "&", "echo", 'a "b"']);
  });

  it("is what follows agent-browser and its flags, up to a pipe", () => {
    expect(browserWords("/home/a/.fleetd/browser/agent-browser --session s1 --json click @e3 | head")).toEqual(["click", "@e3"]);
    expect(browserWords("ls -la")).toEqual([]);
  });

  it("words each step, a selector or ref in mono and a failure in red", () => {
    const line = (command: string, more: Partial<HubAction> = {}) => actionLine(stepOf(act(2, "agent-browser", { command }, more)) as SessionAction);
    expect(line("agent-browser open https://shop.example.com/products/linen-shirt")).toMatchObject({ words: "Opened shop.example.com", raw: "https://shop.example.com/products/linen-shirt" });
    expect(line("agent-browser click @e14")).toMatchObject({ words: "Clicked on the page", raw: "@e14" });
    expect(line("agent-browser click text=Search")).toMatchObject({ words: "Clicked “Search”" });
    expect(line("agent-browser fill '#q' 'linen'")).toMatchObject({ words: "Typed “linen”", raw: "#q" });
    expect(line("agent-browser press Enter")).toMatchObject({ words: "Pressed Enter" });
    expect(line("agent-browser get text h1", { result: "This page isn’t here\n" })).toMatchObject({ words: "Read the page" });
    expect(line("agent-browser snapshot -i")).toMatchObject({ words: "Read the page" });
    expect(line("agent-browser eval '[...document.querySelectorAll(\"a\")].map(a => a.href)[0]'")).toMatchObject({ words: "Ran a script on the page" });
    expect(line("agent-browser click @e2", { ok: false })).toMatchObject({ words: "Clicked on the page · failed", tone: "danger" });
    expect(line("agent-browser click @e2 >/dev/null", { ok: false, result: "✗ Element not found: @e2. Verify the selector" })).toMatchObject({ words: "Clicked on the page · failed: Element not found: @e2" });
  });

  it("names the page an open landed on by its title, and never calls it failed for a command after it", () => {
    const opened = stepOf(act(2, "agent-browser", { command: "agent-browser open https://en.wikipedia.org/wiki/Web_browser && agent-browser get title | grep -q Nope" }, { ok: false, result: "✓ Web browser - Wikipedia\n  https://en.wikipedia.org/wiki/Web_browser" }));
    expect(opened).not.toHaveProperty("ok");
    expect(actionLine(opened as SessionAction)).toMatchObject({ words: "Opened Wikipedia", tone: "default" });
  });

  it("leaves out what touched no page: the browser's own help, a shell fragment", () => {
    expect(stepOf(act(2, "agent-browser", { command: "agent-browser skills get core 2>&1 | head -80" }))).toBeUndefined();
    expect(stepOf(act(3, "agent-browser", { command: "agent-browser --help | grep cdp" }))).toBeUndefined();
    expect(stepOf(act(4, "agent-browser", { command: "agent-browser 2>&1 | tail -1" }))).toBeUndefined();
    const lines = [act(1, "session_start", {}), act(2, "agent-browser", { command: "agent-browser skills get core" }), act(3, "agent-browser", { command: "agent-browser click @e1" })].map((a) => JSON.stringify(a)).join("\n");
    expect(stepsOf(jsonLines<HubAction>(lines), []).map((x) => x.kind)).toEqual(["start", "click"]);
  });
});

describe("what a step acted on", () => {
  it("is the element the node saw, its selector and box outranking what the command named", () => {
    const step = stepOf(
      act(4, "agent-browser", { command: "agent-browser click @e14" }, { target: { ref: "@e14", selector: "#share", backendNodeId: 141, frameBox: { x: 672, y: 482, width: 96, height: 36 } } }),
    );
    expect(step).toMatchObject({ kind: "click", target: "@e14", selector: "#share", box: { x: 672, y: 482, width: 96, height: 36 } });
    // The words still name what the agent said.
    expect(actionLine(step as SessionAction)).toMatchObject({ words: "Clicked on the page", raw: "@e14" });
    // Named by the page it found, the replay's words say what it was.
    expect(actionLine(step as SessionAction, "Share").words).toBe("Clicked “Share”");
    expect(stepOf(act(5, "agent-browser", { command: "agent-browser click @e2" }))).not.toHaveProperty("selector");
  });
});

describe("fleetd's own steps", () => {
  it("says a login was filled from 1Password for the page's site, and never names the reference", () => {
    const step = stepOf(act(3, "fill_credential", { ref: "op://Team/Staging shop/password", target: "#password" }, { url: "https://staging.shop.example.com/account/sign-in" }));
    const line = actionLine(step as SessionAction);
    expect(line).toMatchObject({ words: "Signed in to staging.shop.example.com from the vault", login: true });
    expect(JSON.stringify(line)).not.toContain("op://");
    expect(JSON.stringify(step)).not.toContain("op://");
  });

  it("words the start, an ask, a takeover and the end", () => {
    expect(actionLine(stepOf(act(1, "session_start", { purpose: "x" })) as SessionAction).words).toBe("Started a fresh browser");
    expect(actionLine(stepOf(act(4, "request_takeover", { reason: "a code" })) as SessionAction).words).toBe("Asked you to take over: a code");
    expect(actionLine(stepOf(act(5, "takeover", {})) as SessionAction).words).toBe("You took over");
    expect(actionLine(stepOf(act(6, "hand_back", {})) as SessionAction).words).toBe("You handed back");
    expect(actionLine(stepOf(act(7, "session_end", {})) as SessionAction).words).toBe("Ended the screen");
  });
});

describe("a recording's steps and pages", () => {
  const dom = (seq: number): HubDom => ({ seq, offsetMs: seq * 1000, url: `https://x.example.com/${String(seq)}`, title: "", html: `<p>${String(seq)}</p>` });

  it("gives each step the page it found: after the step before it, or after itself when it opened one", () => {
    const doms = [dom(2), dom(4)];
    expect(pageFor(doms, 3, false)?.seq).toBe(2);
    expect(pageFor(doms, 4, true)?.seq).toBe(4);
    expect(pageFor(doms, 4, false)?.seq).toBe(2);
    expect(pageFor(doms, 1, true)).toBeUndefined();
  });

  it("reads JSONL, a broken line left out, the steps in order", () => {
    const lines = `${JSON.stringify(act(2, "agent-browser", { command: "agent-browser click @e1" }))}\nnot json\n${JSON.stringify(act(1, "session_start", {}))}\n`;
    const steps = stepsOf(jsonLines<HubAction>(lines), [dom(1)]);
    expect(steps.map((x) => x.kind)).toEqual(["start", "click"]);
    expect(steps[1]?.page?.url).toBe("https://x.example.com/1");
  });
});

describe("a phone recording's device", () => {
  const step = (seq: number, tool: string, args: unknown): HubAction => ({ seq, offsetMs: seq, tool, args, ok: true });
  it("is its first device step's model, else what its simulator started as, else none", () => {
    expect(modelIn([step(1, "sim_start", { device: "iPad Pro 11-inch (M5) (16GB) on iOS 27.2" }), step(2, "device", { model: "iPad Pro 11-inch (M5) (16GB)" })])).toBe("iPad Pro 11-inch (M5) (16GB)");
    expect(modelIn([step(1, "sim_start", { device: "iPhone Duo on iOS 27.2" })])).toBe("iPhone Duo");
    expect(modelIn([step(1, "session_start", { purpose: "x" })])).toBeUndefined();
  });
});
