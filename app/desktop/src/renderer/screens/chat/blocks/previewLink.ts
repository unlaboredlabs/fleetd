// Opening a share link signed in, and what is said of one: for its card in a chat (PreviewCard.tsx), a link's sign-in
// page and the admins' list. Apart from the card, which loads once the first chat has shown.
import type { ShareLink, ShareLinkOpenInput, ShareLinkOpenOutput } from "../../../../shared/contracts";
import { useData, useDataLayer } from "../../../src/data/react";
import { selectMachines } from "../../../src/data/selectors";
import { FLEETD_COMPUTERS, RUNNER_ID } from "../../../../shared/providers";
import { toast } from "../../../ui";

/** "until 4:30 PM", or "until Tue 4:30 PM" past today. */
function untilText(at: string, now = Date.now()): string {
  const d = new Date(at);
  const today = new Date(now).toDateString() === d.toDateString();
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return today ? `until ${time}` : `until ${d.toLocaleDateString(undefined, { weekday: "short" })} ${time}`;
}

/** When a link ends, after "open" or, for its card, as "ends …". An agent's ends with its work when that closes first,
 * so its time is said as the latest. */
export function endText(l: Pick<ShareLink, "expiresAt" | "createdBy">, card = false, now = Date.now()): string {
  const until = untilText(l.expiresAt, now);
  return `${card ? until.replace(/^until/, "ends") : until}${l.createdBy.kind === "agent" ? ", sooner if its work closes" : ""}`;
}

type Call = (tool: "share_link_open", input: ShareLinkOpenInput) => Promise<{ ok: true; output: ShareLinkOpenOutput } | { ok: false; error: { message: string } }>;

/** Nothing answers on the link's port: whether Restart can start its server, and why a Restart didn't. */
export type Stopped = { restartable: boolean; why?: string };

/** Opens a link signed in: a one-time code from the workspace, then the browser. With `restart`, the workspace starts
 * the link's server again first when its port doesn't answer. Says when the preview stopped instead of opening it. */
export async function openPreview(call: Call, name: string, to?: string, restart = false): Promise<Stopped | undefined> {
  const got = await call("share_link_open", { name, ...(to === undefined || to === "/" ? {} : { to }), ...(restart ? { restart: true } : {}) }).catch(
    (e: unknown) => ({ ok: false as const, error: { message: String(e) } }),
  );
  if (!got.ok) return void toast({ tone: "danger", title: "The preview didn’t open", description: got.error.message });
  if (got.output.stopped || got.output.url === undefined) return { restartable: got.output.restartable === true, ...(got.output.why ? { why: got.output.why } : {}) };
  const out = await window.fleetd.openExternal(got.output.url);
  if (!out.ok) toast({ tone: "danger", title: "The preview didn’t open", description: out.message });
  return undefined;
}

/** A stopped preview opened away from its card (a link's sign-in page, the admins' list) says so in a toast. */
export function toastStopped(s: Stopped | undefined): void {
  if (s === undefined) return;
  toast({ tone: "warning", title: "Preview stopped", description: s.restartable ? "Nothing answers on its port. Restart it from its card in the chat." : "Nothing answers on its port. Ask the agent to share it again." });
}

export function useOpenPreview() {
  const layer = useDataLayer();
  return (name: string, restart = false): Promise<Stopped | undefined> => openPreview((tool, input) => layer.call(tool, input), name, undefined, restart);
}

/** The machine's name as the app shows it; the workspace's hosted sandboxes are fleetd's computers. */
export function useMachineName(): (machineId: string) => string {
  const machines = useData(selectMachines);
  return (id) => (id === RUNNER_ID ? FLEETD_COMPUTERS : (machines?.find((m) => m.machine.machineId === id)?.machine.name ?? id));
}
