// Settings › You › Hubs & devices: the hubs this app is paired with, each under a name the person picks and an
// optional colour. Each can be renamed, recoloured, paired again or removed; Add a hub pairs one more beside them.
// A hub's name shows in the sidebar, notifications, Status and Commands once there are two. An admin of a hub also
// restarts it from its row (hubRestart.ts); a member's row has no such button. On a cloud workspace where an admin set
// the person a spend limit, the row says it and this month's spend against it (admin/Limits.tsx): theirs alone.
import { useState } from "react";
import { clockFormat } from "../../../shared/clock";
import { ASK_OWNER, notInWorkspace, overHere, type HubState } from "../../../shared/hub";
import { LABEL_MAX, type HubColor } from "../../../shared/hubs";
import { keyStoreLine } from "../../../shared/keyStoreLine";
import type { ToolName } from "../../../shared/contracts";
import { Button, Dialog, Field, Input, Text, toast, type TextTone } from "../../ui";
import { HubScope, useData, useHub, useHubs } from "../../src/data/react";
import { useKeyStore } from "../onboarding";
import { sentence } from "../onboarding/reach";
import { Prose } from "../onboarding/Prose";
import { HubText } from "../projects/HubText";
import { useHubRole, useServes, useSettledAdministers } from "../admin/role";
import { MyLimitLine } from "../admin/Limits";
import { ColorPick } from "../shell/ColorPick";
import { errorText, useHubCall } from "./hub";
import { restartLine, useHubRestart } from "./hubRestart";
import { ListDetail } from "./ListDetail";
import { AddButton, GroupNote, Notice, RowMenu, SettingsRow, SettingsSection } from "./parts";
import { onWeb } from "../../src/web";
import { revealNext } from "./reveal";
import s from "./settings.module.css";

/** Settings › You › Hubs & devices: each hub this app is paired with, and Add a hub. */
export function HubsSettings() {
  const hubs = useHubs();
  return (
    <SettingsSection
      // In a browser nothing was paired: the account's workspaces are simply yours.
      title={onWeb() ? "Workspaces" : "Paired workspaces"}
      reveal="hubs.add"
      hint={
        onWeb()
          ? "The workspaces of your fleetd account. With two workspaces or more, a workspace's name shows above its bots and beside its work."
          : "The workspaces this app is paired with. It acts as you on each. With two workspaces or more, a workspace's name shows above its bots and beside its work."
      }
      aside={
        // The web app is fleetd cloud's: its hubs are the account's teams, and pairing one of your own is the desktop app's.
        onWeb() ? undefined : (
          <AddButton
            label="Add a workspace"
            onClick={() => {
              window.location.hash = "#/onboarding?add";
            }}
          />
        )
      }
    >
      {/* Main's word about the list itself (one that couldn't be read, its hubs found again), said once. */}
      {hubs[0]?.note === undefined ? null : (
        <GroupNote tone="warning">
          <span role="status">
            <HubText>{hubs[0].note}</HubText>
          </span>
        </GroupNote>
      )}
      {hubs.map((hub) => (
        <HubScope key={hub.id} hub={hub}>
          <HubSetting only={hubs.length === 1} />
        </HubScope>
      ))}
    </SettingsSection>
  );
}

function phaseLine(state: HubState): { tone: TextTone; text: string } {
  switch (state.phase) {
    case "live":
      // Quiet, as a working machine's or account's state is on their pages: only what needs you is in colour.
      return { tone: "quiet", text: "Connected." };
    case "connecting":
      return { tone: "quiet", text: state.attempt > 1 ? `Connecting, attempt ${state.attempt}…` : "Connecting…" };
    case "retrying": {
      const at = clockFormat(undefined, { second: "2-digit" }).format(new Date(state.retryAt));
      return { tone: "warning", text: `Can't reach it: ${sentence(state.reason)} ${state.fix === undefined ? "" : `${state.fix} `}Trying again at ${at}.` };
    }
    case "refused":
      if (notInWorkspace(state)) return { tone: "danger", text: `You’re no longer in it. ${ASK_OWNER}` };
      if (overHere(state)) return { tone: "danger", text: state.message };
      return { tone: "danger", text: `It no longer accepts this app: ${sentence(state.message)} Pair again to reconnect.` };
    case "unpaired":
      return { tone: "quiet", text: state.note ?? "This app isn't paired with a workspace." };
  }
}

/**
 * Disconnect and forget the key of the hub in scope, once confirmed: from here and from the sidebar's hub chip. With
 * several hubs it also leaves the list; the others stay as they are.
 */
