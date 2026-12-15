// Set up this Mac for agents (D309): the screen's steps and words, apart from React. One step at a time:
//   code   → the six digits (and the hub's address, only once the Mac didn't find the hub by itself, or the hubs it
//            found to pick from: the code goes to one hub only);
//   confirm → only when joining replaces a node: this Mac's own, or the hub's machine of that name; or, opened again
//            after the hub took the code, whether to join now;
// A window opening asks main where the setup stands (`resume`) and opens on that: the join running, the status of a
// Mac joined already, or what became of a code spent with nothing joined.
//   join   → install the hub's fleetd and join, each step as main reports it;
//   check  → every check a row, read live (setupRows): the node, its link to the hub, each permission with its button,
//            the node's other checks and the Test, each waiting, running, done, needing the person or failed, and one
//            still waiting past STALL_MS says why with one way forward;
//   status → the agents' Mac at work (MacStatus): the window it opens on from then on, with Stop being the agents' Mac.
import { checkLine, checkTitle, paneFor } from "./checks";
import type { MacMenuBarRead } from "../../../shared/macMenuBar";
import type { MacFound, MacHealthRead, MacJoin, MacRedeemOutcome, MacRestartOutcome, MacSetupFailure, MacSetupStatus, MacPane } from "../../../shared/macSetup";

export type State =
  | {
      readonly step: "code";
      readonly code: string;
      readonly hub: string;
      /** The address field shows: the Mac didn't find the hub, or the person asked for it. */
      readonly askHub: boolean;
      readonly busy: boolean;
      readonly failure?: MacSetupFailure | undefined;
      /** The hubs this Mac found, for the person to pick theirs; the code goes to that one only. */
      readonly choices?: ReadonlyArray<string> | undefined;
      /** What became of an earlier setup, as the window opened on it: a code spent with nothing joined. */
      readonly notice?: MacSetupFailure | undefined;
    }
  | {
      readonly step: "confirm";
      readonly found: MacFound;
      /** The node joining replaces; undefined when it replaces none (a window opened again after the trade). */
      readonly replaces: string | undefined;
      /** Opened again after the hub took the code, before the join ran. */
      readonly resumed?: boolean;
    }
  | {
      readonly step: "join";
      readonly found: MacFound;
      readonly join?: MacJoin;
      /** When this join first reported, by the page's clock: checks the node ran before it are an older node's. */
      readonly started?: number;
    }
  | {
      readonly step: "check";
      readonly found: MacFound;
      readonly read?: MacHealthRead;
      /**
       * When the join (or the last restart) started: only a run of every check after it counts, and a node that runs
       * none for a while is told how to restart.
       */
      readonly since: number;
      /** When the node first wrote both grants on: the Test counts only a run of every check after it. */
      readonly grantedAt?: number | undefined;
      /** Opened on a node joined already, from an earlier window: any run of its checks counts, and a restart is
       * offered only once it ran none for a while after `waitFrom`, when the window opened. */
      readonly resumed?: boolean;
      readonly waitFrom?: number;
      readonly restarting: boolean;
      readonly restartFailure?: MacSetupFailure | undefined;
    }
  | { readonly step: "status"; readonly found: MacFound };

export type Event =
  | { readonly type: "code"; readonly value: string }
  | { readonly type: "hub"; readonly value: string }
  | { readonly type: "askHub" }
  | { readonly type: "pick"; readonly hub: string }
  | { readonly type: "resume"; readonly status: MacSetupStatus; readonly at: number }
  | { readonly type: "submit" }
  | { readonly type: "redeemed"; readonly outcome: MacRedeemOutcome }
  | { readonly type: "confirm" }
  | { readonly type: "startOver"; readonly failure?: MacSetupFailure }
  | { readonly type: "join"; readonly join: MacJoin; readonly at: number }
  | { readonly type: "retry" }
  | { readonly type: "health"; readonly read: MacHealthRead }
  | { readonly type: "restart" }
  | { readonly type: "restarted"; readonly outcome: MacRestartOutcome; readonly at: number }
  | { readonly type: "finish" };

export const initial: State = { step: "code", code: "", hub: "", askHub: false, busy: false };

