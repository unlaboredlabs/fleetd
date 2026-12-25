// Settings › General › This computer: "Let bots use this computer" (desktop-only, macOS and Linux).
// Off by default. Turning it on opens one short sheet with plain words and one button; turning it off and Stop
// work at once, online or offline.
import { useEffect, useState } from "react";
import {
  emptyPersonalComputerSnapshot,
  isPersonalComputerOn,
  PERSONAL_COMPUTER_OFF_LINE,
  personalComputerOnNote,
  personalComputerRuns,
  personalComputerSheetLines,
  truncateCommand,
  type PersonalComputerSnapshot,
} from "../../../shared/personalComputer";
import { useHub } from "../../src/data/react";
import { Button, Dialog, Text } from "../../ui";
import { SettingsSection, SwitchRow } from "./parts";
import p from "./PersonalComputer.module.css";

export function PersonalComputerSection() {
  const hub = useHub();
  const platform = window.fleetd.platform;
  const [snapshot, setSnapshot] = useState<PersonalComputerSnapshot>(() => emptyPersonalComputerSnapshot(hub.id));
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [enabling, setEnabling] = useState(false);

  useEffect(() => {
    const pc = (window.fleetd as { personalComputer?: typeof window.fleetd.personalComputer }).personalComputer;
    if (pc === undefined) return;
    let live = true;
    void pc.state(hub.id).then((next) => {
      if (live) setSnapshot(next);
    });
    const unsubscribe = pc.subscribe(hub.id, (next) => {
      if (live) setSnapshot(next);
    });
    return () => {
      live = false;
      unsubscribe();
    };
  }, [hub.id]);

  // Only macOS and Linux are supported.
  if (platform !== "darwin" && platform !== "linux") return null;

  const on = isPersonalComputerOn(snapshot.status);
  const runs = personalComputerRuns(snapshot.status);
  const onNote = personalComputerOnNote(platform);

  const { notice } = snapshot;
  const mayRemain = notice?.mayRemain === true ? `Stopped ${notice.bot}. Something it started may still be running.` : undefined;
  const stopped = notice === undefined || mayRemain !== undefined ? "" : `Stopped ${notice.bot}. `;

  let line: string | undefined;
  let lineTone: "quiet" | "warning" | "danger" | undefined;
  switch (snapshot.status.kind) {
    case "off":
      line = PERSONAL_COMPUTER_OFF_LINE;
      break;
    case "starting":
      line = "Starting…";
      break;
    case "idle":
      line = `${stopped}${onNote}`;
      break;
    case "in_use":
      line = undefined;
      break;
    case "offline":
      line =
        stopped !== ""
          ? `${stopped}Offline. Bots can't reach this computer until fleetd reconnects.`
          : "Offline. Bots can't reach this computer until fleetd reconnects. Turning off and Stop still work.";
      lineTone = "warning";
      break;
    case "error":
      line = snapshot.status.message;
      lineTone = snapshot.status.quiet === true ? "quiet" : "danger";
      break;
  }
  // Said whatever the switch and the other commands do: before what else must be known, instead of the plain notes.
  if (mayRemain !== undefined) {
    line = snapshot.status.kind === "offline" || snapshot.status.kind === "error" ? `${mayRemain} ${line ?? ""}` : mayRemain;
    if (lineTone !== "danger") lineTone = "warning";
  }

  const handleToggle = (next: boolean) => {
    if (next) {
      setConfirmOpen(true);
      return;
    }
    setConfirmOpen(false);
    void window.fleetd.personalComputer.disable(hub.id).then((res) => {
      setSnapshot(res.snapshot);
    });
  };

  const handleConfirmEnable = () => {
    setConfirmOpen(false);
    setEnabling(true);
    void window.fleetd.personalComputer
      .enable(hub.id)
      .then((res) => {
        setSnapshot(res.snapshot);
      })
      .finally(() => {
        setEnabling(false);
      });
  };

  // Exactly the runs on screen: one that started since is not what the person clicked on.
  const handleStop = () => {
    for (const run of runs) void window.fleetd.personalComputer.stop(hub.id, run.runId);
  };

  const sheetLines = personalComputerSheetLines();

  return (
    <>
      <SettingsSection title="This computer">
        <SwitchRow
          reveal="general.personal-computer"
          title="Let bots use this computer"
          hint="Lets the leads of your bots run commands and use files on this computer when working on your requests."
          line={line}
          lineTone={lineTone}
          checked={on}
          disabled={enabling && !on}
          onCheckedChange={handleToggle}
          data={{ "data-personal-computer-status": snapshot.status.kind }}
        />

        {runs.length > 0 ? (
          <div className={p.activeBar} role="status" aria-live="polite" data-personal-computer-active="">
            <span className={p.dot} aria-hidden />
            <div className={p.activeRuns}>
              {runs.map((run) => (
                <div key={run.runId} className={p.activeText}>
                  <div className={p.activeHeadline}>
                    <Text size="sm" strong>
                      {run.bot}
                    </Text>
                    <Text size="sm" tone="quiet">
                      is using this computer
                    </Text>
                  </div>
                  <code className={p.activeCommand} title={run.command}>
                    {truncateCommand(run.command, 88)}
                  </code>
                </div>
              ))}
            </div>
            <Button
              size="sm"
              variant="secondary"
              onClick={handleStop}
              data-personal-computer-stop=""
            >
              {runs.length > 1 ? "Stop all" : "Stop"}
            </Button>
          </div>
        ) : null}
      </SettingsSection>

      <Dialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Let bots use this computer"
        footer={
          <Button variant="primary" onClick={handleConfirmEnable} data-personal-computer-confirm="">
            Turn on
          </Button>
        }
      >
        <ul className={p.sheetList}>
          {sheetLines.map((item) => (
            <li key={item} className={p.sheetItem}>
              <Text size="sm">{item}</Text>
            </li>
          ))}
        </ul>
      </Dialog>
    </>
  );
}
