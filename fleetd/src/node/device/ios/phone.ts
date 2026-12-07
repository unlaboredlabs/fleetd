// The real iPhone plugged into a Mac that lends to agents (`mac phone start`, `mac phone end`): off until an admin
// turns it on for that Mac (Settings › Workspace › Machines › the Mac, machine_roles_set `phone`), then lent to one
// holder at a time, as the Mac's simulators are, but always the same phone: no fresh copy between agents.
//
// The line: a person's "I'm using it" (the Phone tab's, hub/machine_roles/phone_lend.ts) goes ahead of every agent;
// agents then get it in the order they asked (node/mac_tool/queue.ts). A lend ends at `mac phone end`, when the
// agent's task ends (host.ts `ended`), or after PHONE_IDLE without a step of the agent's; then the next in line has it.
//
// While an agent holds it, the agent's jobs on the Mac get a wrapper of agent-device of their own (`env`), first on
// their PATH, that names the phone and signs agent-device's XCTest runner with the signing team Xcode has: outside a
// lend agent-device sees only the simulators. While the phone is unplugged or locked the wrapper fails at once with
// a plain line, rather than agent-device's own wait and error.
//
// The Mac reads what it sees of the phone every CHECK_EVERY while the switch is on (devicectl.ts): plugged in and
// trusted, Developer Mode, a signing team, the runner built. Those make the setup checklist the machine page shows
// (`report`, sent with the node's heartbeat), each step with its fix in a plain line.
//
// Each lend is a screen of the agent's (sim_screen.ts), which the hub made for the step that lent it and marks as the
// phone's: the Phone tab shows it live (a smooth stream of its screen while it is on its cable, phone_live.ts, and
// screenshots through the holder's agent-device over Wi-Fi), it is taken over and recorded as a simulator's screen is,
// and it ends with the lend. The stream needs macOS's Camera permission (macOS counts the phone's screen as a camera):
// the checklist's last step, which never holds a lend back.
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ToolError } from "../../../shared/errors.ts";
import type { PhoneCheck, PhoneConnection } from "../../../shared/contracts.ts";
import type { PhoneReport } from "../../../shared/node_link.ts";
import type { SimScreen as SimScreenKey } from "../../../shared/screens_wire.ts";
import { writeAtomic } from "../../secrets/files.ts";
import { Queue } from "../../mac_tool/queue.ts";
import { agentEnv, binDir as androidBin, controlPath, entry, PAUSED, release, sessionDir, VERSION } from "../agent_device.ts";
import { locked as readLocked, type Run, run as runDefault, seenPhones, type SeenPhone, signingTeams, type Team, xcodePrefs } from "./devicectl.ts";
import { type CameraAccess, cameraCheck, phoneLive, type PhoneSeen } from "./phone_live.ts";
import { runCommand, type Runner } from "./screen.ts";
import type { SimScreens, SimTools } from "./sim_screen.ts";
import { iosDir, writeDevice } from "./wrapper.ts";

/** A lend nobody sent a step for this long ends: there is only one phone. */
export const PHONE_IDLE = 10 * 60_000;
/** A person's "I'm using it" with nobody else's step in it ends after this long, so a forgotten one frees the phone. */
export const PERSON_HOLD = 30 * 60_000;
/** How often the Mac reads what it sees of the phone while the switch is on. */
export const CHECK_EVERY = 15_000;

/** What an agent's lend goes by in agent-device's sessions: its own home and daemon, beside its simulator's. */
export const phoneKey = (agent: string) => `phone-${agent}`;
export const phoneDir = (home: string) => join(iosDir(home), "phone");
/** The directory first on a holder's PATH: it holds only the phone's `agent-device` wrapper. */
export const phoneBin = (home: string) => join(phoneDir(home), "bin");
/** Where agent-device builds its runner for the phone, once, and keeps it for every agent after. */
export const phoneRunner = (home: string) => join(phoneDir(home), "runner");
/** While the phone can't be used (unplugged, locked), the line its wrapper says and fails with. */
export const notReadyPath = (home: string) => join(phoneDir(home), "not-ready");