/** What was typed, as up to six digits: anything else is dropped as it is typed or pasted. */
export const digitsOf = (typed: string): string => typed.replace(/\D/gu, "").slice(0, 6);

/** The code as shown while typed: `123 456`. */
export const spaced = (digits: string): string => (digits.length > 3 ? `${digits.slice(0, 3)} ${digits.slice(3)}` : digits);

/** Which node joining replaces: this Mac's own enrolled node, or the hub's machine of that name; undefined for neither. */
export const replaced = (found: MacFound): string | undefined =>
  found.here.kind === "node" ? found.here.machineId : found.existing ? found.machineId : undefined;

export function reduce(state: State, event: Event): State {
  switch (event.type) {
    case "code":
      return state.step === "code" && !state.busy ? { ...state, code: digitsOf(event.value), failure: undefined, notice: undefined } : state;
    case "hub":
      return state.step === "code" && !state.busy ? { ...state, hub: event.value } : state;
    case "askHub":
      return state.step === "code" ? { ...state, askHub: true } : state;
    case "pick":
      // The one hub the code goes to: sent at once when the code is whole.
      return state.step === "code" && !state.busy
        ? { ...state, hub: event.hub, askHub: true, choices: undefined, failure: undefined, busy: state.code.length === 6 }
        : state;
    case "resume": {
      // Only a window that hasn't started: what the person does here wins over what main said.
      if (state.step !== "code" || state.busy || state.code !== "") return state;
      const { status } = event;
      switch (status.kind) {
        case "fresh":
          return state;
        case "traded":
          return { step: "confirm", found: status.found, replaces: replaced(status.found), resumed: true };
        case "joining":
          return { step: "join", found: status.found };
        case "joined":
          return { step: "status", found: status.found };
        case "spent":
          return { ...state, notice: status.failure };
      }
      return state;
    }
    case "submit":
      return state.step === "code" && !state.busy && state.code.length === 6 ? { ...state, busy: true, failure: undefined } : state;
    case "redeemed": {
      if (state.step !== "code") return state;
      const { outcome } = event;
      if (!outcome.ok) {
        const hubFailure = outcome.failure.field === "hub";
        return {
          ...state,
          busy: false,
          failure: outcome.failure,
          choices: outcome.failure.choices,
          askHub: state.askHub || (hubFailure && outcome.failure.choices === undefined),
          hub: hubFailure && state.hub.trim() === "" ? (outcome.failure.hub ?? "") : state.hub,
          // A wrong or spent code is typed again from its first digit.
          code: outcome.failure.field === "code" ? "" : state.code,
        };
      }
      const replaces = replaced(outcome.found);
      return replaces === undefined ? { step: "join", found: outcome.found } : { step: "confirm", found: outcome.found, replaces };
    }
    case "confirm":
      return state.step === "confirm" ? { step: "join", found: state.found } : state;
    case "startOver":
      return { ...initial, ...(event.failure === undefined ? {} : { failure: event.failure }), ...(state.step === "code" ? { hub: state.hub, askHub: state.askHub } : {}) };
    case "join":
      if (state.step !== "join") return state;
      return event.join.state === "done"
        ? { step: "check", found: state.found, since: state.started ?? event.at, restarting: false }
        : { ...state, join: event.join, started: state.started ?? event.at };
    case "retry":
      return state.step === "join" && state.join?.state === "failed" && state.join.retry === true ? { step: "join", found: state.found } : state;
    case "health": {
      if (state.step !== "check") return state;
      // The node stopped as this hub's machine (removed, or refused as one it doesn't know): a new code it is.
      if (event.read.gone) return { step: "code", code: "", hub: "", askHub: false, busy: false, notice: event.read.gone };
      const grants = event.read.health?.checks.filter((c) => (c.id === "accessibility" || c.id === "screen_recording") && c.state === "ok").length ?? 0;
      const grantedAt = grants === 2 ? state.grantedAt ?? event.read.writtenAt ?? undefined : undefined;
      return { ...state, read: event.read, grantedAt };
    }
    case "restart":
      return state.step === "check" && !state.restarting ? { ...state, restarting: true, restartFailure: undefined } : state;
    case "restarted":
      if (state.step !== "check") return state;
      return event.outcome.ok
        ? { ...state, restarting: false, since: event.at, ...(state.waitFrom === undefined ? {} : { waitFrom: event.at }) }
        : { ...state, restarting: false, restartFailure: event.outcome.failure };
    case "finish":
      return state.step === "check" ? { step: "status", found: state.found } : state;
  }
}

