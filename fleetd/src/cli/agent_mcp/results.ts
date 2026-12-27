// A node answer as an MCP tool result (`tool_result`).
import { CARD_REPLY } from "../../shared/chat_markers.ts";
import { HUB_UNREACHABLE } from "../../node/lead/index.ts";
import { at, display, isObject, rustJson } from "./json.ts";

export type ToolResult = { content: Record<string, unknown>[]; isError: boolean };

const text = (words: string, isError: boolean): ToolResult => ({ content: [{ type: "text", text: words }], isError });

export const errorResult = (words: string) => text(words, true);

/** `value.as_str().unwrap_or_default()`. */
const str = (value: unknown) => (typeof value === "string" ? value : "");

const files = (result: unknown) => {
  const list = at(result, "files");
  return (Array.isArray(list) ? list : [])
    .map((f) => at(f, "file"))
    .filter((f): f is string => typeof f === "string")
    .join(", ");
};

const note = (result: unknown) => {
  const words = at(result, "note");
  return typeof words === "string" ? ` Note: ${words}.` : "";
};

/** What the node says of the bot's saved sign-ins at a browser session's start or end: whether they went in (or were
 * saved), or why not. */
const signinsWords = (result: unknown) => {
  const words = at(result, "signins");
  return typeof words === "string" && words ? ` ${words}` : "";
};