/** The runner's bundle id: one of this Mac's signing team's own, so a free account (whose ids must be unique) works. */
export const runnerBundle = (team: string) => `dev.fleetd.agentdevice.${team.toLowerCase()}`;

const quote = (p: string) => p.replaceAll("'", "'\\''");

/**
 * The phone's agent-device: refuses while a person has control of the holder's screen (as the simulators' wrapper),
 * fails with the Mac's line while the phone is unplugged or locked, and otherwise runs agent-device on the phone with
 * its runner built in phoneRunner and signed by `team`. No simulator set: on a real phone agent-device reads none.
 */
export function phoneWrapperScript(entryPath: string, home: string, team: string | undefined): string {
  const signing = team
    ? `AGENT_DEVICE_IOS_TEAM_ID='${quote(team)}'\nAGENT_DEVICE_IOS_BUNDLE_ID='${quote(runnerBundle(team))}'\nexport AGENT_DEVICE_IOS_TEAM_ID AGENT_DEVICE_IOS_BUNDLE_ID\n`
    : "echo 'agent-device: no Apple account is signed in to Xcode on the Mac, so the iPhone'\"'\"'s test runner cannot be signed. Tell your lead: a person signs in at Xcode › Settings › Accounts on the Mac.' >&2\nexit 69\n";
  return (
    "#!/bin/sh\n" +
    `# fleetd's: agent-device ${VERSION}, pointed at the iPhone plugged into this Mac while this agent holds it.\n` +
    'if [ -n "$FLEETD_DEVICE_CONTROL" ] && [ -e "$FLEETD_DEVICE_CONTROL" ]; then\n' +
    `  echo '${quote(PAUSED)}' >&2\n  exit 75\nfi\n` +
    'if [ -n "$FLEETD_PHONE_NOT_READY" ] && [ -s "$FLEETD_PHONE_NOT_READY" ]; then\n  cat "$FLEETD_PHONE_NOT_READY" >&2\n  exit 69\nfi\n' +
    signing +
    `AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH='${quote(phoneRunner(home))}'\n` +
    "AGENT_DEVICE_IOS_RUNNER_DETACH=0\n" +
    "AGENT_DEVICE_NO_UPDATE_NOTIFIER=1\n" +
    "export AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH AGENT_DEVICE_IOS_RUNNER_DETACH AGENT_DEVICE_NO_UPDATE_NOTIFIER\n" +
    `exec node '${quote(entryPath)}' "$@"\n`
  );
}

/** Whether agent-device built its runner for a real iPhone in `dir`: an `.xctestrun` for iphoneos. */
export function runnerBuilt(dir: string): boolean {
  const dirs = [dir];
  for (let d = dirs.pop(), n = 0; d !== undefined && n < 2000; d = dirs.pop(), n++) {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      continue;
    }
    for (const name of names) {
      const path = join(d, name);
      const lower = name.toLowerCase();
      if (lower.endsWith(".xctestrun") && lower.includes("iphoneos")) return true;
      try {
        if (statSync(path).isDirectory()) dirs.push(path);
      } catch {}
    }
  }
  return false;
}

/** What the Mac saw at its last look. */
export type Seen = { phone?: SeenPhone; locked?: boolean; teams: Team[]; runner: boolean; camera?: CameraAccess; atMs: number; lastSeenMs?: number };

/** The setup checklist from what the Mac sees, each step with its fix. Only the first three stop a lend; the Camera
 * permission's (phone_live.ts) only makes the live view smooth. */
