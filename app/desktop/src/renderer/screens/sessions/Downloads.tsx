// What an ended screen's browser downloaded, for the day its machine keeps the files:
// each with its name, its size and Send to chat, which posts it as the person's file (D805). On the screen's own page
// (SessionView.tsx) only: the chat shows no ended screen (chat/screenRows.ts).
import { FileText } from "lucide-react";
import { useState } from "react";
import type { ScreenDownload } from "../../../shared/contracts";
import { Button, Text, cx, toast } from "../../ui";
import { useDataLayer, useToolQuery } from "../../src/data/react";
import { fmtBytes } from "../chat/attachments";
import { useNow } from "../live/clock";
import { parseMs } from "../live/format";
import type { ProjectKey } from "../shell/routes";
import type { BrowserSession } from "./model";
import s from "./downloads.module.css";

const NO_DOWNLOADS: readonly ScreenDownload[] = [];

/** What its browser downloaded, as the hub lists it with the session. */
const useDownloads = (project: ProjectKey, sessionId: string): readonly ScreenDownload[] =>
  useToolQuery("browser_sessions", { projectRef: { machineId: project.machineId, projectId: project.projectId } }).data?.sessions.find((r) => r.sessionId === sessionId)?.downloads ??
  NO_DOWNLOADS;

/** How long a screen's machine keeps what its browser downloaded after it ends (node/browser/downloads.ts). */
const DOWNLOADS_KEPT_MS = 24 * 60 * 60_000;

/** Nothing is drawn when it downloaded nothing, or its machine keeps the files no longer. */
export function ScreenDownloads({ project, session: x, className }: { project: ProjectKey; session: BrowserSession; className?: string | undefined }) {
  // Read when it draws: the day its machine keeps them is long, nothing ticks for it.
  const now = useNow(false);
  const ended = parseMs(x.endedAt);
  const downloads = useDownloads(project, x.id);
  if (downloads.length === 0 || (ended !== undefined && now - ended >= DOWNLOADS_KEPT_MS)) return null;
  return (
    <ul className={cx(s.downloads, className)} aria-label="Downloaded on this screen">
      {downloads.map((d) => (
        <DownloadRow key={d.name} sessionId={x.id} download={d} />
      ))}
    </ul>
  );
}

/** A file the screen's browser downloaded: its name and size, and Send to chat. */
function DownloadRow({ sessionId, download: d }: { sessionId: string; download: ScreenDownload }) {
  const layer = useDataLayer();
  const [step, setStep] = useState<"send" | "sending" | "sent">("send");
  const send = () => {
    setStep("sending");
    void layer.call("browser_download_send", { sessionId, name: d.name }).then((out) => {
      // Sent, it leaves the list as its message comes in; until then it says it went.
      setStep(out.ok ? "sent" : "send");
      if (!out.ok) toast({ title: `Couldn’t send ${d.name}`, description: out.error.message, key: `download:${sessionId}:${d.name}` });
    });
  };
  return (
    <li className={s.download}>
      <FileText aria-hidden className={s.fileIcon} />
      <span className={s.fileName}>{d.name}</span>
      <Text size="xs" tone="quiet" tabular>
        {fmtBytes(d.bytes)}
      </Text>
      <Button variant="link" disabled={step !== "send"} onClick={send} aria-label={`Send ${d.name} to the chat`}>
        {step === "sending" ? "Sending…" : step === "sent" ? "Sent" : "Send to chat"}
      </Button>
    </li>
  );
}
