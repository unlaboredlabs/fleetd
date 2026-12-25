// Shared rules, limits, validation, turn-owner attribution and formatting for a person's own computer
// ("Let bots use this computer"). Imported by the self-hosted hub, fleetd-cloud, the desktop app and the
// computer-side child process so every check and refusal stays identical across all of them.
//
// Room is left in PersonalComputerAction for later macOS screen and app control without changing the tool's name
// or top-level envelope.
import { ToolError } from "./errors.ts";

/** Branded pattern for a personal computer's id: `pc_` + 10 base32 characters. */
export const PC_ID_PATTERN = /^pc_[a-z2-7]{10}$/;
export const isPersonalComputerId = (value: unknown): value is string => typeof value === "string" && PC_ID_PATTERN.test(value);

export type PersonalComputerPlatform = "macos" | "linux";

export type PersonalComputerScreenAction = "screenshot" | "screen_tree" | "screen_act" | "screen_input";

export type PcMacPermission = "accessibility" | "screen_recording";

export type PcScreenActOp = "press" | "type" | "choose" | "scroll" | "focus";

export type PcScreenInputKind =
  | "click"
  | "double_click"
  | "right_click"
  | "move"
  | "drag"
  | "scroll"
  | "key"
  | "type"
  | "mouse_down"
  | "mouse_up"
  | "key_down"
  | "key_up";

export type PcInputMode = "command" | "screen" | "pointer_keys";

export const PC_SCREEN_ACTIONS: readonly PersonalComputerScreenAction[] = [
  "screenshot",
  "screen_tree",
  "screen_act",
  "screen_input",
];

export const isPersonalComputerScreenAction = (action: PersonalComputerAction): action is PersonalComputerScreenAction =>
  (PC_SCREEN_ACTIONS as readonly string[]).includes(action);

export const PC_SCREEN_ACT_OPS: readonly PcScreenActOp[] = ["press", "type", "choose", "scroll", "focus"];

export const PC_SCREEN_INPUT_KINDS: readonly PcScreenInputKind[] = [
  "click",
  "double_click",
  "right_click",
  "move",
  "drag",
  "scroll",
  "key",
  "type",
  "mouse_down",
  "mouse_up",
  "key_down",
  "key_up",
];

/**
 * The actions of the `personal_computer` lead tool (commands, files, and macOS screen/app control).
 */
export type PersonalComputerAction =
  | "list"
  | "run"
  | "read_file"
  | "write_file"
  | "fetch_file"
  | "result"
  | "stop"
  | PersonalComputerScreenAction;

export const PC_ACTIONS: readonly PersonalComputerAction[] = [
  "list",
  "run",
  "read_file",
  "write_file",
  "fetch_file",
  "result",
  "stop",
  "screenshot",
  "screen_tree",
  "screen_act",
  "screen_input",
];

// Sane limits (far above machine_run's 400 chars / 16 KiB). Anything cut is explicitly noted in the result.
export const PC_CMD_MAX_CHARS = 16_000;
export const PC_OUTPUT_BYTES = 128 * 1024;
export const PC_READ_FILE_BYTES = 256 * 1024;
export const PC_WRITE_FILE_BYTES = 1024 * 1024;
export const PC_FETCH_FILE_BYTES = 25 * 1024 * 1024;
export const PC_FETCH_CHUNK_BYTES = 512 * 1024;
export const PC_FOREGROUND_DEFAULT_SEC = 30;
export const PC_FOREGROUND_MAX_SEC = 60;
export const PC_MAX_SEC = 1800;
export const PC_RESULT_KEEP_MS = 30 * 60 * 1000;
export const PC_NAME_MAX_CHARS = 80;
export const PC_PATH_MAX_CHARS = 1000;

/** One-line refusals shared verbatim between self-hosted workspaces and fleetd cloud. */
export const PC_REFUSE = {
  notLead: "Only a bot's lead can use a person's computer.",
  noPerson: "This turn wasn't asked for by a person, so no personal computer can be used.",
  otherBot: "Another bot's message cannot use a person's computer.",
  unnamed: "This turn wasn't asked for by a signed-in person, so no personal computer can be used.",
  mixedPeople: "This turn mixes messages from more than one person, so no personal computer can be used.",
  orderTurn:
    "This turn continues an order; a personal computer is used only while the person is talking to you. Ask them to say go in the chat.",
  wakeTurn:
    "This turn is a timed wake; a personal computer is used only while the person is talking to you. Ask them to say go in the chat.",
  relayed:
    "Messages relayed through the share sheet or Shortcuts cannot use a personal computer. Ask the person to say go in the chat.",
  removedPerson: "The person this turn answers is no longer in the workspace.",
  noComputer: "The person this turn answers hasn't turned on a personal computer.",
  notOwner: "That computer doesn't belong to the person this turn answers.",
  notFound: (name: string) => `No personal computer named "${name}" belongs to the person this turn answers.`,
  ambiguousComputer: (names: readonly string[]) =>
    `More than one personal computer is linked for this person (${names.join(", ")}). Pass computer with a name or id to pick one.`,
  switchOff: "That computer's switch was turned off.",
  switchedOff: (name: string) =>
    `"Let bots use this computer" was switched off on ${name}, so no bot can use it. Only the person can switch it on again, in the fleetd app there (Settings › General).`,
  offline: (name: string) => `${name} is offline (the fleetd app isn't running there with the switch on).`,
  stoppedByPerson: "Stopped by the person at the computer.",
  stoppedByLead: "Stopped by a lead.",
  lost: "The connection to that computer dropped before the call finished.",
  handleNotFound: "No recent background command matches that handle.",
  macOnlyScreen: "Screen and app control is only available on macOS.",
  screenLocked: "The Mac's screen is locked.",
  secureField: "Password and secure fields are left alone.",
} as const;