export function checksOf(seen: Seen): PhoneCheck[] {
  const camera = cameraCheck(seen.camera);
  const p = seen.phone;
  const team = seen.teams[0];
  const how = p?.connection === "usb" ? "by cable" : p?.connection === "wifi" ? "over Wi-Fi" : "not connected now";
  return [
    {
      id: "trusted",
      ok: p !== undefined && p.paired,
      label: "iPhone plugged in and trusted",
      ...(p ? { detail: [p.name, p.model, p.os ? `iOS ${p.os}` : undefined, how].filter(Boolean).join(", ") } : {}),
      ...(p === undefined
        ? { fix: "Plug the iPhone into this Mac with a cable and unlock it. If the Mac asks whether to allow the accessory, allow it." }
        : !p.paired
          ? { fix: "On the iPhone, tap Trust when it asks about this Mac, then enter its passcode. No question shown: unplug it and plug it in again." }
          : {}),
    },
    {
      id: "developer_mode",
      ok: p?.developerMode === true,
      label: "Developer Mode on",
      ...(p?.developerMode === true
        ? {}
        : { fix: "On the iPhone: Settings › Privacy & Security › Developer Mode, turn it on, restart the iPhone and confirm. The option shows once the iPhone trusts this Mac." }),
    },
    {
      id: "signing",
      ok: team !== undefined,
      label: "Signing team found in Xcode",
      ...(team ? { detail: team.free ? `${team.name} (a free account: its signing lasts 7 days, then renews by itself)` : team.name } : {}),
      ...(team === undefined
        ? { fix: "On this Mac, open Xcode › Settings › Accounts and sign in with an Apple account: your team's, or a free one." }
        : team.free
          ? { fix: "With a free account, trust the developer once on the iPhone after the first agent's use: Settings › General › VPN & Device Management." }
          : {}),
    },
    {
      id: "runner",
      ok: seen.runner,
      label: "Test runner built",
      ...(seen.runner ? {} : { fix: "Nothing to do: the first agent that borrows the iPhone builds it, which takes a few minutes." }),
    },
    ...(camera ? [camera] : []),
  ];
}

/** Why the phone can't be lent now, with its fix; undefined: it can. `blocking`: setup is missing, waiting won't help. */
export function problemOf(seen: Seen, clock: (ms: number) => string = hhmm): { message: string; fix: string; blocking: boolean } | undefined {
  const p = seen.phone;
  if (!p) return { message: "No iPhone is plugged into the Mac.", fix: "do without it and say so; a person plugs one in and finishes its setup on the Mac's machine page", blocking: true };
  for (const c of checksOf(seen).slice(0, 3)) {
    if (!c.ok) return { message: `The iPhone isn't set up yet: ${c.label.toLowerCase()} is missing.`, fix: `do without it and tell your lead: ${c.fix ?? ""}`, blocking: true };
  }
  if (p.connection === "none") {
    const last = seen.lastSeenMs !== undefined ? ` (last seen ${clock(seen.lastSeenMs)})` : "";
    return { message: `The iPhone was unplugged from the Mac${last}.`, fix: "a person plugs it in again; carry on without it meanwhile", blocking: false };
  }
  if (seen.locked === true) return { message: "The iPhone is locked.", fix: "a person unlocks it; carry on without it meanwhile", blocking: false };
  return undefined;
}

const hhmm = (ms: number) => `${new Date(ms).toISOString().slice(11, 16)} UTC`;

/** Who holds the phone. `person`: a person's "I'm using it", their name; it has no screen and no agent-device. */
type Holder = { agent: string; project: string; machine?: string; person?: string; app?: string; sinceMs: number; used: number; udid: string; device: string };
type Started = { step: "phone_start"; udid: string; device: string; app?: string };
type Queued = { step: "phone_queued"; place: number; why: string };

export class MacPhone {
  /** The switch on the Mac's machine page, as the hub last said it. */
  on = false;
  holder: Holder | undefined;
  /** The agents waiting, in the order they asked, and each one's project. */
  readonly queue = new Queue();
  private readonly projects = new Map<string, { project: string; machine?: string }>();
  /** The people waiting ("I'm using it" while another person had it), first first: ahead of every agent, never pruned. */
  people: { key: string; name: string; project: string }[] = [];
  /** The lends' screens, where the Mac shows them (its link to the hub). */
  screens: SimScreens | undefined;
  seen: Seen = { teams: [], runner: false, atMs: 0 };
  private looking: Promise<Seen> | undefined;
  private wrote: string | undefined;