/** A browser call's answer, in words that tell the agent what to do next. */
export function browserResult(answer: Record<string, unknown>, role?: "lead" | "worker"): ToolResult {
  const result = answer.result;
  const op = at(result, "op");
  const id = str(at(result, "sessionId"));
  const startMs = display(at(result, "startMs"));
  const kind = at(result, "kind");
  const desktop = at(result, "desktop");
  if (op === "session_start" && typeof at(result, "udid") === "string") {
    return text(
      `iOS session ${id} is open (${startMs} ms): a fresh iOS simulator, thrown away at session_end, recorded. Drive it ` +
        "with agent-device in Bash; it is already pointed at this simulator, so pass no --udid or --platform. " +
        "Start with `agent-device open <app>` (`agent-device open com.apple.Preferences` for Settings); its " +
        "first command takes longer while its test runner starts. End it with session_end when done.",
      false,
    );
  }
  if (op === "session_start" && typeof at(result, "serial") === "string") {
    const host = at(result, "host");
    const offline = at(result, "offline");
    return text(
      `Android session ${id} is open (${startMs} ms): a fresh Android emulator, thrown away at session_end, recorded. ` +
        "Drive it with agent-device in Bash; it is already pointed at this emulator, so pass no --serial or " +
        "--platform. Start with `agent-device open <app>` (`agent-device open settings`). " +
        (at(result, "adb") === true ? "Plain `adb` is this emulator's too. " : "") +
        (typeof host === "string"
          ? `In the phone, a server on your computer is at ${host}:<port>, or at ` +
            "localhost:<port> after `adb reverse tcp:<port> tcp:<port>`. "
          : "") +
        "End it with session_end when done." +
        (typeof offline === "string" ? `\nThe phone has no internet yet: ${offline}. Check it before you test what needs it, and say so in your result.` : ""),
      false,
    );
  }
  if (op === "session_start" && desktop === "mac") {
    const held = at(result, "heldBy");
    const claimed = at(result, "claimed");
    const now = [
      typeof held === "string" ? `The lease is taken: ${held}.` : "",
      Array.isArray(claimed) && claimed.length > 0 ? `Apps other sessions have claimed: ${claimed.map(String).join(", ")}.` : "",
    ]
      .filter(Boolean)
      .join(" ");
    return text(
      `Mac screen session ${id} is open: the agents' Mac's own screen, shared by every agent that uses the Mac at ` +
        "once, recorded while you hold something on it. Start with a screenshot. agent-desktop's headless commands " +
        "(click, type, set-value, select, ... on a ref from your snapshot; press with --app; launch <app>) move no " +
        "pointer and take no focus: the first one on an app claims it for you until your session ends, and another " +
        "agent's claimed app is refused. Real pointer and key input (the desktop tool's clicks, keys, scrolls and " +
        "drags, launch, agent-desktop with --headed, double-click, hover, drag, press without --app, batch) takes " +
        "the Mac's lease, one agent at a time, given back after 5 minutes unused; reading (screenshot, snapshot, find, " +
        `get, is, list-apps) is open to all. ${now ? `${now} ` : ""}\`skills get platform\` loads agent-desktop's Mac ` +
        "guide. What agent-desktop launches with --cdp listens on the Mac's own loopback, not yours, and closes when " +
        "the session ends; apps you open stay open on the Mac. Never type a secret there. It ends after 5 minutes " +
        "without an action; end it with session_end when done.",
      false,
    );
  }
  if (op === "session_start" && typeof desktop === "string") {
    const worktree = at(result, "worktree");
    const where =
      desktop === "container" && typeof worktree === "string"
        ? `in a container of its own; your worktree ${worktree} is in it read-only, so build on your ` +
          "machine and launch from there; write in /home/desktop or /tmp, which go with the container"
        : desktop === "container"
          ? "in a container of its own, without your worktree; write in /home/desktop or /tmp, which go with the " +
            "container"
          : "on a display of its own, with a fresh home directory";
    // A screen check's app: whether it started on this desktop (node/desktop's appNote), which its checker waits on.
    const app = at(result, "app");
    return text(
      `Desktop session ${id} is open (${startMs} ms): a fresh Linux desktop (${where}), thrown away at session_end, ` +
        "recorded. Drive it with the desktop tool: start with a screenshot, launch apps with action launch. End it " +
        `with session_end when done.${typeof app === "string" && app ? ` ${app}` : ""}`,
      false,
    );
  }
  if (op === "desktop") {
    const content: Record<string, unknown>[] = [];
    const jpeg = at(result, "jpegB64");
    if (typeof jpeg === "string") content.push({ type: "image", data: jpeg, mimeType: "image/jpeg" });
    content.push({ type: "text", text: str(at(result, "message")) });
    return { content, isError: false };
  }
  if (op === "session_end" && kind === "mac") {
    return text(
      `Mac screen session ${id} ended: its lease and app claims are free for the next agent; what you opened stays ` +
        `on the Mac. Its recording (${files(result)}) goes to the workspace.`,
      false,
    );
  }
  if (op === "session_end" && kind === "linux_desktop") {
    return text(
      `Desktop session ${id} ended; the desktop and everything on it are gone. Its recording (${files(result)}) goes ` +
        `to the workspace.${note(result)}`,
      false,
    );
  }
  if (op === "session_end" && (kind === "android" || kind === "ios")) {
    const ios = kind === "ios";
    return text(
      `${ios ? "iOS" : "Android"} session ${id} ended; the ${ios ? "simulator" : "emulator"} and everything done in ` +
        `it are gone. Its recording (${files(result)}) goes to the workspace.${note(result)}`,
      false,
    );
  }
  if (op === "session_start") {
    return text(
      `Browser session ${id} is open (${startMs} ms): a Chrome of your own, recorded. Drive it with ` +
        "agent-browser in Bash (`agent-browser skills get core` for syntax). After a page-changing click, submit or navigation, use browser_check with the expected destination " +
        "before claiming success. Snapshot only if unclear. Recheck reads, never repeat a sensitive action. Stop for a captcha; browser_check offers takeover. " +
        `End it with session_end when done.${signinsWords(result)}`,
      false,
    );
  }
  const message = at(result, "message");
  if (typeof op === "string" && typeof message === "string") {
    // These tools also run for workers, who never write in the person's chat.
    const asked = op === "request_takeover" || (op === "request_sign_in" && at(result, "requestId") !== undefined);
    return text(asked && role === "lead" ? `${message} ${CARD_REPLY}` : message, false);
  }
  if (op === "session_end") {
    // An end that answers before its recording is finished names no files.
    const recorded = files(result);
    return text(
      `Browser session ${id} ended; the browser and its profile are gone. Its recording ${recorded ? `(${recorded}) ` : ""}goes to ` +
        `the workspace.${signinsWords(result)}${note(result)}`,
      false,
    );
  }
  return toolResult(answer);
}

/** A node answer frame as an MCP tool result: compact JSON, since it stays in the caller's context for every later
 * request. A task frame (`spawn_agent`, `message_agent`, `stop_agent`) leaves out the task's prompt, which the lead
 * just wrote. */
export function toolResult(answer: Record<string, unknown>): ToolResult {
  if ("result" in answer) {
    let result = answer.result;
    const task = at(result, "task");
    if (isObject(result) && isObject(task)) {
      const { prompt: _, ...rest } = task;
      result = { ...result, task: rest };
    }
    if (isObject(result) && typeof result.jpegB64 === "string") {
      const { jpegB64, ...meta } = result;
      return {
        content: [
          { type: "image", data: jpegB64, mimeType: "image/jpeg" },
          { type: "text", text: rustJson(meta) },
        ],
        isError: false,
      };
    }
    return text(rustJson(result), false);
  }
  const error = answer.error;
  const message = at(error, "message");
  const said = typeof message === "string" ? message : "the workspace refused the call";
  // The node couldn't reach a restarting hub: nothing refused the call.
  let words = said === HUB_UNREACHABLE ? said : `Refused: ${said}`;
  const fix = at(error, "fix");
  if (typeof fix === "string") words += `\nNext: ${fix}`;
  return text(words, true);
}