/** Plain, actionable sentence telling a lead which macOS permission is missing and what the person does. */
export function pcMissingPermissionMessage(computerName: string, missing: readonly PcMacPermission[]): string {
  const hasAx = missing.includes("accessibility");
  const hasSr = missing.includes("screen_recording");
  if (hasAx && hasSr) {
    return (
      `Accessibility and Screen Recording permissions aren't turned on for fleetd on ${computerName}. ` +
      "Ask the person to allow them in fleetd's permissions prompt (or System Settings › Privacy & Security, where macOS 27 names them Device Control and Data Access and Screen & System Audio Recording) and try again."
    );
  }
  if (hasSr) {
    return (
      `Screen Recording permission isn't turned on for fleetd on ${computerName}. ` +
      "Ask the person to allow Screen Recording in fleetd's permissions prompt (or System Settings › Privacy & Security › Screen Recording, named Screen & System Audio Recording since macOS 15) and try again."
    );
  }
  return (
    `Accessibility permission isn't turned on for fleetd on ${computerName}. ` +
    "Ask the person to allow Accessibility in fleetd's permissions prompt (or System Settings › Privacy & Security › Accessibility, named Device Control and Data Access since macOS 27) and try again."
  );
}
/** What the person's computer is actively running right now, shown in the app's indicator and Stop control. */
export type PcActiveWork = {
  runId: string;
  botTitle: string;
  summary: string;
  startedAt: string;
  /** Total active runs if more than one is in flight. */
  count?: number;
  /** Set on macOS when the bot is using screen/app control or pointer & keyboard fallback. */
  inputMode?: PcInputMode;
};

/** Structured message metadata bound by dispatch (`lead_run_inputs`), never read from prompt text or model arguments. */
export type PcTurnMessage = {
  author: "human" | "lead" | "system" | "agent" | (string & {});
  personId?: string | null;
  /** True when the message came from another bot (e.g. project_message or author === "agent"). */
  fromBot?: boolean;
  /** True when the message was relayed via Share Sheet or Shortcuts (`client === "share" | "shortcuts"`). */
  relayed?: boolean;
  /** True when the message is missing, belongs to another bot, is history, turnStopped, or held. */
  invalid?: boolean;
};

/** Structured order metadata bound by dispatch (`lead_run_inputs`). */
export type PcTurnOrder = {
  workstreamId: string;
  /** True when the order belongs to this bot. */
  local: boolean;
  /** `workstreams.startedBy.personId` (for automations, this is `automation.askedBy`). */
  startedByPersonId?: string | null;
};

/** One bound input of a lead's current turn, mirroring `LeadInput` in `hub/leads/inputs.ts`. */
export type PcTurnInput =
  | { kind: "chat"; messages: readonly PcTurnMessage[] }
  | { kind: "steer"; personId?: string | null }
  | { kind: "wake"; personId?: string | null }
  | { kind: "order"; order: PcTurnOrder }
  | { kind: "background"; continuations: readonly PcTurnOrder[] }
  | { kind: "unknown" };

export type PcTurnContext = {
  callerKind: "lead" | "task" | "memory_refresh" | "person";
  /** False while handing off, unsynchronized, or when any run in the turn is missing its bound input. */
  synchronized: boolean;
  inputs: readonly PcTurnInput[];
  /** True iff `personId` is still an active (non-removed) member of this workspace. */
  isActiveMember: (personId: string) => boolean;
};

export type PcTurnOwnerResult =
  | { ok: true; personId: string }
  | { ok: false; code: "forbidden"; message: string };

/**
 * Decides whose personal computer (if anyone's) a lead's current turn may use, solely from dispatch-bound inputs.
 * Never reads prompt text or model arguments.
 *
 * - Only a lead (never an agent/task, memory refresh, or non-lead caller).
 * - Only when every bound input in the turn attributes unambiguously to the same single active human member
 *   talking directly to the lead:
 *   - chat: every message is a valid non-relayed human message with a `personId` (another bot's text, unnamed
 *     messages, Share Sheet / Shortcuts relays, or messages from multiple people are refused).
 *   - steer: attributed to that person.
 *   - wake / order / background: refused — timed wakes, order continuations, and background wakes never count as the
 *     person's direct go-ahead.
 *   - unknown / recovery / empty / unsynchronized: refused.
 */