  constructor(
    readonly home: string,
    private readonly exec: Run = runDefault,
    private readonly clock: () => number = Date.now,
    /** Xcode's settings, for the user the node runs as. */
    private readonly prefs: string = xcodePrefs(homedir()),
  ) {}

  /** Whether macOS lets the phone's screen be captured (phone_live.ts cameraReader); undefined: it can't be read here. */
  camera: () => Promise<CameraAccess | undefined> = async () => undefined;

  /** What the Mac is called in what agents read. */
  called = "The Mac";

  /** Reads what the Mac sees of the phone now (one look at a time), and writes the wrapper and the not-ready line. */
  look(): Promise<Seen> {
    this.looking ??= (async () => {
      const phones = await seenPhones(this.exec);
      const phone = phones.find((p) => p.udid === this.holder?.udid) ?? phones[0];
      const lockedNow = phone && phone.connection !== "none" && phone.paired ? await readLocked(phone, this.exec) : undefined;
      const teams = await signingTeams(this.prefs, this.exec);
      // Read at every look (it never prompts): turned off in System Settings meanwhile, the step says so with its fix.
      const camera = await this.camera().catch(() => undefined);
      const allowed = camera === "authorized" && this.seen.camera !== "authorized";
      const now = this.clock();
      const lastSeenMs = phone && phone.connection !== "none" ? now : this.seen.lastSeenMs;
      this.seen = {
        ...(phone ? { phone } : {}),
        ...(lockedNow !== undefined ? { locked: lockedNow } : {}),
        teams,
        runner: runnerBuilt(phoneRunner(this.home)),
        ...(camera !== undefined ? { camera } : {}),
        atMs: now,
        ...(lastSeenMs !== undefined ? { lastSeenMs } : {}),
      };
      this.writeState();
      // Back on its cable, the holder's screen streams again (after its wait, where the stream failed before; at once
      // where the Camera permission was just allowed, which is what it failed for).
      const h = this.holder;
      if (h && h.person === undefined && phone?.udid === h.udid && phone.connection === "usb") this.screens?.of(h.agent)?.liveAgain(allowed);
      return this.seen;
    })().finally(() => (this.looking = undefined));
    return this.looking;
  }

  /** The wrapper for the team Xcode has now, and the line it fails with while the phone can't be used. */
  private writeState(): void {
    try {
      mkdirSync(phoneBin(this.home), { recursive: true });
      const script = phoneWrapperScript(entry(this.home), this.home, this.seen.teams[0]?.id);
      if (this.wrote !== script) {
        writeAtomic(join(phoneBin(this.home), "agent-device"), script);
        chmodSync(join(phoneBin(this.home), "agent-device"), 0o755);
        this.wrote = script;
      }
      const problem = problemOf(this.seen);
      if (problem && !problem.blocking) writeFileSync(notReadyPath(this.home), `agent-device: ${problem.message} ${problem.fix[0]!.toUpperCase()}${problem.fix.slice(1)}.\n`);
      else rmSync(notReadyPath(this.home), { force: true });
    } catch (e) {
      console.warn(`${new Date().toISOString()} WARN the iPhone's agent-device wrapper was not written {"error":${JSON.stringify(String(e))}}`);
    }
  }

  /** The switch turned on or off: off ends any lend at once and empties the line. */
  setOn(on: boolean): void {
    if (this.on === on) return;
    this.on = on;
    if (on) {
      void this.look();
      return;
    }
    if (this.holder) this.end(this.holder.agent, "the iPhone was turned off for agents on the Mac's machine page");
    this.people = [];
    for (const a of this.queue.names(this.clock())) this.queue.leave(a);
  }