export function ForgetHubDialog({ open, onOpenChange, only = true }: { open: boolean; onOpenChange: (open: boolean) => void; only?: boolean }) {
  const hub = useHub();
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={only ? "Disconnect from this workspace?" : `Remove ${hub.label}?`}
      description={
        only
          ? "This app signs this device out of the workspace and stops showing its work until you pair it again with a code from fleetd pair, and drops messages not sent yet. If the workspace can't be reached, it still accepts this device until an admin signs it out in People. Agents keep running."
          : `This app signs this device out of ${hub.label} and stops showing its work, and drops messages to it not sent yet. If ${hub.label} can't be reached, it still accepts this device until an admin signs it out in People. Your other workspaces stay as they are, and agents on ${hub.label} keep running.`
      }
      footer={
        <>
          <Button onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button
            variant="danger"
            onClick={() => {
              onOpenChange(false);
              void window.fleetd.hub.forget(hub.id);
            }}
          >
            {only ? "Disconnect" : "Remove"}
          </Button>
        </>
      }
    />
  );
}

// The self-service leave (person_leave, beside person_remove): named here until its contract is in this build's tools.
const LEAVE = "person_leave" as ToolName;

/**
 * Leave the workspace in scope, once confirmed: the same removal an admin's Remove from workspace does, for yourself.
 * The workspace signs out this person's devices at once, so this app then forgets it (the web app goes back to its
 * start). Its only owner, or a workspace that can't do it yet, is refused in its own words.
 */
function LeaveHubDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const hub = useHub();
  const call = useHubCall();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const close = () => {
    setError(undefined);
    onOpenChange(false);
  };
  const leave = () => {
    setBusy(true);
    setError(undefined);
    call(LEAVE, {})
      .then(() => {
        onOpenChange(false);
        toast({ title: `You left ${hub.label}` });
        if (onWeb()) window.location.assign("/");
        else void window.fleetd.hub.forget(hub.id);
      })
      .catch((e: unknown) => setError(errorText(e)))
      .finally(() => setBusy(false));
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !next && !busy && close()}
      title={`Leave ${hub.label}?`}
      description="You lose its bots, chats and vault, and your devices are signed out of it at once. What you did there stays, and what waits on you goes to its owner. To come back, someone there invites you again."
      footer={
        <>
          {error === undefined ? null : (
            <p role="alert" className={s.alertLine}>
              <Text size="xs" tone="danger">
                {error}
              </Text>
            </p>
          )}
          <Button onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" disabled={busy} onClick={leave}>
            {busy ? "Leaving…" : "Leave workspace"}
          </Button>
        </>
      }
    />
  );
}

/** Restart the hub in scope, once confirmed: what an admin's Restart hub asks first. */
function RestartHubDialog({ open, onOpenChange, onRestart, only }: { open: boolean; onOpenChange: (open: boolean) => void; onRestart: () => void; only: boolean }) {
  const hub = useHub();
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={only ? "Restart the workspace?" : `Restart ${hub.label}?`}
      description="It is back in about a second, and running agents carry on. A lead whose profile changed since it started comes back on the current one, with its chat, memory and open orders."
      footer={
        <>
          <Button onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button
            variant="primary"
            onClick={() => {
              onOpenChange(false);
              onRestart();
            }}
          >
            Restart
          </Button>
        </>
      }
    />
  );
}

