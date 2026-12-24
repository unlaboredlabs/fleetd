// Quiet in-window banner shown only while a bot is actively using this computer (desktop-only).
// Sits in Shell's banners slot; never flashes, never steals focus, and Stop works online or offline.
import { useEffect, useState } from "react";
import { truncateCommand, type PersonalComputerActive } from "../../../shared/personalComputer";
import { onWeb } from "../../src/web";
import { Button, Text } from "../../ui";
import p from "./personalComputerLine.module.css";

export function PersonalComputerLine() {
  const [active, setActive] = useState<PersonalComputerActive>({ runs: [] });

  useEffect(() => {
    if (onWeb()) return;
    const pc = (window.fleetd as { personalComputer?: typeof window.fleetd.personalComputer }).personalComputer;
    if (pc === undefined) return;
    let live = true;
    void pc.active().then((next) => {
      if (live) setActive(next);
    });
    const unsubscribe = pc.subscribeActive((next) => {
      if (live) setActive(next);
    });
    return () => {
      live = false;
      unsubscribe();
    };
  }, []);

  const { runs } = active;
  if (onWeb() || runs.length === 0) return null;

  // Exactly the runs on screen: one that started since is not what the person clicked on.
  const handleStop = () => {
    for (const run of runs) void window.fleetd.personalComputer.stop(run.hub, run.runId);
  };

  return (
    <div className={p.line} role="status" aria-live="polite" data-banner="personal-computer">
      <span className={p.dot} aria-hidden />
      <div className={p.runs}>
        {runs.map((run) => (
          <div key={`${run.hub} ${run.runId}`} className={p.words}>
            <Text size="sm" strong className={p.bot}>
              {run.bot}
            </Text>
            <Text size="sm" tone="quiet" className={p.label}>
              is using this computer
            </Text>
            <span className={p.sep} aria-hidden>
              ·
            </span>
            <code className={p.command} title={run.command}>
              {truncateCommand(run.command, 84)}
            </code>
          </div>
        ))}
      </div>
      <Button size="sm" variant="secondary" onClick={handleStop} data-banner-stop="">
        {runs.length > 1 ? "Stop all" : "Stop"}
      </Button>
    </div>
  );
}