  /**
   * The agent's lend of the phone: its own again while it holds it, else the phone when nobody holds it and nobody is
   * ahead (people first, then agents as they asked); with `wait` a place in line, else why not. `screen`: the screen
   * the hub made for this step, which the lend shows as.
   */
  async start(agent: { name: string; project: string; machine?: string }, app?: string, wait = false, screen?: SimScreenKey): Promise<Started | Queued> {
    if (!this.on) {
      this.queue.leave(agent.name);
      throw new ToolError(
        "forbidden",
        `${this.called} doesn't lend its iPhone: agents may use it only once an admin turns that on.`,
        "do without a real iPhone and say so; an admin turns it on in Settings › Workspace › Machines › the Mac",
      );
    }
    const now = this.clock();
    if (this.holder?.agent === agent.name) {
      this.queue.leave(agent.name);
      this.holder.used = now;
      if (app !== undefined) this.holder.app = app;
      return started(this.holder);
    }
    const seen = now - this.seen.atMs > CHECK_EVERY ? await this.look() : this.seen;
    const problem = problemOf(seen);
    if (problem && (problem.blocking || !wait)) {
      this.queue.leave(agent.name);
      throw new ToolError("failed", problem.message, problem.fix);
    }
    this.projects.set(agent.name, { project: agent.project, ...(agent.machine ? { machine: agent.machine } : {}) });
    const turn = this.queue.turn(agent.name, wait, this.holder || this.people.length > 0 ? 1 : 0, 1, now);
    if (!turn.now || problem) {
      const ahead = this.people.length;
      const place = (turn.now ? 1 : turn.place) + ahead;
      const why = problem
        ? problem.message.replace(/\.$/, "").toLowerCase()
        : this.holder?.person !== undefined
          ? `${this.holder.person} is using the iPhone`
          : this.holder
            ? "another agent holds the iPhone"
            : ahead > 0
              ? "a person is next for the iPhone"
              : "the agents ahead of you get it first";
      if (!wait) throw new ToolError("failed", `The iPhone isn't free: ${why}.`, "mac phone start without --no-wait waits its turn, or carry on without it");
      return { step: "phone_queued", place, why };
    }
    this.queue.leave(agent.name);
    this.projects.delete(agent.name);
    const phone = seen.phone!;
    const key = phoneKey(agent.name);
    try {
      writeDevice(sessionDir(this.home, key), phone.udid);
      rmSync(controlPath(this.home, key), { force: true });
    } catch (e) {
      throw new ToolError("failed", `agent-device wasn't pointed at the iPhone: ${(e as Error).message}`);
    }
    const device = [phone.model ?? "iPhone", phone.os ? `on iOS ${phone.os}` : undefined].filter(Boolean).join(" ");
    this.holder = { agent: agent.name, project: agent.project, ...(agent.machine ? { machine: agent.machine } : {}), ...(app !== undefined ? { app } : {}), sinceMs: now, used: now, udid: phone.udid, device };
    if (screen) {
      this.screens?.open({ screen, agent: agent.name, udid: phone.udid, device, scale: 3, runner: this.runner(agent.name, phone.udid), controlFile: controlPath(this.home, key) });
    }
    return started(this.holder);
  }

  /**
   * A person's "I'm using it" (`key` names them, `name` as people read it): with nobody holding the phone it is theirs,
   * ahead of every agent waiting; while an agent holds it, they take its screen over (the agent's agent-device waits);
   * while another person has it, they are next. What happened, in a line.
   */
  use(key: string, name: string, project: string): string {
    if (!this.on) throw new ToolError("invalid", "Agents' use of this iPhone is turned off.", "turn it on on the Mac's machine page");
    const now = this.clock();
    const h = this.holder;
    if (!h) {
      this.holder = { agent: key, project, person: name, sinceMs: now, used: now, udid: this.seen.phone?.udid ?? "", device: this.seen.phone?.model ?? "iPhone" };
      return "The iPhone is yours: agents wait until you hand it back.";
    }
    if (h.agent === key) return "You have the iPhone already.";
    if (h.person === undefined) {
      const screen = this.screens?.of(h.agent);
      if (screen) {
        screen.setControl("human", name);
        h.used = now;
        return "You have the iPhone: its agent waits until you hand it back.";
      }
    }
    if (!this.people.some((p) => p.key === key)) this.people.push({ key, name, project });
    return "You are next for the iPhone, ahead of every agent.";
  }

