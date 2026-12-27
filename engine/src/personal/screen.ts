// The screen and app actions of the `personal_computer` lead call (a Mac's screenshot, accessibility tree, app actions,
// pointer and keys): the frame each one sends, its line in Activity, and what a lead is told of the computer's answer.
// Pure: who may call, Stop and the switch are judged in ./call.ts, for these as for commands and files. Shapes and
// words follow the hub's (fleetd/hub/personal_computers/calls.ts), so a lead reads the same on both.
import { Masker } from "fleetd/box/mask";
import {
  type ParsedPersonalComputerCall,
  PC_REFUSE,
  type PersonalComputerScreenAction,
  pcActionSummary,
  pcCharCountLabel,
  pcSafeKeyForLog,
  pcScreenWriteSensitiveValue,
  pcScrubSensitiveError,
} from "fleetd/shared/personal_computer";
import type { PcClientFrame, PcHubFrame } from "fleetd/shared/personal_computer_link";

export type ScreenCall = Extract<ParsedPersonalComputerCall, { action: PersonalComputerScreenAction }>;
export type ScreenRequestFrame = Extract<PcHubFrame, { t: "pc_screenshot" | "pc_screen_tree" | "pc_screen_act" | "pc_screen_input" }>;
export type ScreenReplyFrame = Extract<
  PcClientFrame,
  { t: "pc_screenshot_result" | "pc_screen_tree_result" | "pc_screen_act_result" | "pc_screen_input_result" }
>;

/** What a screen call came to: its Activity status, and the lead's answer or refusal. */
export type ScreenOutcome = { status: string } & (
  | { result: Record<string, unknown> }
  | { refused: { code: "forbidden" | "failed" | "machine_offline"; message: string } }
);

const FRAMES = {
  screenshot: "pc_screenshot",
  screen_tree: "pc_screen_tree",
  screen_act: "pc_screen_act",
  screen_input: "pc_screen_input",
} as const;
const LINE_MAX = 200;

const mask = new Masker();

/** One masked line for Activity, which can hold no control character, clipped to `max`. */
function line(text: string, max = LINE_MAX): string {
  const clean = mask.text(text).replace(/[\s\p{Cc}]+/gu, " ").trim();
  return (clean.length <= max ? clean : `${clean.slice(0, max)}…`).toWellFormed();
}

export function screenSummary(call: ScreenCall): string {
  const words = (parts: (string | undefined)[]) => line(parts.filter(Boolean).join(" · "));
  // Never what was typed or set, only how much: it may be a password in a field the Mac doesn't know for one.
  const value = pcScreenWriteSensitiveValue(call);
  const key = call.action === "screen_input" && call.key !== undefined ? pcSafeKeyForLog(call.key) : undefined;
  const count = value === undefined ? "" : `: ${pcCharCountLabel(key?.safe === false ? key.chars : Array.from(value).length)}`;
  switch (call.action) {
    case "screenshot":
      return pcActionSummary(call.action, words([call.app, call.windowTitle]));
    case "screen_tree":
      return pcActionSummary(call.action, words([call.app, call.windowTitle, call.root]));
    case "screen_act":
      return pcActionSummary(call.action, line(`${call.act} ${call.ref}`)) + count;
    case "screen_input": {
      const target = call.app ?? call.windowTitle;
      const what = key?.safe ? `${call.inputKind} ${key.display}` : call.inputKind;
      const at = !key && call.x !== undefined && call.y !== undefined ? ` (${Math.round(call.x)}, ${Math.round(call.y)})` : "";
      return pcActionSummary(call.action, line(`${what}${target ? ` in ${target}` : ""}${at}`)) + count;
    }
  }
}

/** The frame that asks for `call`: the parsed call's own fields, under the ids the answer and a Stop name. */
export function screenFrame(call: ScreenCall, runId: string, botTitle: string): ScreenRequestFrame {
  const { action, computer: _, ...fields } = call;
  return { ...fields, t: FRAMES[action], id: "", runId, botTitle } as ScreenRequestFrame;
}

