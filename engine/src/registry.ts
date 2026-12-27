// What the areas an instance serves (src/area.ts) answer to, by name, and the route a request takes among them.
import { TOOLS } from "fleetd/tools";
import { type AnyJob, type AnyTool, type AppHandler, type Area, byKey, type Label, type NodeHandler, type Observer, type PeerHandler, type Registry, type Route, viewing } from "./area.ts";
import { labelOf, nodeSeen, routeName, type Way } from "./sees.ts";

function observersOf(areas: readonly Area[]): Map<string, Observer[]> {
  const out = new Map<string, Observer[]>();
  for (const area of areas) for (const tool of area.observe?.tools ?? []) out.set(tool, [...(out.get(tool) ?? []), area.observe as Observer]);
  return out;
}

/** What the frame answers itself, on every team's host: an area's route can't take them. */
export const FRAME_ROUTES = ["GET /healthz", "ANY /mcp"];
/** The names under the base domain the frame keeps: no team's, and no area's host. */
export const FRAME_HOSTS = ["ops"];

/**
 * The areas' declarations by what they answer to. Two areas on one tool, job kind, route, app frame or peer path,
 * or a name that isn't the area's to take, is a mistake of the code: it throws here, at start and in every test.
 */
export function registry(areas: readonly Area[]): Registry {
  const tools = new Map<string, AnyTool>();
  const jobs = new Map<string, AnyJob>();
  const routes: Route[] = [];
  const node = new Map<string, NodeHandler[]>();
  const app = new Map<string, AppHandler>();
  const peer = new Map<string, PeerHandler>();
  const names = new Set<string>();
  const taken = new Set<string>(FRAME_ROUTES);
  const hosts = new Set<string>();
  const once = <T>(map: Map<string, T>, what: string, name: string, area: Area, value: T) => {
    if (map.has(name)) throw new Error(`${what} ${name} is declared twice (${area.name})`);
    map.set(name, value);
  };
  for (const area of areas) {
    if (names.has(area.name)) throw new Error(`two areas are named ${area.name}`);
    names.add(area.name);
    for (const [name, tool] of Object.entries(area.tools ?? {})) {
      if (!(name in TOOLS)) throw new Error(`${area.name}: the hub has no tool ${name}`);
      once(tools, "the tool", name, area, tool as AnyTool);
    }
    for (const [kind, handler] of Object.entries(area.jobs ?? {})) {
      if (!new RegExp(`^${area.name}\\.[a-z_]+$`).test(kind)) throw new Error(`${area.name}: a job kind is <area>.<what>, not ${kind}`);
      once(jobs, "the job kind", kind, area, handler);
    }
    for (const route of area.routes ?? []) {
      const hostless = route.auth === "none" || route.auth === "session";
      if ((route.host === undefined) === hostless) throw new Error(`${area.name}: ${route.path}: auth "none" goes with a host of no team, and only with one (as "session" does)`);
      if ((route.auth === "session") !== (route.session !== undefined)) throw new Error(`${area.name}: ${route.path}: auth "session" goes with \`session\`, and only with it`);
      if (route.path.split("/").slice(0, -1).some((part) => part.endsWith("*}"))) throw new Error(`${area.name}: ${route.path}: only the last part of a path takes the rest`);
      if (route.host !== undefined && FRAME_HOSTS.includes(route.host)) throw new Error(`${area.name}: the host ${route.host} is the frame's`);
      // `ANY` and a method on one path would both match: one route a path.
      const key = `${route.host ?? ""} ${route.path}`;
      if (taken.has(key) || FRAME_ROUTES.some((r) => route.host === undefined && r.endsWith(` ${route.path}`))) throw new Error(`the route ${route.path} is declared twice (${area.name})`);
      taken.add(key);
      if (route.host !== undefined) hosts.add(route.host);
      routes.push(route);
    }
    for (const [tag, handler] of Object.entries(area.node ?? {})) node.set(tag, [...(node.get(tag) ?? []), nodeSeen(tag, handler)]);
    for (const [t, handler] of Object.entries(area.app ?? {})) once(app, "the app frame", t, area, (from, frame, service) => viewing(byKey(from.caller), () => handler(from, frame, service)));
    for (const [path, handler] of Object.entries(area.peer ?? {})) {
      if (!path.startsWith(`/${area.name}/`)) throw new Error(`${area.name}: a peer path is /${area.name}/<what>, not ${path}`);
      once(peer, "the peer path", path, area, handler);
    }
    for (const { name } of area.migrations ?? []) {
      if (!new RegExp(`^\\d{12}_${area.name}_[a-z0-9_]+$`).test(name)) throw new Error(`${area.name}: a migration is <UTC yyyymmddhhmm>_${area.name}_<what>, not ${name}`);
    }
  }
  return {
    areas,
    tools,
    guards: areas.flatMap((area) => (area.guard ? [area.guard] : [])),
    observers: observersOf(areas),
    admits: areas.flatMap((area) => (area.admit ? [area.admit] : [])),
    jobs,
    routes,
    node,
    app,
    peer,
    sends: new Set(areas.flatMap((area) => area.sends ?? [])),
    loops: new Set(areas.flatMap((area) => area.loops ?? [])),
    hosts,
  };
}

/**
 * Every declared way in that may carry a label (src/sees.ts), with the one it has: what a test reads to list what sees
 * every bot, and why, and what hasn't said yet. A computer's frame that two areas take is there twice.
 */
export function labelled(registry: Registry): ({ way: Way; name: string; area: string } & (Label | { sees?: undefined }))[] {
  return registry.areas.flatMap((area) => {
    const row = (way: Way, name: string, declared: object) => ({ way, name, area: area.name, ...labelOf(declared) });
    const rows = (way: Way, of: object | undefined) => Object.entries(of ?? {}).map(([name, declared]) => row(way, name, declared as object));
    return [...rows("tool", area.tools), ...rows("job", area.jobs), ...(area.routes ?? []).map((route) => row("route", routeName(route), route)), ...rows("peer", area.peer), ...rows("node", area.node)];
  });
}

/**
 * The route that answers `method path` on `host` (a route's own host, or any team's), and what its `{name}` parts
 * hold. A last part `{name*}` takes the rest of the path, slashes and all (the web app's pages): a route that names
 * each part wins over it. HEAD is answered by the GET route, as HTTP has it (Bun sends its headers, not its body), so
 * an uptime monitor or a link check sees what a browser gets.
 */
export function routeFor(registry: Registry, host: string, method: string, path: string): { route: Route; params: Record<string, string> } | undefined {
  const parts = path.split("/");
  const wants = method === "HEAD" ? "GET" : method;
  let rest: { route: Route; params: Record<string, string> } | undefined;
  for (const route of registry.routes) {
    if (route.method !== "ANY" && route.method !== wants) continue;
    if (registry.hosts.has(host) ? route.host !== host : route.host !== undefined) continue;
    const wanted = route.path.split("/");
    const tail = wanted.at(-1)?.match(/^\{(\w+)\*\}$/)?.[1];
    if (tail !== undefined ? parts.length < wanted.length : wanted.length !== parts.length) continue;
    const params: Record<string, string> = {};
    const fits = wanted.every((want, i) => {
      const part = parts[i] as string;
      if (tail !== undefined && i === wanted.length - 1) {
        params[tail] = parts.slice(i).join("/");
        return true;
      }
      const name = want.match(/^\{(\w+)\}$/)?.[1];
      if (name === undefined) return want === part;
      if (part === "") return false;
      params[name] = part;
      return true;
    });
    if (fits && tail === undefined) return { route, params };
    if (fits) rest ??= { route, params };
  }
  return rest;
}
