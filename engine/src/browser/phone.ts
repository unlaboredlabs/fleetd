// A person's own iPhone simulator on the agents' Mac, or on a Mac that runs agents and lends them its simulators (the
// hub's hub/machine_roles/phone.ts): `screen_open` kind ios, ended with `screen_end` or the idle end as any
// person's screen is.
//
// It is a `mac sim start` the service makes itself: sealed to the Mac as an agent's node seals one
// (fleetd/node/mac_tool/protocol), in the name of a thread of the person's screen's own, with the screen's place (a
// sim place with the person on it) in the `mac_call`. The Mac lends it ahead of every agent waiting, within its
// simulator budget, and reports its screen live; the service then hands control to the person. It ends as a sealed
// `mac sim end`.
//
// It goes on in the service's own time, as a PR's build does: `screen_open` answers at once with the person's wait
// row, and the instance that took the call follows the start (a model the Mac has no clone of is a create and a cold
// boot: minutes), always in the Mac's line, asking again every ASK_EVERY while the Mac is full or still booting. An
// instance that stops on the way leaves the row, which goes when it is past its time; the Mac's line forgets the
// person by itself.
import type { BrowserSession, PersonRef, ProjectRef, ScreenSim, SimModel } from "fleetd/contracts";
import { newKey, type Place } from "fleetd/hub/machine_roles/placement";
import { WAIT_MS } from "fleetd/hub/machine_roles/screen_rules";
import { type Done, type Envelope, openAnswer, sealStep, type Step } from "fleetd/node/mac_tool/protocol";
import { ASK_EVERY } from "fleetd/node/mac_tool/queue";
import { ToolError } from "fleetd/shared/errors";
import { CAP_SCREEN_CONTROL, type MacResultFrame } from "fleetd/shared/screens_wire";
import { type Caller, requireRole, type Service, type Tx } from "../area.ts";
import { forEveryBot } from "../hidden.ts";
import { machineBoxKey } from "../link/area.ts";
import { isOwnMac, SEND_WAIT_SEC } from "../machines/mac.ts";
import { simPlace } from "../machines/places.ts";
import { simsOn } from "../machines/roles.ts";
import { can } from "./live.ts";
import { endPlace, isAgentsMac, runners } from "./places.ts";
import { seams } from "./seams.ts";
import { getOn } from "./store.ts";
import { changeControl } from "./tools.ts";

/**
 * How long a person's `sim_start` waits for the Mac: a model it has no warm clone of is created and cold-booted, then
 * settled (a new model's first start may build its helpers).
 */
export const START_WAIT = 300_000;

/**
 * How often a start that waits in the Mac's line asks again, and how often its place's start moves to now while it
 * waits (a sim place with no screen yet is pruned past START_MS, and a wait runs up to WAIT_MS).
 */
const ask = { everyMs: ASK_EVERY, keepMs: 30_000 };

/** The model a person picked from the Mac's `sims`, or why not; none picked: the Mac's plain iPhone. */
export function modelOf(models: SimModel[] | undefined, sim: ScreenSim | undefined): { model?: SimModel; runtime?: string } {
  if (!sim) return {};
  const model = models?.find((m) => m.id === sim.model || m.name === sim.model);
  if (!model) throw new ToolError("invalid", `The Mac has no ${sim.model} simulator.`, "Pick one of the models the Mac lists.");
  if (sim.runtime === undefined) return { model };
  const runtime = model.runtimes.find((r) => r.id === sim.runtime || r.name === sim.runtime);
  if (!runtime) throw new ToolError("invalid", `${model.name} doesn't run ${sim.runtime} on the Mac.`, `Pick one of: ${model.runtimes.map((r) => r.name).join(", ")}.`);
  return { model, runtime: runtime.id };
}

/** The sealed `mac sim` step for a person's screen, and its answer key. */
export function sealFor(macKey: Uint8Array, thread: string, step: Step, now: number): { sealed: string; answerKey: Uint8Array } {
  const answerKey = crypto.getRandomValues(new Uint8Array(32));
  const envelope: Envelope = {
    thread,
    atMs: now,
    nonce: Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex"),
    answerKey: Buffer.from(answerKey).toString("base64"),
    step,
  };
  return { sealed: sealStep(macKey, envelope), answerKey };
}

/** A person's simulator on its way: its place on the Mac, for project `origin`, and its `sim_start`. */
export type SimStart = { mac: string; place: Place; origin: ProjectRef; person: PersonRef; step: Step };