export function resolvePersonalComputerTurnOwner(ctx: PcTurnContext): PcTurnOwnerResult {
  if (ctx.callerKind !== "lead") {
    return { ok: false, code: "forbidden", message: PC_REFUSE.notLead };
  }
  if (!ctx.synchronized || ctx.inputs.length === 0) {
    return { ok: false, code: "forbidden", message: PC_REFUSE.noPerson };
  }

  const people = new Set<string>();

  for (const input of ctx.inputs) {
    switch (input.kind) {
      case "chat": {
        if (input.messages.length === 0) {
          return { ok: false, code: "forbidden", message: PC_REFUSE.noPerson };
        }
        for (const m of input.messages) {
          if (m.invalid) return { ok: false, code: "forbidden", message: PC_REFUSE.noPerson };
          if (m.relayed) return { ok: false, code: "forbidden", message: PC_REFUSE.relayed };
          if (m.fromBot || m.author === "agent") return { ok: false, code: "forbidden", message: PC_REFUSE.otherBot };
          if (m.author !== "human") return { ok: false, code: "forbidden", message: PC_REFUSE.noPerson };
          if (!m.personId) return { ok: false, code: "forbidden", message: PC_REFUSE.unnamed };
          people.add(m.personId);
        }
        break;
      }
      case "steer": {
        if (!input.personId) return { ok: false, code: "forbidden", message: PC_REFUSE.noPerson };
        people.add(input.personId);
        break;
      }
      case "wake":
        return { ok: false, code: "forbidden", message: PC_REFUSE.wakeTurn };
      case "order":
      case "background":
        return { ok: false, code: "forbidden", message: PC_REFUSE.orderTurn };
      case "unknown":
        return { ok: false, code: "forbidden", message: PC_REFUSE.noPerson };
    }
  }

  if (people.size === 0) {
    return { ok: false, code: "forbidden", message: PC_REFUSE.noPerson };
  }
  if (people.size > 1) {
    return { ok: false, code: "forbidden", message: PC_REFUSE.mixedPeople };
  }

  const [personId] = [...people] as [string];
  if (!ctx.isActiveMember(personId)) {
    return { ok: false, code: "forbidden", message: PC_REFUSE.removedPerson };
  }
  return { ok: true, personId };
}

/**
 * Decides whether the lead's current turn may read the outcome (`action: "result"`) of a background run that
 * `ownerPersonId` already validly started in an earlier direct turn.
 *
 * Allows:
 * - `ownerPersonId`'s own direct turn (`chat` / `steer` / `wake`),
 * - a later `order` or `background` turn of this same lead (e.g. a follow-up wake checking on the long command),
 *   provided no other person's message, other person's order, another bot's message, or relayed message is in the turn.
 */
export function canReadPersonalComputerResult(
  ctx: PcTurnContext,
  ownerPersonId: string,
): { ok: true } | { ok: false; code: "forbidden"; message: string } {
  if (ctx.callerKind !== "lead") {
    return { ok: false, code: "forbidden", message: PC_REFUSE.notLead };
  }
  if (!ctx.synchronized || ctx.inputs.length === 0) {
    return { ok: false, code: "forbidden", message: PC_REFUSE.noPerson };
  }
  if (!ctx.isActiveMember(ownerPersonId)) {
    return { ok: false, code: "forbidden", message: PC_REFUSE.removedPerson };
  }

  let sawOwner = false;
  let sawOther = false;

  for (const input of ctx.inputs) {
    switch (input.kind) {
      case "chat": {
        if (input.messages.length === 0) {
          return { ok: false, code: "forbidden", message: PC_REFUSE.noPerson };
        }
        for (const m of input.messages) {
          if (m.invalid) return { ok: false, code: "forbidden", message: PC_REFUSE.noPerson };
          if (m.relayed) return { ok: false, code: "forbidden", message: PC_REFUSE.relayed };
          if (m.fromBot || m.author === "agent") return { ok: false, code: "forbidden", message: PC_REFUSE.otherBot };
          if (m.author !== "human") return { ok: false, code: "forbidden", message: PC_REFUSE.noPerson };
          if (!m.personId) return { ok: false, code: "forbidden", message: PC_REFUSE.unnamed };
          if (m.personId === ownerPersonId) sawOwner = true;
          else sawOther = true;
        }
        break;
      }
      case "steer":
      case "wake": {
        if (!input.personId) return { ok: false, code: "forbidden", message: PC_REFUSE.noPerson };
        if (input.personId === ownerPersonId) sawOwner = true;
        else sawOther = true;
        break;
      }
      case "order": {
        if (input.order.startedByPersonId && input.order.startedByPersonId !== ownerPersonId) {
          return { ok: false, code: "forbidden", message: PC_REFUSE.notOwner };
        }
        break;
      }
      case "background": {
        for (const order of input.continuations) {
          if (order.startedByPersonId && order.startedByPersonId !== ownerPersonId) {
            return { ok: false, code: "forbidden", message: PC_REFUSE.notOwner };
          }
        }
        break;
      }
      case "unknown":
        return { ok: false, code: "forbidden", message: PC_REFUSE.noPerson };
    }
  }

  if (sawOther) {
    return { ok: false, code: "forbidden", message: sawOwner ? PC_REFUSE.mixedPeople : PC_REFUSE.notOwner };
  }
  return { ok: true };
}

export type PcCandidate = {
  computerId: string;
  personId: string;
  name: string;
  platform: PersonalComputerPlatform;
  online: boolean;
};

export type PcSelectResult<T extends PcCandidate> =
  | { ok: true; computer: T }
  | { ok: false; code: "forbidden" | "not_found" | "invalid" | "machine_offline"; message: string };

/**
 * Picks which of `ownerPersonId`'s computers a call targets, refusing another person's computer cleanly without
 * leaking its details. Pass `requireOnline: false` for `result` / `stop` lookups that may inspect a recent handle.
 */