function HubSetting({ only }: { only: boolean }) {
  const self = useHub();
  // A team paired with a code is cloud's too (HubScope), but it didn't come with the account: signing out keeps it.
  const account = self.cloud === true && self.codePaired !== true;
  const state = useData((st) => st.hub);
  const store = useKeyStore();
  const administers = useSettledAdministers();
  const me = useHubRole().me?.personId;
  // fleetd cloud restarts nothing for a team: no button there.
  const restarts = useServes("hub_restart");
  const { step, restart } = useHubRestart();
  const [confirm, setConfirm] = useState(false);
  const [confirmRestart, setConfirmRestart] = useState(false);
  const [leaving, setLeaving] = useState(false);
  // Its name and colour open from its menu as a page of their own in the list's place: at rest the hub is one row.
  const [editing, setEditing] = useState(false);
  const hub = state.phase === "unpaired" ? null : state.hub;
  // A restart this row asked for says how it goes; a failed one keeps the connection's line beside its own.
  const line = (step.at === "failed" ? null : restartLine(step)) ?? phaseLine(state);
  const failed = step.at === "failed" ? restartLine(step) : null;
  const busy = step.at === "asking" || step.at === "restarting";
  const again = !onWeb() && (state.phase === "unpaired" || state.phase === "refused") && !overHere(state);
  return (
    <SettingsRow
      reveal={only ? "hubs.hub" : `hubs.${self.id}`}
      // A team on the web goes by its name, one or several.
      title={self.label}
      hint={account ? `Hosted by fleetd. It came with your fleetd account, and signing out takes it off this ${onWeb() ? "browser" : "app"}.` : undefined}
      // The hub's fix may name a command in backticks: shown as code. Its address is the line's tooltip, where an
      // address goes (ui/DESIGN.md), not words beside it; a hosted one's is fleetd's own, never shown.
      line={
        <span title={hub === null || account ? undefined : hub.replace(/^https?:\/\//u, "")}>
          <HubText>{line.text.replace(/\.$/u, "")}</HubText>
        </span>
      }
      lineTone={line.tone}
      control={
        <>
          {again ? (
            <Button
              variant="primary"
              onClick={() => {
                // The account's workspace: its key came with the sign-in, so it is signed in again there, not paired.
                if (account && state.phase === "refused") revealNext("hubs.account.signin");
                else window.location.hash = `#/onboarding?another&at=${self.id}`;
              }}
            >
              {account && state.phase === "refused" ? "Sign in again" : hub === null ? "Pair with a workspace" : "Pair again"}
            </Button>
          ) : null}
          {/* Admins of this hub only, and only while it is there to ask. */}
          {hub !== null || (administers && restarts && (state.phase === "live" || busy)) ? (
            <RowMenu
              label={self.label}
              disabled={busy}
              items={[
                ...(hub !== null ? [{ label: "Name and color…", onSelect: () => setEditing(true) }] : []),
                // Anyone in it may leave, while it is there to ask; its only owner is told what to do first.
                ...(state.phase === "live" ? [{ label: "Leave workspace…", onSelect: () => setLeaving(true), danger: true }] : []),
                ...(administers && restarts && (state.phase === "live" || busy) ? [{ label: "Restart workspace…", onSelect: () => setConfirmRestart(true) }] : []),
                ...(hub && !onWeb() ? [{ label: only ? "Disconnect…" : "Remove…", onSelect: () => setConfirm(true), danger: true }] : []),
              ]}
            />
          ) : null}
        </>
      }
    >
      {/* On a cloud workspace, the person's own spend limit, once one is set for them. */}
      {self.cloud === true ? <MyLimitLine personId={me} /> : null}
      {failed ? (
        <Notice tone="danger">
          <HubText>{failed.text}</HubText>
        </Notice>
      ) : null}
      {/* Said only where there's something to fix: a key kept in the OS store needs no line. */}
      {store === null || store.kind === "os" ? null : <Prose size="xs" tone="quiet" text={keyStoreLine(store)} />}
      <ListDetail
        back="Account"
        onBack={() => setEditing(false)}
        detail={
          hub === null || !editing
            ? null
            : {
                title: "Name and color",
                screen: "settings.hubs.name",
                children: (
                  <SettingsSection title="Workspace" bare>
                    <NameAndColor key={`${self.label}:${self.color ?? ""}`} />
                  </SettingsSection>
                ),
              }
        }
      />
      <ForgetHubDialog open={confirm} onOpenChange={setConfirm} only={only} />
      <RestartHubDialog open={confirmRestart} onOpenChange={setConfirmRestart} onRestart={restart} only={only} />
      <LeaveHubDialog open={leaving} onOpenChange={setLeaving} />
    </SettingsRow>
  );
}

/** The hub's name and colour, saved as they change: the name on Enter or leaving the field, the colour on a click. */
function NameAndColor() {
  const hub = useHub();
  const [name, setName] = useState(hub.label);
  const [error, setError] = useState<string | null>(null);
  const save = (label: string, color: HubColor | null) => {
    void window.fleetd.hubs.update(hub.id, { label, color }).then((out) => setError(out.ok ? null : out.message));
  };
  const saveName = () => {
    if (name.trim() !== hub.label) save(name, hub.color ?? null);
  };
  return (
    <>
      <Field label="Name" error={error ?? undefined}>
        <Input
          value={name}
          maxLength={LABEL_MAX}
          onChange={(e) => setName(e.target.value)}
          onBlur={saveName}
          onKeyDown={(e) => {
            if (e.key === "Enter") saveName();
          }}
        />
      </Field>
      <ColorPick value={hub.color ?? null} onChange={(color) => save(hub.label, color)} />
    </>
  );
}
