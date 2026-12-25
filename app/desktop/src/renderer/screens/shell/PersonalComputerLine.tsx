// Quiet in-window banner shown only while a bot is actively using this computer (desktop-only).
// Sits in Shell's banners slot; never flashes, never steals focus, and Stop works online or offline.
// Also opens the macOS permissions walkthrough when a lead first asks to see the screen or use an app without TCC access.
import { MousePointer2 } from "lucide-react";
import { useEffect, useState } from "react";
import type { MacPersonalPermissionPrompt } from "../../../shared/macPersonalScreen";
import { truncateCommand, type PersonalComputerActive } from "../../../shared/personalComputer";
import { onWeb } from "../../src/web";
import { Button, Text } from "../../ui";
import { PersonalComputerPermissions } from "../settings/PersonalComputerPermissions";
import p from "./personalComputerLine.module.css";

export function PersonalComputerLine() {
  const [active, setActive] = useState<PersonalComputerActive>({ runs: [] });
  const [permissionPrompt, setPermissionPrompt] = useState<MacPersonalPermissionPrompt | null>(null);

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

  useEffect(() => {
    if (onWeb()) return;
    const macPersonal = (window.fleetd as { macPersonal?: typeof window.fleetd.macPersonal }).macPersonal;
    if (macPersonal?.onPermissionNeeded === undefined) return;
    let live = true;
    const unsubscribe = macPersonal.onPermissionNeeded((prompt) => {
      if (live) setPermissionPrompt(prompt);
    });
    return () => {
      live = false;
      unsubscribe();
    };
  }, []);

  const { runs } = active;
  if (onWeb() || (runs.length === 0 && permissionPrompt === null)) return null;

  // Exactly the runs on screen: one that started since is not what the person clicked on.
  const handleStop = () => {
    for (const run of runs) void window.fleetd.personalComputer.stop(run.hub, run.runId);
  };

  const hasPointerKeys = runs.some((run) => run.inputMode === "pointer_keys");
  const primaryMode = hasPointerKeys ? "pointer_keys" : (runs[0]?.inputMode ?? "command");

  return (
    <>
      {runs.length > 0 ? (
        <div
          className={p.line}
          role="status"
          aria-live="polite"
          data-banner="personal-computer"
          data-input-mode={primaryMode}
        >
          <span className={p.indicator} aria-hidden>
            {hasPointerKeys ? <MousePointer2 size={14} strokeWidth={2} /> : <span className={p.dot} />}
          </span>
          <div className={p.runs}>
            {runs.map((run) => (
              <div key={`${run.hub} ${run.runId}`} className={p.words}>
                <Text size="sm" strong className={p.bot}>
                  {run.bot}
                </Text>
                <Text size="sm" tone="quiet" className={p.label}>
                  {run.inputMode === "pointer_keys" ? "is using your pointer and keyboard" : "is using this computer"}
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
      ) : null}

      {permissionPrompt !== null ? (
        <PersonalComputerPermissions
          open
          prompt={permissionPrompt}
          onClose={() => setPermissionPrompt(null)}
        />
      ) : null}
    </>
  );
}
