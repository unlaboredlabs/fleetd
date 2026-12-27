// What a workspace's previews may take of an instance, counted per instance in memory: requests a minute, connections
// to its machines at once, and bytes an hour each way; a request's body is capped by the proxy. Previews land on any
// host, so each bound is on what one workspace takes of one host, not of them all. Past one, a request is answered 429
// with when to try again. The setup may answer other bounds (src/plugs.ts `previewCaps`). And whose previews are turned off (src/plugs.ts `previewsOff`), read at every beat: every
// workspace's, or one's, off at once, their open connections closed.
import type { Duplex } from "node:stream";
import { perInstance, type Service } from "../area.ts";
import { type PreviewCaps, previewCaps, previewsOff } from "../plugs.ts";

export const LIMITS = {
  /** A dev server's page is hundreds of module requests: a few page loads a minute, and more. */
  requestsPerMinute: 3000,
  /** Connections to the workspace's machines at once, WebSockets among them. */
  connections: 64,
  /** Bytes an hour, both ways together. */
  bytesPerHour: 2 * 1024 ** 3,
  /** One request's body. */
  requestBytes: 50 * 1024 ** 2,
  /** A connection with nothing through it this long is closed. */
  idleMs: 10 * 60_000,
};

/** The bounds that hold now: `previewCaps`' answer, and the usual one for each it leaves out or answers with anything but a number above 0. */
export function caps(): PreviewCaps {
  const { requestsPerMinute, connections, bytesPerHour, requestBytes } = LIMITS;
  const usual: PreviewCaps = { requestsPerMinute, connections, bytesPerHour, requestBytes };
  let given: Partial<Record<keyof PreviewCaps, unknown>> | undefined;
  try {
    given = previewCaps({ ...usual });
  } catch (error) {
    console.error(`previews: the usual caps hold, as asking for others failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const cap = (name: keyof PreviewCaps): number => {
    const own = given?.[name];
    return typeof own === "number" && own > 0 ? own : usual[name];
  };
  return { requestsPerMinute: cap("requestsPerMinute"), connections: cap("connections"), bytesPerHour: cap("bytesPerHour"), requestBytes: cap("requestBytes") };
}

/** What `previewsOff` holds when every workspace's previews are off. */
export const ALL = "all";

type Team = { minute: number; requests: number; hour: number; bytes: number; open: Set<Duplex> };

export class Previews {
  readonly teams = new Map<string, Team>();
  /** Scopes off: ALL, or teams' ids. */
  off: ReadonlySet<string> = new Set();
  constructor(private readonly service: Service) {}

  #team(team: string): Team {
    let t = this.teams.get(team);
    if (!t) this.teams.set(team, (t = { minute: 0, requests: 0, hour: 0, bytes: 0, open: new Set() }));
    const now = this.service.clock.now();
    const minute = Math.floor(now / 60_000);
    const hour = Math.floor(now / 3_600_000);
    if (t.minute !== minute) Object.assign(t, { minute, requests: 0 });
    if (t.hour !== hour) Object.assign(t, { hour, bytes: 0 });
    return t;
  }

  isOff(team: string): boolean {
    return this.off.has(ALL) || this.off.has(team);
  }

  /** A request of the team's previews: why it is refused, with the seconds to wait, or undefined. */
  request(team: string): { why: string; retryAfter: number } | undefined {
    const t = this.#team(team);
    const now = this.service.clock.now();
    const { bytesPerHour, requestsPerMinute } = caps();
    if (t.bytes >= bytesPerHour) return { why: "This workspace's previews used all the traffic they get this hour.", retryAfter: Math.ceil((3_600_000 - (now % 3_600_000)) / 1000) };
    if (t.requests >= requestsPerMinute) return { why: "This workspace's previews are getting too many requests.", retryAfter: Math.ceil((60_000 - (now % 60_000)) / 1000) };
    t.requests += 1;
    return undefined;
  }

  /** Whether the team may open one more connection to its machines. */
  connects(team: string): boolean {
    return this.#team(team).open.size < caps().connections;
  }

  /** A connection of the team's, counted while it is open, and closed if its previews are turned off. */
  hold(team: string, stream: Duplex): void {
    const t = this.#team(team);
    t.open.add(stream);
    stream.once("close", () => t.open.delete(stream));
  }

  /** Bytes through the team's previews. */
  counted(team: string, n: number): void {
    this.#team(team).bytes += n;
  }

  /** Whose previews are off now, and every connection of a team now off closed. */
  async reload(): Promise<void> {
    const now = this.service.clock.now();
    this.off = await previewsOff(this.service);
    for (const [team, t] of this.teams) {
      if (this.isOff(team)) for (const s of t.open) s.destroy();
      if (t.open.size === 0 && t.hour !== Math.floor(now / 3_600_000)) this.teams.delete(team);
    }
  }
}

export const previews = perInstance((service) => new Previews(service));
