// The labels of an area's jobs, frames, peer paths and keyless routes (fleetd's engine/src/sees.ts), said once for a
// group that shares one, and the viewer of an area's hooks, which have none of their own.
//
// - A job with its bot in its data is `ITS_BOT`. One that finds its bot by an id is the workspace's (`everyBot`): it
//   must find the row first. What it then starts, or puts before a bot or a person, runs as that bot
//   (`viewing(byBot(ref), …)`).
// - A call between two instances is its asker's (`ITS_ASKER`): the viewer comes along with it.
// - A page for whoever isn't signed in, or whose sign-in it reads itself, sees open bots alone (`OPEN_BOTS`), unless the
//   address it is asked at is itself the way in.
import type { ProjectRef } from "fleetd/contracts";
import { type AnyJob, type AnyTool, type Area, bySystem, type Label, type NodeHandler, type PeerHandler, type Route, seeing, type Tx, viewing } from "./area.ts";
import { apart } from "./db.ts";
import { botKey, type Viewer, viewer, viewerText } from "./viewer.ts";

type Tools = NonNullable<Area["tools"]>;

export const ITS_BOT: Label = { sees: "bot" };
export const ITS_ASKER: Label = { sees: "bot" };
export const OPEN_BOTS: Label = { sees: "bot" };
/** The whole workspace's work, and why it must reach every bot. */
export const everyBot = (why: string): Label => ({ sees: "system", why });

/** One person's removal of something every bot may use, or the workspace's own: nothing of it may stay behind in a bot
 * they don't see. Its answer names no bot they don't (`hiddenFrom`). */
export const REMOVED = everyBot("what is removed is gone from every bot, also one its remover doesn't see");

/** Each of these jobs, frames or peer paths, with the label they share. */
export const each = <T extends Record<string, AnyJob | NodeHandler | PeerHandler>>(label: Label, ways: T): T =>
  Object.fromEntries(Object.entries(ways).map(([name, handler]) => [name, seeing(label, handler)])) as unknown as T;

/** An area's tools, with this label on those named: what one person asks for and the workspace does. */
export const labelled = (label: Label, names: readonly (keyof Tools)[], tools: Tools): Tools => ({
  ...tools,
  ...Object.fromEntries(names.map((name) => [name, seeing(label, tools[name] as AnyTool)])),
});

/** These routes, those of them without a key with this label. One that already has its own keeps it. */
export const keyless = (label: Label, routes: readonly Route[]): Route[] => routes.map((route) => (route.auth === "key" || route.auth === "session" || route.sees ? route : ({ ...route, ...label } as Route)));

/** `apart`, for what a caller sets off and doesn't wait for: it goes on seeing what they see. */
export const forCaller = <T>(work: () => T): T => {
  const who = viewer();
  return apart(() => viewing(who, work));
};

/** An area's hook, or work shared by whoever asks for it, done for the whole workspace: whoever set it off isn't who looks. */
export const forAll = <A extends unknown[], R>(why: string, work: (...args: A) => R): ((...args: A) => R) => (...args) => viewing(bySystem(why), () => work(...args));

/**
 * An object every bot's callers share (a computer's connection, the queue of an instance's starts), each of its methods
 * done for the whole workspace. What it does in the end before one bot or person runs as that one. It stays the same
 * object, since others keep what they know of it by it.
 */
export function sharedByAll<T extends object>(why: string, shared: T): T {
  const seesAll = bySystem(why);
  const own = new Set<string>();
  for (let level: object = shared; level !== Object.prototype; level = Object.getPrototypeOf(level) as object) {
    for (const [name, { value }] of Object.entries(Object.getOwnPropertyDescriptors(level)) as [string, { value?: unknown }][]) {
      if (typeof value !== "function" || name === "constructor" || own.has(name)) continue;
      own.add(name);
      const run = (...args: unknown[]) => viewing(seesAll, () => Reflect.apply(value, shared, args) as unknown);
      Object.defineProperty(shared, name, { value: run, writable: true, configurable: true, enumerable: true });
    }
  }
  return shared;
}

/** An area whose hooks (its start, its beat, the events it follows) are the instance's own work for the whole workspace. */
export function hooksForAll(area: Area): Area {
  const why = `the ${area.name} area's own rounds are the workspace's`;
  const own: Partial<Record<"start" | "check" | "beat" | "lease" | "drain" | "events", unknown>> = {};
  for (const hook of ["start", "check", "beat", "lease", "drain", "events"] as const) {
    const work = area[hook] as ((...args: unknown[]) => unknown) | undefined;
    if (work) own[hook] = forAll(why, (...args: unknown[]) => Reflect.apply(work, area, args));
  }
  return Object.keys(own).length ? ({ ...area, ...own } as Area) : area;
}

/**
 * The limited bots `who` doesn't see, of `refs`, by their `botKey`: for work that itself sees them all and names some of
 * them back to whoever asked for it.
 */
export async function hiddenFrom(tx: Tx, who: Viewer | undefined, refs: readonly ProjectRef[]): Promise<Set<string>> {
  if (refs.length === 0) return new Set();
  const [row] = await tx<{ hidden: Record<string, unknown> }[]>`select fleetd_hidden(current_setting('fleetd.team')::uuid, ${viewerText(who)}::text::jsonb)::jsonb as hidden`;
  return new Set(refs.map(botKey).filter((key) => Object.hasOwn(row?.hidden ?? {}, key)));
}