  /** A person hands the phone back: their own hold ends, a screen they took over goes back to its agent, a place in
   * line goes. Whether there was anything to hand back. */
  handBack(key: string, name: string): boolean {
    const before = this.people.length;
    this.people = this.people.filter((p) => p.key !== key);
    const h = this.holder;
    if (h?.agent === key) {
      this.end(key);
      return true;
    }
    const screen = h && h.person === undefined ? this.screens?.of(h.agent) : undefined;
    if (screen && screen.control() === "human") {
      screen.setControl("agent", name);
      return true;
    }
    return this.people.length !== before;
  }

  /**
   * The holder's lend ends (`mac phone end`, its task's end, its idle end, a person's End): its agent-device daemon
   * stops and its screen closes; the next person waiting has the phone at once. Waiting, it leaves the line.
   * Whether it held the phone. `note`: why it ended, on its screen's recording.
   */
  end(agent: string, note?: string): boolean {
    this.queue.leave(agent);
    this.projects.delete(agent);
    this.people = this.people.filter((p) => p.key !== agent);
    const h = this.holder;
    if (h?.agent !== agent) return false;
    this.holder = undefined;
    if (h.person === undefined) {
      release(this.home, phoneKey(agent));
      void this.screens?.close(agent, note);
    }
    const next = this.people.shift();
    if (next) {
      const now = this.clock();
      this.holder = { agent: next.key, project: next.project, person: next.name, sinceMs: now, used: now, udid: h.udid, device: h.device };
    }
    return true;
  }

  /** A step of the agent's, or a person's use of its screen: its lend isn't idle. */
  touch(agent: string): void {
    if (this.holder?.agent === agent) this.holder.used = this.clock();
  }

  /** Ends a lend idle for `idle` (a screen a person has control of is never idle), and a person's hold past PERSON_HOLD. */
  endIdle(idle = PHONE_IDLE, now = this.clock()): string | undefined {
    const h = this.holder;
    if (!h) return undefined;
    if (h.person !== undefined) {
      if (now - h.used < PERSON_HOLD) return undefined;
      this.end(h.agent);
      return h.agent;
    }
    if (this.screens?.of(h.agent)?.control() === "human") {
      h.used = now;
      return undefined;
    }
    if (now - h.used < idle) return undefined;
    this.end(h.agent, `the lend ended after ${Math.round(idle / 60_000)} minutes without a step`);
    return h.agent;
  }

  /** What points a job's agent-device at the phone while the agent holds it: the phone's wrapper first on PATH, its own
   * agent-device home, and the phone's udid for xcodebuild (`-destination "id=$FLEETD_MAC_PHONE"`). */
  env(agent: string, path?: string): [string, string][] | undefined {
    const h = this.holder;
    if (!h || h.agent !== agent || h.person !== undefined) return undefined;
    const android = androidBin(this.home);
    const bin = phoneBin(this.home);
    const env = agentEnv(this.home, phoneKey(agent), path).map(([k, v]): [string, string] => (k === "PATH" && v.startsWith(android) ? [k, `${bin}${v.slice(android.length)}`] : [k, v]));
    return [...env, ["FLEETD_PHONE_NOT_READY", notReadyPath(this.home)], ["FLEETD_MAC_PHONE", h.udid]];
  }