export function selectPersonalComputer<T extends PcCandidate>(
  ownerPersonId: string,
  requested: string | undefined,
  allWorkspaceComputers: readonly T[],
  /** `switchedOff`: names of the owner's computers whose switch was turned off, newest first, to say so instead of "none". */
  options: { requireOnline?: boolean; switchedOff?: readonly string[] } = {},
): PcSelectResult<T> {
  const requireOnline = options.requireOnline !== false;
  const switchedOff = options.switchedOff ?? [];
  const mine = allWorkspaceComputers.filter((c) => c.personId === ownerPersonId);
  const query = requested?.trim();
  let chosen: T | undefined;
  const none = (): PcSelectResult<T> => ({
    ok: false,
    code: "forbidden",
    message: switchedOff[0] === undefined ? PC_REFUSE.noComputer : PC_REFUSE.switchedOff(switchedOff[0]),
  });

  if (query) {
    const lower = query.toLowerCase();
    chosen = mine.find((c) => c.computerId === query);
    if (!chosen) {
      const byName = mine.filter((c) => c.name.toLowerCase() === lower);
      if (byName.length === 1) {
        chosen = byName[0]!;
      } else if (byName.length > 1) {
        return {
          ok: false,
          code: "invalid",
          message: PC_REFUSE.ambiguousComputer(byName.map((c) => `${c.name} (${c.computerId})`)),
        };
      }
    }
    if (!chosen) {
      const off = switchedOff.find((name) => name.toLowerCase() === lower);
      if (off !== undefined) return { ok: false, code: "forbidden", message: PC_REFUSE.switchedOff(off) };
      const others = allWorkspaceComputers.some(
        (c) => c.personId !== ownerPersonId && (c.computerId === query || c.name.toLowerCase() === lower),
      );
      if (others) return { ok: false, code: "forbidden", message: PC_REFUSE.notOwner };
      if (mine.length === 0) return none();
      return { ok: false, code: "not_found", message: PC_REFUSE.notFound(query) };
    }
  } else {
    if (mine.length === 0) return none();
    if (mine.length > 1) {
      return {
        ok: false,
        code: "invalid",
        message: PC_REFUSE.ambiguousComputer(mine.map((c) => `${c.name} (${c.computerId})`)),
      };
    }
    chosen = mine[0]!;
  }

  if (requireOnline && !chosen.online) {
    return { ok: false, code: "machine_offline", message: PC_REFUSE.offline(chosen.name) };
  }
  return { ok: true, computer: chosen };
}

export type ParsedPersonalComputerCall =
  | { action: "list" }
  | { action: "run"; computer?: string; command: string; cwd?: string; background: boolean; timeoutSec: number }
  | { action: "read_file"; computer?: string; path: string; offset: number; limit: number }
  | { action: "write_file"; computer?: string; path: string; content: string; append: boolean }
  | { action: "fetch_file"; computer?: string; path: string; offset: number; length: number; transferId?: string }
  | { action: "result"; computer?: string; handle: string }
  | { action: "stop"; computer?: string; handle?: string }
  | { action: "screenshot"; computer?: string; app?: string; windowTitle?: string; maxWidth?: number }
  | {
      action: "screen_tree";
      computer?: string;
      app?: string;
      windowTitle?: string;
      root?: string;
      interactiveOnly?: boolean;
      maxDepth?: number;
      maxNodes?: number;
    }
  | {
      action: "screen_act";
      computer?: string;
      ref: string;
      act: PcScreenActOp;
      text?: string;
      replace?: boolean;
      option?: string;
      direction?: "up" | "down" | "left" | "right";
      amount?: number;
    }
  | {
      action: "screen_input";
      computer?: string;
      inputKind: PcScreenInputKind;
      app?: string;
      windowTitle?: string;
      x?: number;
      y?: number;
      toX?: number;
      toY?: number;
      button?: "left" | "right" | "middle";
      deltaX?: number;
      deltaY?: number;
      key?: string;
      text?: string;
    };

function optComputer(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !raw.trim() || raw.length > PC_NAME_MAX_CHARS || /[\r\n\0]/.test(raw)) {
    throw new ToolError("invalid", "computer must be a single-line computer name or id.");
  }
  return raw.trim();
}

function reqPath(raw: unknown, field = "path"): string {
  if (typeof raw !== "string" || !raw.trim() || raw.length > PC_PATH_MAX_CHARS || /[\r\n\0]/.test(raw)) {
    throw new ToolError("invalid", `${field} must be a non-empty path of at most ${PC_PATH_MAX_CHARS} characters.`);
  }
  return raw;
}

