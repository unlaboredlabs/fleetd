// What work that no person asked for sees of the limited bots: a job, a route without a key, a call from another
// instance, a computer's frame. Each says so where its area declares it, with a label:
//
//   jobs: {
//     "orders.expire": seeing({ sees: "bot" }, expire),
//     "people.forget": seeing({ sees: "system", why: "a removed person's logins go from every bot" }, forget),
//   }
//   routes: [{ method: "POST", path: "/hooks/{automation_id}/{secret}", auth: "team", sees: "bot", handle }]
//
// - `bot`: it works for one bot, and sees what that bot does. The frame reads which from a job's data or a computer's
//   frame, as `projectRef` or `projectId` (`botOf`). Where that isn't in there, the work names it itself once it knows
//   it (`viewing(byBot(ref), …)`), and until then sees open bots alone.
// - `system`: work for the whole workspace, which must reach every bot; `why` says so to whoever reads the code.
// - No label: nobody is named, so it finds no limited bot. The log says so once for each.
//
// What a person, a lead or a connector asks for runs as them and needs no label. One kind of it does: work for the whole
// workspace that one person starts (removing a person, a computer or a provider; deleting a login everywhere) would
// pass over the bots they aren't on. Its tool or route is labelled `system` too, and then answers for all of it, so it
// must not say a limited bot's name back.
//
// A call to another instance carries its asker's viewer along (`viewerHeader`), and runs as them there.
import type { ProjectRef } from "fleetd/contracts";
import type { AnyJob, AnyTool, Caller, NodeHandler, PeerHandler, Route } from "./area.ts";
import { botOf } from "./named.ts";
import { byBot, byKey, bySystem, type Viewer, viewer, viewing } from "./viewer.ts";

export type Label = { readonly sees: "bot" } | { readonly sees: "system"; readonly why: string };

/** `handler` with its label. A function comes back as another one that calls it, so one handler may be declared twice. */
export function seeing<T extends AnyJob | AnyTool | NodeHandler | PeerHandler>(label: Label, handler: T): T & Label {
  if (typeof handler !== "function") return { ...handler, ...label };
  const call = handler as (...args: unknown[]) => unknown;
  return Object.assign((...args: unknown[]) => call(...args), label) as unknown as T & Label;
}

/** The label on a declaration, or undefined. */
export function labelOf(declared: object): Label | undefined {
  const { sees, why } = declared as { sees?: unknown; why?: unknown };
  if (sees === "bot") return { sees };
  return sees === "system" ? { sees, why: String(why) } : undefined;
}

export type Way = "tool" | "job" | "route" | "peer" | "node";
const told = new Set<string>();

/** The viewer of work of a kind that no person asked for: its label's, with the bot it is about, if any is known. */
export function viewerOf(way: Way, name: string, declared: object, bot?: ProjectRef): Viewer | undefined {
  const label = labelOf(declared);
  if (label?.sees === "system") return bySystem(label.why);
  if (label) return bot && byBot(bot);
  if (!told.has(`${way} ${name}`)) {
    told.add(`${way} ${name}`);
    console.info(`viewer: the ${way === "node" ? "computer's frame" : way} ${name} doesn't say what it sees, so it finds no limited bot`);
  }
  return undefined;
}

/** What a key's own request sees, through a tool or a route: as its owner does, unless its label makes it the workspace's. */
export function askedBy(caller: Caller, declared: object | undefined): Viewer {
  const label = declared && labelOf(declared);
  return label?.sees === "system" ? bySystem(label.why) : byKey(caller);
}

export const jobViewer = (kind: string, handler: AnyJob, data: unknown): Viewer | undefined => viewerOf("job", kind, handler, botOf(data));
export const routeViewer = (route: Route, caller: Caller | undefined): Viewer | undefined => (caller ? askedBy(caller, route) : viewerOf("route", routeName(route), route));
export const routeName = (route: Route): string => `${route.method} ${route.host ?? ""}${route.path}`;

/** A computer's frame as its handler takes it, run as its label says: whoever holds the link needs to say nothing. */
export function nodeSeen(tag: string, handler: NodeHandler): NodeHandler {
  return (from, frame, service) => viewing(viewerOf("node", tag, handler, botOf(frame, from.machine)), () => handler(from, frame, service));
}

// ── Between instances ────────────────────────────────────────────────────────────────────────────────────────────

const VIEWER_HEADER = "x-fleetd-viewer";

/** The header that carries who is looking here to another instance; none when nobody is. */
export function viewerHeader(): Record<string, string> {
  const who = viewer();
  return who ? { [VIEWER_HEADER]: encodeURIComponent(JSON.stringify(who)) } : {};
}

/**
 * Who a call from another instance is for: its path's label, else the viewer it carries. Only an instance of the same
 * service reaches the peer server (mutual TLS). One of a release before the header sends none, and is for nobody.
 */
export function peerViewer(path: string, handler: PeerHandler, request: Request): Viewer | undefined {
  const sent = request.headers.get(VIEWER_HEADER);
  if (labelOf(handler)?.sees === "system" || !sent) return viewerOf("peer", path, handler);
  return JSON.parse(decodeURIComponent(sent)) as Viewer;
}
