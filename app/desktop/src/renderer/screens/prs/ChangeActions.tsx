// Change actions gated strictly by `can`: Hold / Release, Open on GitHub, Undo merge, and Withdraw.
// Identical on both roads; only `changeLabel(number)` and what `can` lists differ.
import { ExternalLink, MoreHorizontal, PauseCircle, PlayCircle, RotateCcw, XCircle } from "lucide-react";
import { useCallback, useState } from "react";
import type { ChangeAct, PrRow, ProjectRef } from "../../../shared/contracts";
import { changeLabel, hostOf, isWebUrl } from "../../../shared/gitHost";
import { Button, Dialog, Field, Input, Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger, Tooltip, toast } from "../../ui";
import { errorText, useLive, useRefetch } from "../settings/hub";
import { navigate } from "../shell/navigation";
import { panelRoute } from "../shell/routes";
import { canAct, useChangeCall } from "./changeCalls";

const openHostUrl = (url: string, repo: string): void => {
  void window.fleetd.openExternal(url).then((o) => {
    if (!o.ok) toast({ title: `Couldn’t open ${hostOf(repo).name}`, description: o.message, tone: "danger" });
  });
};

/** Release a held change (`pr_hold { hold: false }`). */
export function ReleaseButton({
  repo,
  number,
  variant = "primary",
  size = "sm",
}: {
  repo: string;
  number: number;
  variant?: "primary" | "secondary" | "quiet";
  size?: "sm" | "md";
}) {
  const live = useLive();
  const call = useChangeCall();
  const refetch = useRefetch();
  const [busy, setBusy] = useState(false);
  const label = changeLabel(number);

  const release = useCallback(() => {
    setBusy(true);
    call("pr_hold", { repo, number, hold: false }).then(
      () => {
        setBusy(false);
        refetch(["pr_get", "pr_list"]);
      },
      (e: unknown) => {
        setBusy(false);
        toast({ title: `Couldn’t release ${label}`, description: errorText(e), tone: "danger" });
      },
    );
  }, [call, refetch, repo, number, label]);

  return (
    <Button variant={variant} size={size} icon={<PlayCircle aria-hidden />} data-release="" disabled={!live || busy} aria-busy={busy || undefined} onClick={release}>
      {busy ? "Releasing…" : "Release"}
    </Button>
  );
}

/** Put an open change on hold (`pr_hold { hold: true, why? }`), with an optional reason. */
export function HoldButton({
  repo,
  number,
  variant = "secondary",
  size = "sm",
}: {
  repo: string;
  number: number;
  variant?: "secondary" | "quiet";
  size?: "sm" | "md";
}) {
  const live = useLive();
  const call = useChangeCall();
  const refetch = useRefetch();
  const [open, setOpen] = useState(false);
  const [why, setWhy] = useState("");
  const [busy, setBusy] = useState(false);
  const label = changeLabel(number);

  const confirm = () => {
    if (busy) return;
    setBusy(true);
    const reason = why.trim();
    call("pr_hold", { repo, number, hold: true, ...(reason === "" ? {} : { why: reason }) }).then(
      () => {
        setBusy(false);
        setOpen(false);
        setWhy("");
        refetch(["pr_get", "pr_list"]);
      },
      (e: unknown) => {
        setBusy(false);
        toast({ title: `Couldn’t hold ${label}`, description: errorText(e), tone: "danger" });
      },
    );
  };

  return (
    <>
      <Tooltip content="Pause this change so it won’t merge until released">
        <Button variant={variant} size={size} data-hold="" disabled={!live} onClick={() => setOpen(true)}>
          Hold
        </Button>
      </Tooltip>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!busy) setOpen(next);
        }}
        title={`Hold ${label}`}
        description="The merge train will leave this change alone until someone releases it."
        footer={
          <>
            <Button variant="ghost" disabled={busy} onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button variant="primary" disabled={!live || busy} aria-busy={busy || undefined} onClick={confirm}>
              {busy ? "Holding…" : "Hold"}
            </Button>
          </>
        }
      >
        <Field label="Reason (optional)">
          <Input
            placeholder="Waiting for product sign-off"
            value={why}
            maxLength={240}
            onChange={(e) => setWhy(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !busy && live) {
                e.preventDefault();
                confirm();
              }
            }}
          />
        </Field>
      </Dialog>
    </>
  );
}