/** Validates and normalizes a `personal_computer` lead call. */
export function parsePersonalComputerCall(call: Record<string, unknown>): ParsedPersonalComputerCall {
  const action = call.action;
  if (typeof action !== "string" || !(PC_ACTIONS as readonly string[]).includes(action)) {
    throw new ToolError("invalid", `action must be one of: ${PC_ACTIONS.join(", ")}.`);
  }
  const computer = optComputer(call.computer);

  switch (action as PersonalComputerAction) {
    case "list":
      return { action: "list" };

    case "run": {
      const { command, cwd, background } = call;
      if (typeof command === "string" && command.length > PC_CMD_MAX_CHARS) {
        throw new ToolError("invalid", `Commands are limited to ${PC_CMD_MAX_CHARS} characters.`);
      }
      if (typeof command !== "string" || !command.trim() || command.includes("\0")) {
        throw new ToolError("invalid", `Give a non-empty command of at most ${PC_CMD_MAX_CHARS} characters.`);
      }
      if (cwd !== undefined && (typeof cwd !== "string" || !cwd.trim() || cwd.length > PC_PATH_MAX_CHARS || /[\r\n\0]/.test(cwd))) {
        throw new ToolError("invalid", `cwd must be a path of at most ${PC_PATH_MAX_CHARS} characters.`);
      }
      if (background !== undefined && typeof background !== "boolean") {
        throw new ToolError("invalid", "background must be true or false.");
      }
      const bg = background === true;
      const max = bg ? PC_MAX_SEC : PC_FOREGROUND_MAX_SEC;
      const timeoutSec = call.timeoutSec ?? (bg ? PC_MAX_SEC : PC_FOREGROUND_DEFAULT_SEC);
      if (typeof timeoutSec !== "number" || !Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > max) {
        throw new ToolError(
          "invalid",
          `timeoutSec must be an integer between 1 and ${max}.${bg ? "" : " Use background: true for longer commands."}`,
        );
      }
      return {
        action: "run",
        ...(computer ? { computer } : {}),
        command,
        ...(cwd !== undefined ? { cwd } : {}),
        background: bg,
        timeoutSec,
      };
    }

    case "read_file": {
      const path = reqPath(call.path);
      const offset = call.offset ?? 0;
      if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) {
        throw new ToolError("invalid", "offset must be a non-negative integer.");
      }
      const limit = call.limit ?? PC_READ_FILE_BYTES;
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > PC_READ_FILE_BYTES) {
        throw new ToolError("invalid", `limit must be an integer between 1 and ${PC_READ_FILE_BYTES}.`);
      }
      return { action: "read_file", ...(computer ? { computer } : {}), path, offset, limit };
    }

    case "write_file": {
      const path = reqPath(call.path);
      if (typeof call.content !== "string") {
        throw new ToolError("invalid", "write_file requires string content.");
      }
      const bytes = Buffer.byteLength(call.content, "utf8");
      if (bytes > PC_WRITE_FILE_BYTES) {
        throw new ToolError("invalid", `write_file content is limited to ${PC_WRITE_FILE_BYTES} bytes (got ${bytes}).`);
      }
      if (call.append !== undefined && typeof call.append !== "boolean") {
        throw new ToolError("invalid", "append must be true or false.");
      }
      return { action: "write_file", ...(computer ? { computer } : {}), path, content: call.content, append: call.append === true };
    }

    case "fetch_file": {
      const path = reqPath(call.path);
      const offset = call.offset ?? 0;
      if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) {
        throw new ToolError("invalid", "offset must be a non-negative integer.");
      }
      const length = call.length ?? PC_FETCH_CHUNK_BYTES;
      if (typeof length !== "number" || !Number.isInteger(length) || length < 1 || length > PC_FETCH_CHUNK_BYTES) {
        throw new ToolError("invalid", `length must be an integer between 1 and ${PC_FETCH_CHUNK_BYTES}.`);
      }
      if (
        call.transferId !== undefined &&
        (typeof call.transferId !== "string" || !call.transferId.trim() || call.transferId.length > 128 || /[\r\n\0]/.test(call.transferId))
      ) {
        throw new ToolError("invalid", "transferId must be a single-line non-empty string of at most 128 characters.");
      }
      const transferId = typeof call.transferId === "string" ? call.transferId.trim() : undefined;
      return {
        action: "fetch_file",
        ...(computer ? { computer } : {}),
        path,
        offset,
        length,
        ...(transferId ? { transferId } : {}),
      };
    }

    case "result": {
      if (typeof call.handle !== "string" || !call.handle.trim() || call.handle.length > 128) {
        throw new ToolError("invalid", "result requires handle.");
      }
      return { action: "result", ...(computer ? { computer } : {}), handle: call.handle.trim() };
    }

    case "stop": {
      if (call.handle !== undefined && (typeof call.handle !== "string" || !call.handle.trim() || call.handle.length > 128)) {
        throw new ToolError("invalid", "handle must be a non-empty string.");
      }
      return {
        action: "stop",
        ...(computer ? { computer } : {}),
        ...(typeof call.handle === "string" ? { handle: call.handle.trim() } : {}),
      };
    }

    case "screenshot": {
      const app = optShortString(call.app, "app", 120);
      const windowTitle = optShortString(call.windowTitle, "windowTitle", 200);
      let maxWidth: number | undefined;
      if (call.maxWidth !== undefined) {
        if (typeof call.maxWidth !== "number" || !Number.isInteger(call.maxWidth) || call.maxWidth < 320 || call.maxWidth > 2560) {
          throw new ToolError("invalid", "maxWidth must be an integer between 320 and 2560.");
        }
        maxWidth = call.maxWidth;
      }
      return {
        action: "screenshot",
        ...(computer ? { computer } : {}),
        ...(app ? { app } : {}),
        ...(windowTitle ? { windowTitle } : {}),
        ...(maxWidth !== undefined ? { maxWidth } : {}),
      };
    }

    case "screen_tree": {
      const app = optShortString(call.app, "app", 120);
      const windowTitle = optShortString(call.windowTitle, "windowTitle", 200);
      const root = optShortString(call.root, "root", 64);
      if (call.interactiveOnly !== undefined && typeof call.interactiveOnly !== "boolean") {
        throw new ToolError("invalid", "interactiveOnly must be true or false.");
      }
      let maxDepth: number | undefined;
      if (call.maxDepth !== undefined) {
        if (typeof call.maxDepth !== "number" || !Number.isInteger(call.maxDepth) || call.maxDepth < 1 || call.maxDepth > 24) {
          throw new ToolError("invalid", "maxDepth must be an integer between 1 and 24.");
        }
        maxDepth = call.maxDepth;
      }
      let maxNodes: number | undefined;
      if (call.maxNodes !== undefined) {
        if (typeof call.maxNodes !== "number" || !Number.isInteger(call.maxNodes) || call.maxNodes < 1 || call.maxNodes > 800) {
          throw new ToolError("invalid", "maxNodes must be an integer between 1 and 800.");
        }
        maxNodes = call.maxNodes;
      }
      return {
        action: "screen_tree",
        ...(computer ? { computer } : {}),
        ...(app ? { app } : {}),
        ...(windowTitle ? { windowTitle } : {}),
        ...(root ? { root } : {}),
        ...(call.interactiveOnly !== undefined ? { interactiveOnly: call.interactiveOnly } : {}),
        ...(maxDepth !== undefined ? { maxDepth } : {}),
        ...(maxNodes !== undefined ? { maxNodes } : {}),
      };
    }

    case "screen_act": {
      const ref = optShortString(call.ref, "ref", 64);
      if (!ref) throw new ToolError("invalid", "screen_act requires ref.");
      const act = call.act;
      if (typeof act !== "string" || !(PC_SCREEN_ACT_OPS as readonly string[]).includes(act)) {
        throw new ToolError("invalid", `act must be one of: ${PC_SCREEN_ACT_OPS.join(", ")}.`);
      }
      if (call.text !== undefined && (typeof call.text !== "string" || call.text.length > 8000 || call.text.includes("\0"))) {
        throw new ToolError("invalid", "text must be a string of at most 8000 characters.");
      }
      if (act === "type" && typeof call.text !== "string") {
        throw new ToolError("invalid", "screen_act with act 'type' requires text.");
      }
      if (call.replace !== undefined && typeof call.replace !== "boolean") {
        throw new ToolError("invalid", "replace must be true or false.");
      }
      const option = optShortString(call.option, "option", 200);
      let direction: "up" | "down" | "left" | "right" | undefined;
      if (call.direction !== undefined) {
        if (call.direction !== "up" && call.direction !== "down" && call.direction !== "left" && call.direction !== "right") {
          throw new ToolError("invalid", "direction must be up, down, left, or right.");
        }
        direction = call.direction;
      }
      let amount: number | undefined;
      if (call.amount !== undefined) {
        if (typeof call.amount !== "number" || !Number.isInteger(call.amount) || call.amount < 1 || call.amount > 20) {
          throw new ToolError("invalid", "amount must be an integer between 1 and 20.");
        }
        amount = call.amount;
      }
      return {
        action: "screen_act",
        ...(computer ? { computer } : {}),
        ref,
        act: act as PcScreenActOp,
        ...(typeof call.text === "string" ? { text: call.text } : {}),
        ...(call.replace !== undefined ? { replace: call.replace } : {}),
        ...(option ? { option } : {}),
        ...(direction ? { direction } : {}),
        ...(amount !== undefined ? { amount } : {}),
      };
    }

    case "screen_input": {
      const inputKind = call.inputKind;
      if (typeof inputKind !== "string" || !(PC_SCREEN_INPUT_KINDS as readonly string[]).includes(inputKind)) {
        throw new ToolError("invalid", `inputKind must be one of: ${PC_SCREEN_INPUT_KINDS.join(", ")}.`);
      }
      const kind = inputKind as PcScreenInputKind;
      const app = optShortString(call.app, "app", 120);
      const windowTitle = optShortString(call.windowTitle, "windowTitle", 200);
      const x = optCoord(call.x, "x");
      const y = optCoord(call.y, "y");
      const toX = optCoord(call.toX, "toX");
      const toY = optCoord(call.toY, "toY");
      if (
        (kind === "click" || kind === "double_click" || kind === "right_click" || kind === "move" || kind === "drag" || kind === "mouse_down" || kind === "mouse_up") &&
        (x === undefined || y === undefined)
      ) {
        throw new ToolError("invalid", `screen_input '${kind}' requires numeric x and y.`);
      }
      if (kind === "drag" && (toX === undefined || toY === undefined)) {
        throw new ToolError("invalid", "screen_input 'drag' requires numeric toX and toY.");
      }
      let button: "left" | "right" | "middle" | undefined;
      if (call.button !== undefined) {
        if (call.button !== "left" && call.button !== "right" && call.button !== "middle") {
          throw new ToolError("invalid", "button must be left, right, or middle.");
        }
        button = call.button;
      }
      const deltaX = optScrollDelta(call.deltaX, "deltaX");
      const deltaY = optScrollDelta(call.deltaY, "deltaY");
      const key = optShortString(call.key, "key", 64);
      if ((kind === "key" || kind === "key_down" || kind === "key_up") && !key) {
        throw new ToolError("invalid", `screen_input '${kind}' requires key.`);
      }
      if (call.text !== undefined && (typeof call.text !== "string" || call.text.length > 4000 || call.text.includes("\0"))) {
        throw new ToolError("invalid", "text must be a string of at most 4000 characters.");
      }
      if (kind === "type" && typeof call.text !== "string") {
        throw new ToolError("invalid", "screen_input 'type' requires text.");
      }
      return {
        action: "screen_input",
        ...(computer ? { computer } : {}),
        inputKind: kind,
        ...(app ? { app } : {}),
        ...(windowTitle ? { windowTitle } : {}),
        ...(x !== undefined ? { x } : {}),
        ...(y !== undefined ? { y } : {}),
        ...(toX !== undefined ? { toX } : {}),
        ...(toY !== undefined ? { toY } : {}),
        ...(button ? { button } : {}),
        ...(deltaX !== undefined ? { deltaX } : {}),
        ...(deltaY !== undefined ? { deltaY } : {}),
        ...(key ? { key } : {}),
        ...(typeof call.text === "string" ? { text: call.text } : {}),
      };
    }
  }
}

