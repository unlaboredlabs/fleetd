import { describe, expect, it } from "vitest";
import { actionLine, type SessionAction } from "./model";
import { browserWords, jsonLines, shellWords, stepOf, stepsOf, type HubAction, type HubDom } from "./hub";
const act = (seq: number, tool: string, args: unknown, more: Partial<HubAction> = {}): HubAction => ({ seq, offsetMs: seq * 1000, tool, args, ok: true, ...more });

describe("an agent-browser command", () => {
  it("splits as a shell would", () => {
    expect(shellWords(`agent-browser fill "#q" 'linen shirt' && echo "a \\"b\\""`)).toEqual(["agent-browser", "fill", "#q", "linen shirt", "&", "&", "echo", 'a "b"']);
  });

  it("is what follows agent-browser and its flags, up to a pipe", () => {
    expect(browserWords("/home/a/.fleetd/browser/agent-browser --session s1 --json click @e3 | head")).toEqual(["click", "@e3"]);
    expect(browserWords("ls -la")).toEqual([]);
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
});

describe("a recording's steps and pages", () => {
  const dom = (seq: number): HubDom => ({ seq, offsetMs: seq * 1000, url: `https://x.example.com/${String(seq)}`, title: "", html: `<p>${String(seq)}</p>` });

  it("reads JSONL, a broken line left out, the steps in order", () => {
    const lines = `${JSON.stringify(act(2, "agent-browser", { command: "agent-browser click @e1" }))}\nnot json\n${JSON.stringify(act(1, "session_start", {}))}\n`;
    const steps = stepsOf(jsonLines<HubAction>(lines), [dom(1)]);
    expect(steps.map((x) => x.kind)).toEqual(["start", "click"]);
    expect(steps[1]?.page?.url).toBe("https://x.example.com/1");
  });
});