/** Sends one sealed step for a person's simulator to the Mac and opens its answer, waiting up to `waitMs`. */
async function macStep(service: Service, team: string, s: Pick<SimStart, "mac" | "place" | "origin">, step: Step, waitMs = SEND_WAIT_SEC * 1000): Promise<Done> {
  const [boxKey, sims] = await service.db.transaction(team, async (tx) => [await machineBoxKey(tx, s.mac), await simsOn(tx, s.mac)] as const);
  const key = Buffer.from(boxKey ?? "", "base64");
  if (key.length !== 32) throw new ToolError("failed", "The Mac has no key to seal to.", "An admin updates fleetd on the Mac.");
  const { sealed, answerKey } = sealFor(key, s.place.originThread, step, service.clock.now());
  let answer: MacResultFrame;
  try {
    answer = (await seams(service).machines.request(
      team,
      s.mac,
      {
        t: "mac_call",
        id: `mac-${newKey().slice(1, 13)}`,
        caller: { machineId: s.origin.machineId, projectId: s.origin.projectId, threadId: s.place.originThread },
        sealed,
        screen: { hostKey: s.place.key, sessionId: s.place.sessionId! },
        ...sims,
      },
      waitMs,
    )) as unknown as MacResultFrame;
  } catch (e) {
    throw new ToolError("machine_offline", `The Mac did not answer: ${(e as Error).message}.`, "Try again shortly.");
  }
  if (answer.error) throw new ToolError(answer.error.code, answer.error.message, answer.error.fix);
  const opened = answer.sealed === undefined ? undefined : openAnswer(answerKey, answer.sealed);
  if (!opened) throw new ToolError("failed", "The Mac's answer didn't open.");
  const [a] = opened;
  if (a.error) throw new ToolError(a.error.code, a.error.message, a.error.fix);
  if (!a.done) throw new ToolError("failed", "The Mac sent an empty answer.");
  return a.done;
}

/**
 * A person's iPhone on the agents' Mac `machineId` (or a Mac that runs agents) for project `r`, checked and given its
 * place: what `followSim` then starts. A Mac that can't (neither, too old, not ready) or a model it doesn't list is
 * refused here, before anything starts.
 */
export async function prepareSim(tx: Tx, service: Service, caller: Caller, r: ProjectRef, person: PersonRef, machineId: string, sim: ScreenSim | undefined): Promise<SimStart> {
  if (!(await isAgentsMac(tx, machineId)) && !(await isOwnMac(tx, machineId))) {
    throw new ToolError("invalid", `iPhone screens run on the agents' Mac or on a Mac that runs agents, not ${machineId}.`, "Pick one of those: machine_roles lists each Mac's simulators.");
  }
  const mac = machineId;
  requireRole(caller, "read", mac);
  const runner = (await forEveryBot(tx, "a computer's room for screens is every bot's on it", () => runners(tx, service.clock))).find((m) => m.machineId === mac);
  if (!runner?.online) throw new ToolError("failed", "The Mac is offline: it can't start an iPhone now.", "Try again once it is back.");
  if (!(await can(service, tx, mac, CAP_SCREEN_CONTROL))) {
    throw new ToolError("failed", "The Mac runs an older fleetd: it starts no iPhone for a person yet.", "An admin updates fleetd on the Mac.");
  }
  const ios = runner.hosts?.find((h) => h.host === "ios");
  if (!ios?.ready) throw new ToolError("failed", `The Mac can't start an iPhone now: ${ios?.detail ?? "it hasn't said why"}.`, "Try again shortly.");
  const { model, runtime } = modelOf(ios.sims?.models, sim);
  const thread = `screen-${newKey().slice(1)}`;
  const now = service.clock.now();
  const p = await simPlace(tx, mac, r, thread, undefined, now);
  await tx`update session_places set person_id = ${person.personId} where place_id = ${p.key}`;
  const place: Place = { key: p.key, originThread: thread, runner: mac, origin: r, taskId: undefined, hosted: true, sessionId: p.sessionId };
  // Always in the Mac's line: a person's start waits for a free simulator, or the next clone's boot, ahead of agents.
  const step: Step = { step: "sim_start", ...(model ? { device: model.id } : {}), ...(runtime ? { runtime } : {}), wait: true, person: person.name };
  return { mac, place, origin: r, person, step };
}