function optShortString(raw: unknown, field: string, maxLen: number): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !raw.trim() || raw.length > maxLen || /[\r\n\0]/.test(raw)) {
    throw new ToolError("invalid", `${field} must be a non-empty single-line string of at most ${maxLen} characters.`);
  }
  return raw.trim();
}

function optCoord(raw: unknown, field: string): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < -16_384 || raw > 32_768) {
    throw new ToolError("invalid", `${field} must be a finite screen coordinate.`);
  }
  return raw;
}

function optScrollDelta(raw: unknown, field: string): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < -200 || raw > 200) {
    throw new ToolError("invalid", `${field} must be an integer between -200 and 200.`);
  }
  return raw;
}

export type PcCommandResultLike = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  truncated: boolean;
  stoppedByPerson?: boolean;
  error?: string;
};

const PC_SAFE_NAMED_KEYS = new Set([
  "return",
  "enter",
  "tab",
  "backspace",
  "delete",
  "forwarddelete",
  "escape",
  "esc",
  "home",
  "end",
  "pageup",
  "pagedown",
  "left",
  "arrowleft",
  "right",
  "arrowright",
  "up",
  "arrowup",
  "down",
  "arrowdown",
  "f1",
  "f2",
  "f3",
  "f4",
  "f5",
  "f6",
  "f7",
  "f8",
  "f9",
  "f10",
  "f11",
  "f12",
  "cmd",
  "command",
  "meta",
  "super",
  "ctrl",
  "control",
  "shift",
  "alt",
  "option",
  "opt",
  "capslock",
]);