export const STEPS = ["Code", "Join", "Mac setup"] as const;
export const FRESH_MS = 90_000;

export function stepOf(state: State): (typeof STEPS)[number] {
  if (state.step === "code" || state.step === "confirm") return "Code";
  return state.step === "join" ? "Join" : "Mac setup";
}
/** A check that has waited this long says why, with one way forward. */
export const STALL_MS = 20_000;
/** The node's run of every check (Xcode's commands among them) may take this long before it says so. */
export const CHECKS_STALL_MS = 90_000;

export type RowState = "waiting" | "running" | "done" | "needs_you" | "failed";

/** The one way forward a row offers: a permission's Allow, the node's restart, a new code, or Xcode's page. */
export type RowAction =
  | { readonly kind: "grant"; readonly pane: "accessibility" | "screen_recording" | "screen_capture" }
  | { readonly kind: "restart" }
  | { readonly kind: "newCode" }
  | { readonly kind: "open"; readonly pane: MacPane };
export interface SetupRow {
  readonly id: string;
  readonly title: string;
  readonly state: RowState;
  /** Where it stands, or what it waits on. */
  readonly line: string;
  readonly action?: RowAction;
}

const PERMISSIONS = [
  { id: "accessibility", title: "Accessibility" },
  { id: "screen_recording", title: "Screen Recording" },
  { id: "screen_capture", title: "Screen capture" },
] as const;

/**
 * Every check of the check step as a row, live from the node's files: the node, its link to the hub, the three
 * permissions (each with its Allow), the node's other checks, and the Test. A row waits on the one before it says so;
 * one running past STALL_MS (the node's whole run, CHECKS_STALL_MS) says why, with its one way forward.
 */