/** Screen `id`, once the Mac's report of it live is in (a moment after its answer at most). */
async function reported(service: Service, team: string, id: string): Promise<BrowserSession | undefined> {
  for (let i = 0; i < 50; i++) {
    const s = await service.db.transaction(team, (tx) => getOn(tx, id));
    if (s) return s;
    await Bun.sleep(100);
  }
  return undefined;
}

/** The simulator the Mac lent a person's start: theirs to drive once its screen is reported. */
async function handOver(service: Service, team: string, start: SimStart, device: string): Promise<{ session: BrowserSession }> {
  const id = start.place.sessionId!;
  const session = await reported(service, team, id);
  if (!session) throw new ToolError("failed", "The iPhone started, but its screen wasn't reported.", "Look for it in Screens, or try again.");
  try {
    await changeControl(service, team, session, start.mac, "human", "human", `human:${device}`);
  } catch (e) {
    console.warn(`a person's iPhone ${id} started without their control: ${(e as Error).message}`);
  }
  return { session: (await service.db.transaction(team, (tx) => getOn(tx, id))) ?? session };
}

/**
 * A person's start, in the service's own time: sent now, then, while the Mac keeps it in line (full, or booting the
 * next clone), asked again every `ask.everyMs` (keeping its place) until it is theirs, `gone` says the person gave up,
 * or WAIT_MS passed. `queued` hears each place in line; theirs or failed, `done` hears.
 */
export async function followSim(
  service: Service,
  team: string,
  start: SimStart,
  device: string,
  gone: () => Promise<boolean>,
  queued: (q: { place: number; why: string }) => Promise<void>,
  done: (outcome: { session: BrowserSession } | { error: string }) => Promise<void>,
): Promise<void> {
  const until = service.clock.now() + WAIT_MS;
  // Its place is kept from the prune until the Mac reports its screen: the Mac reports it under the place's key.
  const keep = setInterval(() => {
    void service.db
      .transaction(team, (tx) => tx`update session_places p set started_ms = ${service.clock.now()} where place_id = ${start.place.key} and ended_ms is null
        and not exists (select 1 from browser_sessions b where b.session_id = p.session_id)`)
      .catch((e: unknown) => console.warn(`a person's iPhone's place ${start.place.key} wasn't kept while it starts: ${(e as Error).message}`));
  }, ask.keepMs);
  try {
    const giveUp = async () => {
      await macStep(service, team, start, { step: "sim_end" }).catch(() => {});
      await service.db.transaction(team, (tx) => endPlace(tx, start.place.key, service.clock.now()));
    };
    for (let first = true; ; first = false) {
      if (!first) await Bun.sleep(ask.everyMs);
      if (await gone()) return await giveUp();
      if (service.clock.now() > until) throw new ToolError("failed", "No simulator on the agents' Mac freed up in 30 minutes.");
      const answer = await macStep(service, team, start, start.step, START_WAIT);
      // Given up while this ask was out: a simulator the Mac lent it goes back, and isn't handed to the person.
      if (await gone()) return await giveUp();
      if (answer.step === "sim_queued") {
        await queued({ place: answer.place, why: answer.why });
        continue;
      }
      if (answer.step !== "sim_start") throw new ToolError("failed", "The agents' Mac answered with another step's answer.");
      return await done(await handOver(service, team, start, device));
    }
  } catch (e) {
    // A simulator the Mac lent meanwhile (its screen not reported, a step that failed after it) goes back.
    await macStep(service, team, start, { step: "sim_end" }).catch(() => {});
    await service.db.transaction(team, (tx) => endPlace(tx, start.place.key, service.clock.now())).catch(() => {});
    await done({ error: (e as Error).message }).catch(() => {});
  } finally {
    clearInterval(keep);
  }
}

/** Ends a person's iPhone: a sealed `mac sim end` in its thread's name; whether the Mac had it. */
export async function endSim(service: Service, team: string, place: Place): Promise<boolean> {
  const done = await macStep(service, team, { mac: place.runner, place, origin: place.origin }, { step: "sim_end" });
  return done.step === "sim_end";
}

/** Whether the place is a simulator's (a `mac sim start`'s screen). */
export async function isSimPlace(tx: Tx, key: string): Promise<boolean> {
  const [row] = await tx<{ sim: number | null }[]>`select sim from session_places where place_id = ${key}`;
  return Number(row?.sim ?? 0) === 1;
}
