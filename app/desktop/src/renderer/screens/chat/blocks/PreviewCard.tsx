// A share link in a message as a card: what it shows, its port and machine, when it ends, and Open preview, which asks
// the workspace for a one-time way in (`share_link_open`) and opens it in the browser, signed in. The block holds no
// address; the card reads the link's state from `share_links_list`, so an ended or stopped one says so, and one on
// fleetd's computers says the link keeps that computer running. The workspace checks the port first: when nothing
// answers there the card says "Preview stopped" instead of opening a dead page, with Restart when the agent shared the
// command that starts its server, which runs it again and opens the preview once its port answers.
import { MonitorPlay } from "lucide-react";
import { useState } from "react";
import type { PreviewBlock, ShareLink, ShareLinkOpenInput, ShareLinkOpenOutput } from "../../../../shared/contracts";
import { useData, useDataLayer, useToolQuery } from "../../../src/data/react";
import { selectMachines } from "../../../src/data/selectors";
import { FLEETD_COMPUTERS, keptRunning, RUNNER_ID } from "../../../../shared/providers";
import { Button, Text, toast, Truncate } from "../../../ui";
import b from "./blocks.module.css";

const noInput = {};

/** "until 4:30 PM", or "until Tue 4:30 PM" past today. */
export function untilText(at: string, now = Date.now()): string {
  const d = new Date(at);
  const today = new Date(now).toDateString() === d.toDateString();
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return today ? `until ${time}` : `until ${d.toLocaleDateString(undefined, { weekday: "short" })} ${time}`;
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

export function PreviewCard({ preview }: { preview: PreviewBlock }) {
  const list = useToolQuery("share_links_list", noInput);
  const open = useOpenPreview();
  const machineName = useMachineName();
  const [busy, setBusy] = useState(false);
  const [stopped, setStopped] = useState<Stopped | undefined>();
  const link: ShareLink | undefined = list.data?.links.find((l) => l.name === preview.name);
  const ended = list.data !== undefined && link === undefined;
  const port = link?.port ?? preview.port;
  const title = preview.label ?? link?.label ?? (port !== undefined ? `Preview of port ${port}` : "Preview");
  const meta = ended
    ? "This link has ended"
    : stopped !== undefined
      ? "Preview stopped"
      : link !== undefined
        ? `${link.machineId === RUNNER_ID ? `Port ${link.port}` : `${machineName(link.machineId)}:${link.port}`} · ${untilText(link.expiresAt).replace(/^until/, "ends")}`
        : port !== undefined
          ? `Port ${port}`
          : "Share link";
  const restart = !ended && stopped?.restartable === true;
  const note = ended || stopped === undefined ? undefined : (stopped.why ?? (stopped.restartable ? undefined : "Ask the agent to share it again"));
  const kept = !ended && stopped === undefined && link !== undefined ? keptRunning(link.machineId) : undefined;
  const go = async () => {
    if (busy) return;
    setBusy(true);
    setStopped(await open(preview.name, restart));
    setBusy(false);
  };
  return (
    <div className={b.fileCard} data-block="preview" data-ended={ended ? "" : undefined} data-stopped={!ended && stopped !== undefined ? "" : undefined}>
      <div className={b.fileRow}>
        <span className={b.fileGlyph} data-glyph="preview" aria-hidden>
          <MonitorPlay />
        </span>
        <span className={b.fileText}>
          <Truncate size="sm" expand="none">
            {title}
          </Truncate>
          <Text size="xs" tone={!ended && stopped !== undefined ? "warning" : "quiet"} tabular>
            {meta}
          </Text>
          {note !== undefined ? (
            <Text size="xs" tone="quiet" data-note="">
              {note}
            </Text>
          ) : null}
          {kept !== undefined ? (
            <Text size="xs" tone="quiet" data-kept="">
              {kept}
            </Text>
          ) : null}
        </span>
        <span className={b.fileActions}>
          <Button variant="secondary" disabled={busy || ended} onClick={() => void go()}>
            {restart ? (busy ? "Restarting…" : "Restart") : busy ? "Opening…" : "Open preview"}
          </Button>
        </span>
      </div>
    </div>
  );
}