/** The change's More menu: Open on GitHub, Undo merge, Withdraw — shown strictly from `can`. */
export function ChangeMenu({
  pr,
  can,
  project,
}: {
  pr: Pick<PrRow, "repo" | "number" | "hostPr">;
  can: readonly ChangeAct[] | undefined;
  project?: ProjectRef | undefined;
}) {
  const live = useLive();
  const call = useChangeCall();
  const refetch = useRefetch();
  const [openingHost, setOpeningHost] = useState(false);
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const [withdrawWhy, setWithdrawWhy] = useState("");
  const [withdrawing, setWithdrawing] = useState(false);
  const [undoOpen, setUndoOpen] = useState(false);
  const [undoing, setUndoing] = useState(false);

  const allowOpen = canAct(can, "open_on_host");
  const allowUndo = canAct(can, "undo");
  const allowWithdraw = canAct(can, "withdraw");
  if (!allowOpen && !allowUndo && !allowWithdraw) return null;

  const host = hostOf(pr.repo);
  const label = changeLabel(pr.number);

  const openOnHost = () => {
    if (openingHost) return;
    setOpeningHost(true);
    call("pr_open_on_host", { repo: pr.repo, number: pr.number }).then(
      (out) => {
        setOpeningHost(false);
        if (isWebUrl(out.url)) openHostUrl(out.url, pr.repo);
        refetch(["pr_get", "pr_list"]);
      },
      (e: unknown) => {
        setOpeningHost(false);
        toast({ title: `Couldn’t open ${label} on ${host.name}`, description: errorText(e), tone: "danger" });
      },
    );
  };

  const confirmWithdraw = () => {
    if (withdrawing) return;
    setWithdrawing(true);
    const reason = withdrawWhy.trim();
    call("pr_withdraw", { repo: pr.repo, number: pr.number, ...(reason === "" ? {} : { why: reason }) }).then(
      () => {
        setWithdrawing(false);
        setWithdrawOpen(false);
        setWithdrawWhy("");
        refetch(["pr_get", "pr_list"]);
      },
      (e: unknown) => {
        setWithdrawing(false);
        toast({ title: `Couldn’t withdraw ${label}`, description: errorText(e), tone: "danger" });
      },
    );
  };

  const confirmUndo = () => {
    if (undoing) return;
    setUndoing(true);
    call("pr_undo", { repo: pr.repo, number: pr.number }).then(
      (out) => {
        setUndoing(false);
        setUndoOpen(false);
        refetch(["pr_get", "pr_list"]);
        const revertLabel = changeLabel(out.number);
        toast({ title: `Opened ${revertLabel} to undo ${label}` });
        if (project !== undefined) {
          navigate(panelRoute(project, { tab: "prs", pr: { repo: out.repo, number: out.number } }));
        }
      },
      (e: unknown) => {
        setUndoing(false);
        toast({ title: `Couldn’t undo ${label}`, description: errorText(e), tone: "danger" });
      },
    );
  };

  return (
    <>
      <Menu>
        <MenuTrigger asChild>
          <Button variant="quiet" size="sm" iconOnly aria-label="More actions" data-change-menu="">
            <MoreHorizontal aria-hidden />
          </Button>
        </MenuTrigger>
        <MenuContent align="end">
          {allowOpen ? (
            <MenuItem
              icon={<ExternalLink aria-hidden />}
              disabled={!live || openingHost}
              onSelect={openOnHost}
            >
              {pr.hostPr !== undefined ? `Open ${changeLabel(pr.hostPr.number)} on ${host.name}` : `Open on ${host.name}`}
            </MenuItem>
          ) : null}
          {allowUndo ? (
            <MenuItem icon={<RotateCcw aria-hidden />} disabled={!live} onSelect={() => setUndoOpen(true)}>
              Undo merge…
            </MenuItem>
          ) : null}
          {allowWithdraw && (allowOpen || allowUndo) ? <MenuSeparator /> : null}
          {allowWithdraw ? (
            <MenuItem danger icon={<XCircle aria-hidden />} disabled={!live} onSelect={() => setWithdrawOpen(true)}>
              Withdraw change…
            </MenuItem>
          ) : null}
        </MenuContent>
      </Menu>

      <Dialog
        open={withdrawOpen}
        onOpenChange={(next) => {
          if (!withdrawing) setWithdrawOpen(next);
        }}
        title={`Withdraw ${label}`}
        description="This change will leave the merge train and won’t land. Its branch stays intact."
        footer={
          <>
            <Button variant="ghost" disabled={withdrawing} onClick={() => setWithdrawOpen(false)}>
              Cancel
            </Button>
            <Button variant="danger" disabled={!live || withdrawing} aria-busy={withdrawing || undefined} onClick={confirmWithdraw}>
              {withdrawing ? "Withdrawing…" : "Withdraw"}
            </Button>
          </>
        }
      >
        <Field label="Reason (optional)">
          <Input
            placeholder="Superseded by a smaller fix"
            value={withdrawWhy}
            maxLength={240}
            onChange={(e) => setWithdrawWhy(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !withdrawing && live) {
                e.preventDefault();
                confirmWithdraw();
              }
            }}
          />
        </Field>
      </Dialog>

      <Dialog
        open={undoOpen}
        onOpenChange={(next) => {
          if (!undoing) setUndoOpen(next);
        }}
        title={`Undo ${label}`}
        description="Creates a new change that reverts this merge. It goes through review and checks like any other."
        footer={
          <>
            <Button variant="ghost" disabled={undoing} onClick={() => setUndoOpen(false)}>
              Cancel
            </Button>
            <Button variant="primary" disabled={!live || undoing} aria-busy={undoing || undefined} onClick={confirmUndo}>
              {undoing ? "Creating revert…" : "Undo merge"}
            </Button>
          </>
        }
      />
    </>
  );
}

/** Small icon exported for tests / consistency if needed. */
export { PauseCircle };
