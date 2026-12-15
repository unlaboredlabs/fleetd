import { useState } from "react";
import type { BrowserSessionsOutput, MacCheck } from "../../../shared/contracts";
import { useData, useDataLayer } from "../../src/data/react";
import { selectProjects } from "../../src/data/selectors";
import { Button, copyText, Text, toast } from "../../ui";
import { checkLine, checkTitle, paneFor, remoteFix, setupCheck } from "../macSetup/checks";
import { GroupNote, SettingsRow, SettingsSection } from "../settings/parts";
import { navigate } from "../shell/navigation";

export const MAC_RECOVERY = "unlock FileVault if needed with Remote Login (SSH), then sign in through Screen Sharing. Work resumes automatically.";

export function MacChecklist({ machineId, checks: reported, screen }: { machineId: string; checks: readonly MacCheck[]; screen: boolean }) {
  const layer = useDataLayer();
  const project = useData(selectProjects)?.[0];
  const canOpen = useData((state) => state.features.includes("screen_open"));
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [expanded, setExpanded] = useState<boolean>();
  const checks = reported.map(setupCheck);
  const pending = checks.filter((check) => check.state !== "ok");
  const bootstrap = pending.some((check) => ["accessibility", "screen_recording", "screen_capture"].includes(check.id));
  const showReady = expanded ?? bootstrap;
  const view = screen && canOpen && project !== undefined && !bootstrap && !error;
  const open = async (id: string, url: string) => {
    if (!project || busy) return;
    setBusy(id);
    setError(undefined);
    const projectRef = { machineId: project.machineId, projectId: project.projectId };
    try {
      const query = layer.toolQuery("browser_sessions", { projectRef });
      const list = await layer.queryClient.query(query);
      const me = layer.store.getState().me;
      let session = list.sessions.find((item) => item.kind === "mac" && item.machineId === machineId && item.state === "live" && item.control === "human" && me !== undefined && item.openedBy?.personId === me);
      if (!session) {
        const out = await layer.call("screen_open", { machineId, projectRef, kind: "mac", wait: false }, { timeoutMs: 120_000 });
        if (!out.ok) throw new Error(out.error.message);
        session = out.output.session;
        void layer.queryClient.invalidateQueries({ queryKey: ["call", "browser_sessions"] });
      }
      if (!session || session.control !== "human") throw new Error("This Mac isn’t ready for control yet. Open Screens and try again.");
      const current = session;
      layer.queryClient.setQueryData<BrowserSessionsOutput>(query.queryKey, (old) => ({ ...(old ?? list), sessions: [current, ...(old ?? list).sessions.filter((item) => item.sessionId !== current.sessionId)] }));
      await window.fleetd.hub.input(layer.hub, current.sessionId, { kind: "navigate", url });
      navigate({ id: "screens", open: { project: projectRef, session: current.sessionId } });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Couldn’t open the Mac’s screen.");
    } finally {
      setBusy(undefined);
    }
  };
  const row = (check: MacCheck) => {
    const pane = paneFor(check);
    const fix = pane !== undefined ? remoteFix(pane, check.command)
      : check.id === "tools" && check.state === "fail" ? { command: "fleetd node restart" } : undefined;
    const url = fix && "url" in fix && view ? fix.url : undefined;
    const command = fix && ("command" in fix ? fix.command : `open '${fix.url}'`);
    const ok = check.state === "ok";
    const waiting = !fix && (check.state === "unknown" || check.id === "ios_runtime");
    const status = ok ? (check.id === "automation" && check.message.startsWith("Not needed") ? "Not needed" : "Ready") : waiting ? "Waiting" : "Needs you";
    return (
      <SettingsRow key={check.id} data={{ "data-mac-row": check.id }} title={checkTitle(check.id)} mark={ok ? "ready" : waiting ? "starting" : "needs"} markLabel={status}
        hint={ok ? check.message : undefined} line={ok ? undefined : checkLine(check)}
        control={command === undefined ? <Text size="sm" tone="quiet">{status}</Text> : (
          <Button size="sm" variant="secondary" disabled={busy !== undefined} onClick={() => {
            if (url) void open(check.id, url);
            else void copyText(command).then((copied) => toast({ title: copied ? "Copied. Run it in your SSH session on this Mac." : "Couldn’t copy the command." }));
          }}>{busy === check.id ? "Opening…" : url ? "Open on Mac" : "Copy SSH command"}</Button>
        )} />
    );
  };
  const ready = checks.length - pending.length;
  return (
    <SettingsSection title="Mac setup" aside={ready > 0 ? <Button variant="link" size="sm" onClick={() => setExpanded(!showReady)}>{showReady ? "Hide ready checks" : `Show ${String(ready)} ready`}</Button> : undefined}>
      {checks.length === 0 ? <GroupNote>Waiting for this Mac’s first checks…</GroupNote> : null}
      {pending.length === 0 && !showReady && ready > 0 ? <SettingsRow title="All checks passed" mark="ready" /> : null}
      {bootstrap ? <GroupNote>Connect with Apple Screen Sharing to allow control and recording. Run the copied commands over SSH as the signed-in user.</GroupNote> : null}
      {view && pending.some((check) => { const pane = paneFor(check); return pane && "url" in remoteFix(pane); }) ? <GroupNote>Opens the Mac in {project.title}’s recorded view. End it before entering passwords.</GroupNote> : null}
      {pending.map(row)}
      {showReady ? checks.filter((check) => check.state === "ok").map(row) : null}
      <GroupNote>After a restart, {MAC_RECOVERY}</GroupNote>
      {error && pending.length > 0 ? <GroupNote tone="danger">{error} Use SSH instead.</GroupNote> : null}
    </SettingsSection>
  );
}