const PC_SAFE_MODIFIER_PREFIXES = new Set([
  "cmd",
  "command",
  "meta",
  "super",
  "ctrl",
  "control",
  "shift",
  "alt",
  "option",
  "opt",
]);

const PC_COMMAND_MODIFIERS = new Set(["cmd", "command", "meta", "super", "ctrl", "control"]);

/** Formats a raw Unicode character count for Activity and scrubbed error messages. */
export function pcCharCountLabel(count: number): string {
  const n = Math.max(0, Math.floor(count));
  return n === 1 ? "1 character" : `${n} characters`;
}

/**
 * Classifies a `screen_input` key string for Activity and the desktop sign.
 * Only known named keys (Return, Tab, Escape, arrows, F1–F12, modifiers) and cmd/ctrl shortcuts
 * (including cmd/ctrl + space) may be shown; bare single characters, bare/shift/option/alt space,
 * shift/option/alt + single character, and unrecognized strings count as typed text and are logged
 * only by character count.
 */
export function pcSafeKeyForLog(key: string): { safe: true; display: string } | { safe: false; chars: number } {
  const rawChars = Array.from(key).length;
  const trimmed = key.trim();
  if (trimmed.length === 0) {
    return { safe: false, chars: rawChars };
  }
  const parts = trimmed.split("+");
  if (parts.some((p) => p.trim().length === 0)) {
    return { safe: false, chars: rawChars };
  }
  const normalized = parts.map((p) => p.trim());
  const prefixes = normalized.slice(0, -1).map((p) => p.toLowerCase());
  const main = normalized[normalized.length - 1]!;
  const mainLower = main.toLowerCase();

  for (const mod of prefixes) {
    if (!PC_SAFE_MODIFIER_PREFIXES.has(mod)) {
      return { safe: false, chars: rawChars };
    }
  }
  if (PC_SAFE_NAMED_KEYS.has(mainLower)) {
    return { safe: true, display: trimmed };
  }
  if (Array.from(main).length === 1 || mainLower === "space") {
    if (prefixes.some((mod) => PC_COMMAND_MODIFIERS.has(mod))) {
      return { safe: true, display: trimmed };
    }
    return { safe: false, chars: 1 };
  }
  return { safe: false, chars: rawChars };
}

/**
 * Returns the sensitive written value (typed text, chosen option, or non-allowlisted key) if a
 * parsed screen call writes user-like input, or undefined when no sensitive value is sent.
 */
export function pcScreenWriteSensitiveValue(parsed: ParsedPersonalComputerCall): string | undefined {
  if (parsed.action === "screen_act") {
    if (parsed.act === "type") return parsed.text ?? "";
    if (parsed.act === "choose" && parsed.option !== undefined) return parsed.option;
    return undefined;
  }
  if (parsed.action === "screen_input") {
    if (parsed.inputKind === "type") return parsed.text ?? "";
    if (
      (parsed.inputKind === "key" || parsed.inputKind === "key_down" || parsed.inputKind === "key_up") &&
      parsed.key !== undefined &&
      !pcSafeKeyForLog(parsed.key).safe
    ) {
      return parsed.key;
    }
  }
  return undefined;
}

/** Replaces any occurrence of a sensitive written value in a helper error message with its length. */
export function pcScrubSensitiveError(error: string, secret: string): string {
  const charCount = Array.from(secret).length;
  if (charCount === 0) return error;
  const replacement = `(${pcCharCountLabel(charCount)})`;
  if (charCount >= 3) {
    return error.replaceAll(secret, replacement);
  }
  return error
    .replaceAll(`"${secret}"`, `"${replacement}"`)
    .replaceAll(`'${secret}'`, `'${replacement}'`)
    .replaceAll(`\`${secret}\``, `\`${replacement}\``);
}

