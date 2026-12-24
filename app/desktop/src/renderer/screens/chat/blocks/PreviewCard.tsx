// A share link in a message as a card: what it shows, its port and machine, when it ends, and Open preview, which asks
// the workspace for a one-time way in (`share_link_open`) and opens it in the browser, signed in. The block holds no
// address; the card reads the link's state from `share_links_list`, so an ended or stopped one says so, and one on
// fleetd's computers says the link keeps that computer running. The workspace checks the port first: when nothing
// answers there the card says "Preview stopped" instead of opening a dead page, with Restart when the agent shared the
// command that starts its server, which runs it again and opens the preview once its port answers.
import { MonitorPlay } from "lucide-react";
import { useState } from "react";
import type { PreviewBlock, ShareLink } from "../../../../shared/contracts";
import { useToolQuery } from "../../../src/data/react";
import { keptRunning, RUNNER_ID } from "../../../../shared/providers";
import { Button, Text } from "../../../ui";
import { type Stopped, untilText, useMachineName, useOpenPreview } from "./previewLink";
import b from "./blocks.module.css";

const noInput = {};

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
          <Text size="sm">{title}</Text>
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
