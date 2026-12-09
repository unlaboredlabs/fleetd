// Delete workspace: the foot of Settings › Workspace › Usage & billing, for a fleetd cloud team's owner only. One confirm, the
// team's name typed again, which the team checks (fleetd cloud's POST ACCOUNTS_TEAM_DELETE_PATH), never this app: the
// label here may be this computer's own, or the team renamed since. It refuses a wrong name (saying the right one),
// anyone but an owner, a plan that still renews and agents running, in its own words, shown as written. Before that, it
// names what goes beyond the bots, from Billing: credits left, and invoices to download first. Once deleted, main
// forgets the team (the web app goes back to its start).

import { useState } from "react";
import { Button, Dialog, Field, Input, Text, toast } from "../../ui";
import { deleteWorkspaceLines } from "../../../shared/legal";
import { useHub } from "../../src/data/react";
import { useBilling } from "./billingQuery";
import { useHubRole } from "./role";
import { DangerButton, SettingsRow, SettingsSection } from "../settings/parts";
import s from "../settings/settings.module.css";

/** Something typed to send: the team itself says whether it is its name. */
export const teamTyped = (typed: string): boolean => typed.trim() !== "";

/** Whether this app's person may delete the team in scope: a fleetd cloud team's owner. */
export function useDeletesTeam(): boolean {
  const cloud = useHub().cloud === true;
  const { me } = useHubRole();
  return cloud && me?.role === "owner";
}

export function DeleteTeamDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { id, label, cloud } = useHub();
  const billing = useBilling(open && cloud === true);
  const lost = billing.data === undefined ? [] : deleteWorkspaceLines({ creditsLeftCents: billing.data.credits.leftCents, customer: billing.data.customer });
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; fix?: string | undefined } | null>(null);

  const close = () => {
    setTyped("");
    setError(null);
    setBusy(false);
    onClose();
  };

  const remove = async () => {
    setBusy(true);
    setError(null);
    const out = await window.fleetd.cloud.deleteTeam(id, typed);
    setBusy(false);
    if (!out.ok) {
      setError({ message: out.failure.message, fix: out.failure.fix });
      return;
    }
    close();
    toast({ title: `${label} deleted` });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) close();
      }}
      title={`Delete ${label}?`}
      description="Its bots, chats, memory and vault are erased for good, and everyone in it loses it."
      footer={
        <>
          <Button onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" disabled={busy || !teamTyped(typed)} onClick={() => void remove()}>
            {busy ? "Deleting…" : "Delete workspace"}
          </Button>
        </>
      }
    >
      {lost.length === 0 ? null : (
        <ul className={s.lines}>
          {lost.map((line) => (
            <li key={line}>
              <Text>{line}</Text>
            </li>
          ))}
        </ul>
      )}
      <Field label={`Type ${label} to confirm`}>
        <Input value={typed} autoComplete="off" spellCheck={false} onChange={(e) => setTyped(e.target.value)} disabled={busy} />
      </Field>
      {error ? (
        <div role="alert">
          <Text tone="danger">{error.message}</Text>
          {error.fix ? (
            <Text as="p" tone="quiet">
              {error.fix}
            </Text>
          ) : null}
        </div>
      ) : null}
    </Dialog>
  );
}

/**
 * The foot of Usage & billing (its Billing tab, where the money it settles is): one danger row, opening the confirm. On
 * a workspace this person may delete (useDeletesTeam) alone.
 */
export function DeleteWorkspace() {
  const [open, setOpen] = useState(false);
  if (!useDeletesTeam()) return null;
  return (
    <SettingsSection data={{ "data-delete-workspace": "" }}>
      <SettingsRow
        title="Delete workspace"
        hint="Deletes the workspace, its bots and everything they keep, for everyone in it. It can't be undone."
        control={<DangerButton onClick={() => setOpen(true)}>Delete…</DangerButton>}
      />
      <DeleteTeamDialog open={open} onClose={() => setOpen(false)} />
    </SettingsSection>
  );
}