  /** How a person's commands and the live view's screenshots run on the holder's phone: its wrapper, in its own home. */
  runner(agent: string, udid: string): Runner {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    for (const [k, v] of this.env(agent, process.env.PATH) ?? agentEnv(this.home, phoneKey(agent), process.env.PATH)) env[k] = v;
    delete env.FLEETD_DEVICE_CONTROL;
    return { wrapper: join(phoneBin(this.home), "agent-device"), env, udid };
  }

  /** The phone as the hub shows it: what the Mac sees, the checklist, who holds it and the line. */
  report(): PhoneReport {
    const s = this.seen;
    const problem = problemOf(s);
    const h = this.holder;
    const screen = h && h.person === undefined ? this.screens?.of(h.agent) : undefined;
    return {
      ...(s.phone ? { phone: { name: s.phone.name, udid: s.phone.udid, ...(s.phone.model ? { model: s.phone.model } : {}), ...(s.phone.os ? { os: s.phone.os } : {}) } } : {}),
      connection: (s.phone?.connection ?? "none") as PhoneConnection,
      ...(s.locked !== undefined ? { locked: s.locked } : {}),
      ...(s.lastSeenMs !== undefined ? { lastSeen: new Date(s.lastSeenMs).toISOString() } : {}),
      ...(problem ? { problem: problem.message } : {}),
      checks: checksOf(s),
      ...(h
        ? {
            holder: {
              agent: h.agent,
              projectId: h.project,
              ...(h.machine !== undefined ? { machineId: h.machine } : {}),
              since: new Date(h.sinceMs).toISOString(),
              ...(h.person !== undefined ? { person: h.person } : {}),
              ...(h.app !== undefined ? { app: h.app } : {}),
              ...(screen ? { sessionId: screen.id, ...(screen.control() === "human" ? { paused: true } : {}) } : {}),
            },
          }
        : {}),
      line: [...this.people.map((p) => ({ agent: p.key, projectId: p.project, person: p.name })), ...this.queue.names(this.clock()).map((agent) => {
          const p = this.projects.get(agent);
          return { agent, ...(p ? { projectId: p.project, ...(p.machine ? { machineId: p.machine } : {}) } : {}) };
        }),
      ],
    };
  }

  /** The phone as its stream is told it: by cable or not, as the Mac last saw it, and its name; undefined: not seen. */
  cable(udid: string): PhoneSeen | undefined {
    const p = this.seen.phone;
    return p?.udid === udid ? { udid, name: p.name, usb: p.connection === "usb" } : undefined;
  }

  /** The node stops: a lend ends with it (the phone's runner and daemon go with the node's sessions' state). */
  async shutdown(): Promise<void> {
    if (this.holder) this.end(this.holder.agent, "the Mac's fleetd node stopped");
    await this.screens?.shutdown();
  }
}

const started = (h: Holder): Started => ({ step: "phone_start", udid: h.udid, device: h.device, ...(h.app !== undefined ? { app: h.app } : {}) });

/**
 * What a lend's screen does to the phone: a screenshot through the holder's agent-device (the live view over Wi-Fi,
 * and a person's input through its commands), and with `frames` (where fleetd-frames is built: a Mac) the stream of
 * its screen while it is on its cable, which never takes input itself: a person's goes through agent-device at once.
 */
export function phoneTools(phone: MacPhone, shots: string, frames?: string): SimTools {
  return {
    ...(frames !== undefined ? { live: phoneLive(frames, (udid) => phone.cable(udid)) } : {}),
    noDirect: true,
    async shoot(udid) {
      const h = phone.holder;
      if (!h || h.udid !== udid || h.person !== undefined) throw new Error("nobody holds the iPhone");
      mkdirSync(shots, { recursive: true });
      const to = join(shots, `phone-${process.pid}.png`);
      rmSync(to, { force: true });
      const ran = await runCommand(phone.runner(h.agent, udid), ["screenshot", to]);
      if (!ran.ok || !existsSync(to)) throw new Error(ran.said || "agent-device took no screenshot of the iPhone");
      return new Uint8Array(await Bun.file(to).arrayBuffer());
    },
  };
}
