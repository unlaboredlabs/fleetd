// Where a connection's sign-in comes back to a self-hosted workspace (decision grok.takeaways-go): its own https address
// when it has one (its https `--url`, or a Tailscale Serve front), else fleetd's return page (shared/oauth_return.ts),
// at the page's address for this workspace, on by default with an admin's switch (`mcp_settings` sign_in_return), else
// its plain-http address, which many services refuse. "Give the workspace an https address" (`https_address_add`) runs
// Tailscale Serve in front of the workspace's port, without touching a front another site already serves.
import { isIP } from "node:net";
import type { SignIns } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { RETURN_PAGE, returnable, returnPageFor, returnPageNames, returnState } from "../../shared/oauth_return.ts";
import type { Hub } from "../api/hub.ts";
import { isUnspecified } from "../pair/urls.ts";
import { clearHttpsFrontCache, httpsFront, serveStatus } from "./https_front.ts";

/** `FLEETD_SIGN_IN_RETURN_PAGE`: a return page of one's own, which runs `returnResponse` (a test's, or a self-hoster's). */
export const returnPageUrl = (): string => process.env.FLEETD_SIGN_IN_RETURN_PAGE?.trim() || RETURN_PAGE;

/** The switch: on until an admin turns it off. */
export function returnPageOn(hub: Hub): boolean {
  const row = hub.db.conn.query<{ value: number }, []>("SELECT value FROM mcp_settings WHERE key = 'sign_in_return'").get();
  return row === null || row.value !== 0;
}

function setReturnPage(hub: Hub, on: boolean): void {
  hub.db.conn
    .query("INSERT INTO mcp_settings (key, value) VALUES ('sign_in_return', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
    .run(on ? 1 : 0);
}

export async function signIns(hub: Hub): Promise<SignIns> {
  const https = await httpsFront(hub);
  return { ...(https !== undefined ? { https } : {}), returnPage: returnPageOn(hub), returnPageUrl: returnPageUrl() };
}

export async function setSignIns(hub: Hub, input: { returnPage: boolean }): Promise<SignIns> {
  setReturnPage(hub, input.returnPage);
  return signIns(hub);
}

const loopback = (host: string) => host === "localhost" || host === "::1" || (isIP(host) === 4 && host.startsWith("127."));

/**
 * Where a sign-in sends the browser back, and `via`: the workspace's address as the app reaches it, which a return-page
 * state carries when the client's redirect is the page's address from before (a person's own client keeps it until
 * they give it the new one).
 */
export type Return = { redirect: string; via?: string };

/** Whether `url` is a return page's address from before, which names no workspace: fleetd's, or the one this workspace runs with. */
export const isPageAlone = (url: string): boolean => url === RETURN_PAGE || url === returnPageUrl();

/** The workspace a return page's address names (`returnPageFor`): fleetd's page, or the one this workspace runs with. */
export const pageNames = (url: string): string | undefined => returnPageNames(url, RETURN_PAGE) ?? returnPageNames(url, returnPageUrl());

/** Whether `url` is a return page's address, of either kind. */
export const isReturnPage = (url: string): boolean => isPageAlone(url) || pageNames(url) !== undefined;

/**
 * Asks whether the return page answers at an address that names a workspace: true when it refuses a sign-in of
 * another workspace there (a 400), as a page from before, which has no such address, doesn't.
 */
export type ReturnProbe = (url: string) => Promise<boolean>;

/** What the probe opens: the page's address for one sample workspace, with a state that names another. */
export const probeUrl = (page: string): string => `${returnPageFor("http://127.0.0.1", page)}?state=${returnState("return-page-probe", "http://127.0.0.2")}`;

const realProbe: ReturnProbe = async (url) => {
  try {
    const answer = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5_000) });
    await answer.body?.cancel().catch(() => {});
    return answer.status === 400;
  } catch {
    return false;
  }
};

/** How long an answer is kept: a page that answers is asked again after 10 minutes, one that doesn't after one. */
const UP_MS = 10 * 60_000;
const DOWN_MS = 60_000;
const probed = new WeakMap<Hub, { url: string; up: boolean; at: number }>();

/**
 * Whether the return page answers now, at an address that names a workspace. Until it does (a page from before, or no
 * way out to it), sign-ins go to the workspace's own address, so nothing that signed in before stops.
 */
async function returnPageUp(hub: Hub): Promise<boolean> {
  const url = returnPageUrl();
  const now = hub.clock.now();
  const last = probed.get(hub);
  if (last !== undefined && last.url === url && now - last.at < (last.up ? UP_MS : DOWN_MS)) return last.up;
  const up = await hub.area<ReturnProbe>("sign_in_return_probe", () => realProbe)(probeUrl(url));
  probed.set(hub, { url, up, at: now });
  return up;
}

/**
 * The callback for a sign-in started from an app at `base`: the workspace's https address where there is one; else,
 * from a plain-http address another device reaches (a tailnet's, a LAN's), with the switch on and the page answering,
 * fleetd's return page at its address for `base`, which forwards there and nowhere else; else `base` itself (this
 * machine's loopback, which services take).
 */