/** Plain-language banner summary for pointer/keyboard fallback (names the app or window, never coordinates or typed text). */
export function pcScreenInputBannerSummary(
  inputKind: PcScreenInputKind,
  opts: { app?: string; windowTitle?: string; key?: string } = {},
): string {
  const safeKey = opts.key !== undefined ? pcSafeKeyForLog(opts.key) : undefined;
  const verb = (() => {
    switch (inputKind) {
      case "click":
        return "Click";
      case "double_click":
        return "Double-click";
      case "right_click":
        return "Right-click";
      case "move":
        return "Move pointer";
      case "drag":
        return "Drag";
      case "scroll":
        return "Scroll";
      case "key":
        return safeKey?.safe ? `Press ${safeKey.display}` : "Press key";
      case "type":
        return "Type";
      case "mouse_down":
        return "Hold mouse button";
      case "mouse_up":
        return "Release mouse button";
      case "key_down":
        return safeKey?.safe ? `Hold ${safeKey.display}` : "Hold key";
      case "key_up":
        return safeKey?.safe ? `Release ${safeKey.display}` : "Release key";
    }
  })();
  const rawTarget = (opts.app ?? opts.windowTitle ?? "").replace(/\s+/gu, " ").trim();
  const target = rawTarget.length > 80 ? `${rawTarget.slice(0, 77)}...` : rawTarget;
  return target ? `${verb} in ${target}` : verb;
}

/** Short single-line summary for Activity and on-screen indicator (explicitly notes when clipped and by how much). */
export function pcActionSummary(action: Exclude<PersonalComputerAction, "list" | "result">, detail: string): string {
  const clean = detail.replace(/\s+/gu, " ").trim();
  const clipped = clean.length > 200 ? `${clean.slice(0, 200)}… (+${clean.length - 200} chars)` : clean;
  switch (action) {
    case "run":
      return clipped;
    case "read_file":
      return `read ${clipped}`;
    case "write_file":
      return `write ${clipped}`;
    case "fetch_file":
      return `fetch ${clipped}`;
    case "stop":
      return clipped ? `stop ${clipped}` : "stop";
    case "screenshot":
      return clipped ? `screenshot ${clipped}` : "screenshot screen";
    case "screen_tree":
      return clipped ? `inspect ${clipped}` : "list apps";
    case "screen_act":
      return clipped ? `app action: ${clipped}` : "app action";
    case "screen_input":
      return clipped ? `pointer & keys: ${clipped}` : "pointer & keys";
  }
}

/** Activity entry for the bot's Activity log (mirrors `machineActivity`). */
export const pcActivity = (computerName: string, summary: string, status: string) => ({
  kind: "lead" as const,
  label: `Personal computer (${computerName}) · ${status}`,
  detail: summary,
});

export function pcCommandStatus(reply: PcCommandResultLike): string {
  if (reply.stoppedByPerson) return "stopped by person";
  if (reply.error) return "failed";
  if (reply.timedOut) return "timed out";
  if (reply.exitCode === null) return "stopped";
  return `exit ${reply.exitCode}`;
}

export function pcCommandOutput(reply: PcCommandResultLike, timeoutSec: number) {
  const { stdout, stderr, exitCode, timedOut, truncated, stoppedByPerson, error } = reply;
  const notice = [
    stoppedByPerson && PC_REFUSE.stoppedByPerson,
    !stoppedByPerson && error,
    !stoppedByPerson && timedOut && `Timed out after ${timeoutSec} s.`,
    truncated && `Output truncated to ${Math.round(PC_OUTPUT_BYTES / 1024)} KiB per stream.`,
  ]
    .filter(Boolean)
    .join(" ");
  return {
    stdout: stdout.replaceAll("\0", ""),
    stderr: stderr.replaceAll("\0", ""),
    exitCode,
    timedOut,
    truncated,
    ...(stoppedByPerson ? { stoppedByPerson: true } : {}),
    ...(notice ? { notice: notice.replaceAll("\0", "") } : {}),
  };
}

export function pcFileReadOutput(reply: {
  content: string;
  bytesRead: number;
  totalBytes: number;
  truncated: boolean;
  nextOffset?: number;
}) {
  const notice = reply.truncated
    ? `File output cut at ${reply.bytesRead} of ${reply.totalBytes} bytes.${reply.nextOffset !== undefined ? ` Pass offset: ${reply.nextOffset} to read more.` : ""}`
    : undefined;
  return {
    content: reply.content.replaceAll("\0", ""),
    bytesRead: reply.bytesRead,
    totalBytes: reply.totalBytes,
    truncated: reply.truncated,
    ...(reply.nextOffset !== undefined ? { nextOffset: reply.nextOffset } : {}),
    ...(notice ? { notice } : {}),
  };
}

/** Digest line shown to leads ONLY when the workspace has at least one enabled personal computer. */
export function pcDigestLine(
  computers: readonly { name: string; platform: PersonalComputerPlatform; online: boolean }[],
): string | undefined {
  if (computers.length === 0) return undefined;
  const items = computers.map((c) => `${c.name} (${c.platform === "macos" ? "macOS" : "Linux"}, ${c.online ? "online" : "offline"})`);
  return `Personal computers: ${items.join(", ")} — usable via personal_computer only during a turn answering that computer's owner.`;
}