export function setupRows(state: Extract<State, { step: "check" }>, now: number): SetupRow[] {
  const { read } = state;
  const hub = state.found.hubName;
  const from = state.waitFrom ?? state.since;
  const rows: SetupRow[] = [];
  const wrote = (at: number | null | undefined) => at !== null && at !== undefined && at > state.since;
  const link = read?.link ?? null;
  const started = read !== undefined && ((link !== null && (state.resumed === true || link.since > state.since)) || (read.health !== null && wrote(read.writtenAt)));
  const waitsNode = { state: "waiting", line: "Waits for fleetd to start" } as const;

  rows.push(
    started
      ? { id: "node", title: "fleetd", state: "done", line: "Running" }
      : now - from > STALL_MS
        ? { id: "node", title: "fleetd", state: "failed", line: "fleetd hasn't started on this Mac.", action: { kind: "restart" } }
        : { id: "node", title: "fleetd", state: "running", line: "Starting" },
  );

  const linkTitle = `Linked to ${hub}`;
  if (!started) rows.push({ id: "link", title: linkTitle, ...waitsNode });
  // An older node writes no link: whether the hub answers this app stands in, and says so past its limit.
  else if (link === null) {
    rows.push(
      read.hubAnswers
        ? { id: "link", title: linkTitle, state: "done", line: "Linked" }
        : now - from > STALL_MS
          ? { id: "link", title: linkTitle, state: "failed", line: `${hub} isn't answering this Mac.`, action: { kind: "restart" } }
          : { id: "link", title: linkTitle, state: "running", line: `Reaching ${hub}` },
    );
  }
  else if (link.state === "linked") rows.push({ id: "link", title: linkTitle, state: "done", line: "Linked" });
  else if (link.state === "refused") rows.push({ id: "link", title: linkTitle, state: "failed", line: `${hub} refused this Mac: ${link.why ?? "it gave no reason"}`, action: { kind: "newCode" } });
  else if (now - link.since > STALL_MS) rows.push({ id: "link", title: linkTitle, state: "failed", line: `${hub} isn't answering this Mac.`, action: { kind: "restart" } });
  else rows.push({ id: "link", title: linkTitle, state: "running", line: `Reaching ${hub}` });

  const checks = started ? (read.health?.checks ?? []) : [];
  const find = (id: string) => checks.find((c) => c.id === id);
  for (const p of PERMISSIONS) {
    const check = find(p.id);
    // A node from before the screen capture check ran all its checks without it: nothing to wait for.
    if (p.id === "screen_capture" && check === undefined && started && read.checkedAt !== null && find("screen_recording") !== undefined) continue;
    if (!started) rows.push({ id: p.id, title: p.title, ...waitsNode });
    else if (check?.state === "ok") rows.push({ id: p.id, title: p.title, state: "done", line: "Allowed" });
    else if (check?.state === "fail") rows.push({ id: p.id, title: p.title, state: "needs_you", line: checkLine(check), action: { kind: "grant", pane: p.id } });
    else if (p.id === "screen_capture" && find("screen_recording")?.state !== "ok") rows.push({ id: p.id, title: p.title, state: "waiting", line: "Waits for Screen Recording" });
    else rows.push({ id: p.id, title: p.title, state: "running", line: "Checking" });
  }

  // The node's other checks, once it ran them all since this wait began (its first write has the permissions alone).
  const ran = started && read.checkedAt !== null && (state.resumed === true || read.checkedAt > state.since);
  const others = checks.filter((c) => !PERMISSIONS.some((p) => p.id === c.id));
  if (!started) rows.push({ id: "checks", title: "Xcode, simulators and tools", ...waitsNode });
  else if (!ran || others.length === 0) {
    rows.push(
      now - from > CHECKS_STALL_MS
        ? { id: "checks", title: "Xcode, simulators and tools", state: "failed", line: "fleetd's checks are taking a while.", action: { kind: "restart" } }
        : { id: "checks", title: "Xcode, simulators and tools", state: "running", line: "Checking" },
    );
  } else {
    for (const check of others) {
      const pane = paneFor(check);
      const row = { id: check.id, title: checkTitle(check.id), line: checkLine(check) };
      if (pane !== undefined) rows.push({ ...row, state: "needs_you", action: { kind: "open", pane } });
      else if (check.id === "tools" && check.state === "fail") rows.push({ ...row, state: "failed", action: { kind: "restart" } });
      else if (check.state === "fail") rows.push({ ...row, state: "failed", line: check.fix ?? row.line });
      else rows.push({ ...row, state: check.state === "ok" ? "done" : check.state === "warn" ? "waiting" : "running" });
    }
  }
  const fresh = ran && state.grantedAt !== undefined && read.checkedAt > state.grantedAt && now - Math.max(read.checkedAt, read.writtenAt ?? 0) < FRESH_MS;
  if (rows.every((row) => row.state === "done") && !fresh) {
    rows.push(now - (state.grantedAt ?? from) > CHECKS_STALL_MS
      ? { id: "test", title: "Final check", state: "failed", line: "fleetd hasn’t run its checks again.", action: { kind: "restart" } }
      : { id: "test", title: "Final check", state: "running", line: "Checking the new permissions" });
  }
  return rows;
}

/** How often the check step reads the node's checks again. */
export const READ_EVERY_MS = 1000;

/** The status window's line under its title: linked to the hub, or not and why. */
export function statusLine(read: MacMenuBarRead, now: number): { readonly text: string; readonly tone: "ok" | "warn" } {
  const h = read.health;
  const hub = read.found.hubName;
  const running = h.health !== null && now - Math.max(h.checkedAt ?? 0, h.writtenAt ?? 0) < FRESH_MS;
  if (!running) return { text: "Not connected: fleetd isn’t running on this Mac", tone: "warn" };
  const link = h.link ?? null;
  if (link === null) return h.hubAnswers ? { text: `Connected to ${hub}`, tone: "ok" } : { text: `Not connected: ${hub} isn’t answering`, tone: "warn" };
  // Locked, the Mac is linked but agents' windows and clicks stop at its lock screen: said first.
  if (h.health.checks.some((c) => c.id === "screen_lock" && c.state === "fail")) return { text: "Screen locked", tone: "warn" };
  if (link.state === "linked" || now - link.since < STALL_MS) return { text: `Connected to ${hub}`, tone: "ok" };
  return { text: link.state === "refused" ? `Not connected: ${hub} refused this Mac` : `Not connected: ${hub} isn’t answering`, tone: "warn" };
}