export async function returnFor(hub: Hub, base: URL): Promise<Return> {
  const host = base.hostname.replace(/^\[|\]$/g, "");
  const origin = base.protocol === "http:" && !loopback(host) ? returnable(base.origin) : undefined;
  const via = origin !== undefined ? { via: origin } : {};
  const own = (at: string) => ({ redirect: `${at}/oauth/callback`, ...via });
  if (base.protocol === "https:") return own(base.toString().replace(/\/+$/, ""));
  const front = await httpsFront(hub, { fresh: true });
  if (front !== undefined) return own(front);
  if (origin !== undefined && returnPageOn(hub) && (await returnPageUp(hub))) return { redirect: returnPageFor(origin, returnPageUrl()), ...via };
  return own(base.toString().replace(/\/+$/, ""));
}

/** Runs `tailscale` with `args`: its exit code and what it printed; an area, so tests stand one in. */
export type TailscaleRun = (args: string[]) => Promise<{ code: number; out: string }>;

const realRun: TailscaleRun = async (args) => {
  const bin = Bun.which("tailscale");
  if (!bin) return { code: 127, out: "" };
  try {
    const child = Bun.spawn([bin, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 20_000 });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, out: `${out}\n${err}` };
  } catch (e) {
    return { code: 1, out: (e as Error).message };
  }
};

const run = (hub: Hub): TailscaleRun => hub.area<TailscaleRun>("tailscale_run", () => realRun);

/** The https ports Tailscale Serve may front the workspace on, in order: one another site already uses is skipped. */
const PORTS = [443, 8443];

/**
 * The fix, in words for an admin, when the workspace can't give itself an https address: Tailscale Serve on the https
 * port it would have taken (never 443 while another site has it), else an https --url.
 */
const BY_HAND = (https: number, target: string) =>
  `On the workspace's computer, run \`tailscale serve --bg --https=${https} ${target}\`, or start the workspace with an https --url.`;

/**
 * "Give the workspace an https address": Tailscale Serve fronts the workspace's port over https on the first free one
 * of PORTS, then the address is read back. Throws a plain line and the fix by hand when it can't.
 */
export async function addHttps(hub: Hub): Promise<SignIns> {
  if ((await httpsFront(hub, { fresh: true })) !== undefined) return signIns(hub);
  const { host, port } = hub.config.listen;
  const bare = host.replace(/^\[|\]$/g, "");
  const target = `http://${isIP(bare) !== 0 && isUnspecified(bare) ? "127.0.0.1" : isIP(bare) === 6 ? `[${bare}]` : bare}:${port}`;
  const status = await serveStatus(hub)();
  if (status === undefined) {
    // What Tailscale serves already is unknown: 8443, which a site of its own rarely holds.
    throw new ToolError("failed", "Tailscale isn't running on the workspace's computer, so it can't give itself an https address.", BY_HAND(8443, target));
  }
  const taken = takenPorts(status);
  const free = PORTS.find((p) => !taken.has(p));
  if (free === undefined) {
    throw new ToolError("failed", "Tailscale already serves other sites on the workspace's computer's https ports.", "Start the workspace with an https --url, or free one of Tailscale Serve's ports 443 and 8443 for it.");
  }
  const done = await run(hub)(["serve", "--bg", `--https=${free}`, target]);
  if (done.code !== 0) {
    // Tailscale's own words name what to fix: HTTPS off for the tailnet (with the page that turns it on), or no rights.
    const page = /https:\/\/login\.tailscale\.com\/\S+/.exec(done.out)?.[0];
    if (page !== undefined) throw new ToolError("failed", "HTTPS is off for your Tailscale network.", `Turn it on at ${page}, then try again.`);
    if (/access denied|permission|operator/i.test(done.out)) {
      throw new ToolError("failed", "Tailscale won't let the workspace serve https.", "On the workspace's computer, run `sudo tailscale set --operator=$USER`, then try again.");
    }
    throw new ToolError("failed", "Tailscale couldn't give the workspace an https address.", BY_HAND(free, target));
  }
  clearHttpsFrontCache(hub);
  const after = await signIns(hub);
  if (after.https === undefined) throw new ToolError("failed", "Tailscale took the request, but the workspace can't find its https address yet.", "Try again in a minute.");
  return after;
}

/** The https ports `tailscale serve status --json` already serves. */
function takenPorts(status: string): Set<number> {
  const out = new Set<number>();
  try {
    const parsed = JSON.parse(status) as { TCP?: Record<string, unknown>; Web?: Record<string, unknown> } | null;
    for (const p of Object.keys(parsed?.TCP ?? {})) out.add(Number(p));
    for (const hostPort of Object.keys(parsed?.Web ?? {})) out.add(Number(hostPort.split(":").pop()));
  } catch {
    // Not JSON: nothing known taken.
  }
  return out;
}