/** `value` with every string in it masked (a tree is the app's own words) and without what Postgres can't keep. */
function masked(value: unknown): unknown {
  if (typeof value === "string") return mask.text(value).replaceAll("\u0000", "").toWellFormed();
  if (Array.isArray(value)) return value.map(masked);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, masked(v)]));
  return value;
}

/** The named fields the computer answered with, each only when it is of its kind. */
function kept(reply: Record<string, unknown>, kinds: Record<string, "string" | "number" | "boolean" | "object">): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, kind] of Object.entries(kinds)) {
    const value = reply[name];
    if (value !== null && typeof value === kind) out[name] = masked(value);
  }
  return out;
}

export function screenOutcome(call: ScreenCall, reply: ScreenReplyFrame): ScreenOutcome {
  const said = reply as unknown as Record<string, unknown>;
  if (said.stoppedByPerson === true) return stopped(true);
  if (said.stoppedByLead === true) return stopped(false);
  if (typeof said.error === "string" && said.error) {
    const value = pcScreenWriteSensitiveValue(call);
    const message = masked(value === undefined ? said.error : pcScrubSensitiveError(said.error, value)) as string;
    if (Array.isArray(said.missingPermissions) && said.missingPermissions.length > 0) return { status: "permission needed", refused: { code: "failed", message } };
    if (said.error === PC_REFUSE.screenLocked) return { status: "screen locked", refused: { code: "forbidden", message: PC_REFUSE.screenLocked } };
    if (said.error === PC_REFUSE.secureField) return { status: "secure field left alone", refused: { code: "forbidden", message: PC_REFUSE.secureField } };
    // What was written could come back cut or changed, so Activity says only that it failed.
    return { status: value === undefined ? `failed: ${line(message)}` : "failed", refused: { code: "failed", message } };
  }
  const lost: ScreenOutcome = { status: "result lost", refused: { code: "machine_offline", message: PC_REFUSE.lost } };
  if (reply.t !== `${FRAMES[call.action]}_result`) return lost;
  switch (call.action) {
    case "screenshot": {
      if (typeof said.jpegB64 !== "string" || !said.jpegB64) return lost;
      const meta = kept(said, { width: "number", height: "number", imageWidth: "number", imageHeight: "number", app: "string", bundleId: "string", windowTitle: "string", windowBounds: "object" });
      return {
        status: meta.width !== undefined && meta.height !== undefined ? `${meta.width}x${meta.height}` : "captured",
        // `jpegB64` is how a lead's picture travels: agent-mcp turns it into an image block.
        result: { jpegB64: said.jpegB64, ...meta, coordinateSpace: "logical_points" },
      };
    }
    case "screen_tree": {
      const result = kept(said, { snapshotId: "string", app: "string", bundleId: "string", pid: "number", windowTitle: "string", nodeCount: "number", truncated: "boolean", tree: "object", apps: "object" });
      if (result.tree === undefined && result.apps === undefined) return lost;
      const apps = Array.isArray(result.apps) ? result.apps.length : 0;
      return {
        status: result.snapshotId !== undefined ? `${line(String(result.app ?? "app"))} (${result.nodeCount ?? 0} nodes)` : `${apps} apps`,
        result,
      };
    }
    case "screen_act": {
      if (said.ok !== true) return lost;
      return {
        status: said.background === true ? `${call.act} (background)` : call.act,
        result: { ok: true, ref: call.ref, act: call.act, ...kept(said, { action: "string", role: "string", label: "string", app: "string", background: "boolean", option: "string" }) },
      };
    }
    case "screen_input": {
      if (said.ok !== true) return lost;
      const held = said.held === true;
      return { status: held ? `${call.inputKind} (held)` : call.inputKind, result: { ok: true, inputKind: call.inputKind, ...(held ? { held } : {}) } };
    }
  }
}

/** A Stop reached the call: said to the lead as an answer, as it is for a command. */
export const stopped = (byPerson: boolean): ScreenOutcome & { result: Record<string, unknown> } =>
  byPerson
    ? { status: "stopped by person", result: { stoppedByPerson: true, notice: PC_REFUSE.stoppedByPerson } }
    : { status: "stopped by lead", result: { stoppedByLead: true, notice: PC_REFUSE.stoppedByLead } };
