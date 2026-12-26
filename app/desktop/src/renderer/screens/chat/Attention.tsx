// What needs you, in the top bar after the chat's title, which is otherwise just the title. While the lead waits on
// you: what for, and Show, which brings it into view and marks it; with more than one place to go, each press goes to
// the next and the line says which ("1 of 2"). The palette reaches the same
// Show through the chat.showWaiting command. Otherwise, while the project is blocked, why: the hub's reason, so you
// know before sending into it, Resume when its machine's usage pause is the reason, Open machine (the words too) when
// its machine is offline or degraded, and Billing and Add a machine for an admin when billing stops fleetd's computers. With no model connected it says that and Connect, and nothing is "Blocked". Otherwise what there is to
// look at, which the lead flagged (a showcase, something to try, a risk) or an agent suggested trying: how many, the
// oldest one's reason, Show, which goes to it and counts as seeing it, and Dismiss. A red main, which stops nothing,
// is the island's (Island.tsx). One row with no dot: the words truncate, and Show, Dismiss or Resume stays.
// Questions (not an approval or a secret, which the lead can't go on without) have an × that dismisses them, on each of
// your devices (hiddenWait); on a hub from before it could, it hides them here until the lead asks again.
import { X } from "lucide-react";
import { Button, cx, Text, Tooltip } from "../../ui";
import { useCommands } from "../palette";
import { ConnectModel } from "./ConnectModel";
import { ResumeButton } from "./Resume";
import type { LookAt, Waiting } from "./attentionModel";
import s from "./view.module.css";

export function AttentionLine({
  waiting,
  blocked,
  which,
  resume,
  onOpenMachine,
  connect,
  onBilling,
  onModels,
  onAddMachine,
  onShow,
  looks,
  onLook,
  onDismiss,
  onHide,
}: {
  waiting: Waiting | undefined;
  blocked: string | undefined;
  /** "1 of 2": the one Show last went to, when there is more than one. */
  which?: string | undefined;
  /** The machine whose usage pause blocks the project. */
  resume?: string | undefined;
  /** Opens the machine that blocks the project, offline or degraded: for whoever can fix it. */
  onOpenMachine?: (() => void) | undefined;
  /** Shows Connect, which opens where a model connects, when no model connected is what blocks it. */
  connect?: boolean | undefined;
  /** Opens Billing, when billing blocks the project on fleetd's computers: for an admin. */
  onBilling?: (() => void) | undefined;
  /** Opens Machines to add one of the workspace's own, which runs free: beside Billing, while it has none. */
  onAddMachine?: (() => void) | undefined;
  /** Opens AI & models, when no model is switched on: for an admin. */
  onModels?: (() => void) | undefined;
  onShow: () => void;
  /** The messages to look at, oldest first. */
  looks?: readonly LookAt[] | undefined;
  /** Show the oldest one, and Dismiss it. */
  onLook?: (() => void) | undefined;
  onDismiss?: (() => void) | undefined;
  /** Dismisses the questions it waits on, or hides them here until the lead asks again on a hub that can't; only for questions. */
  onHide?: (() => void) | undefined;
}) {
  const canShow = waiting !== undefined && waiting.targets.length > 0;
  const look = looks?.[0];
  useCommands(
    [
      { id: "chat.showWaiting", title: "Show what the bot is waiting on", group: "actions", enabled: () => canShow, run: onShow },
      { id: "chat.showLook", title: "Show the next message to look at", group: "actions", enabled: () => look !== undefined, run: () => onLook?.() },
    ],
    [],
  );
  if (waiting === undefined && blocked === undefined && look !== undefined && looks !== undefined) {
    return (
      <div className={s.attention} data-attention="look">
        <Text size="xs" tone="quiet" className={s.attentionWords}>
          <Text size="xs" strong>
            {`${String(looks.length)} to look at:`}
          </Text>{" "}
          {look.reason}
        </Text>
        <Button variant="link" onClick={onLook}>
          Show
        </Button>
        <Button variant="link" onClick={onDismiss} aria-label={`Dismiss: ${look.reason}`}>
          Dismiss
        </Button>
      </div>
    );
  }
  if (waiting === undefined) {
    return blocked === undefined ? null : (
      <div className={s.attention} data-attention="blocked">
        {/* The words open the machine as Open machine does (the keyboard's way): the pill is what people press. */}
        <span className={cx(s.attentionWords, onOpenMachine !== undefined && s.attentionOpens)} onClick={onOpenMachine}>
          <Text size="xs" tone="quiet">
            {connect === true ? null : (
              <Text size="xs" strong tone="danger">
                {blocked === "" ? "Blocked" : "Blocked:"}
              </Text>
            )}
            {/* AI & models beside it says where, so its first sentence is enough. */}
            {blocked === "" ? null : ` ${onModels === undefined ? blocked : blocked.replace(/\. .*$/u, "")}`}
          </Text>
        </span>
        {resume === undefined ? null : <ResumeButton machineId={resume} />}
        {onOpenMachine === undefined ? null : (
          <Button variant="link" onClick={onOpenMachine}>
            Open machine
          </Button>
        )}
        {connect === true ? <ConnectModel /> : null}
        {onBilling === undefined ? null : (
          <Button variant="link" onClick={onBilling}>
            Billing
          </Button>
        )}
        {onModels === undefined ? null : (
          <Button variant="link" onClick={onModels}>
            AI &amp; models
          </Button>
        )}
        {onAddMachine === undefined ? null : (
          <Button variant="link" onClick={onAddMachine}>
            Add a machine
          </Button>
        )}
      </div>
    );
  }
  return (
    <div className={s.attention} data-attention>
      <Text size="xs" tone="quiet" className={s.attentionWords}>
        <Text size="xs" strong>
          Waiting on you:
        </Text>{" "}
        {waiting.what}
      </Text>
      {/* Always there, so the first "1 of 2" is announced. */}
      <span role="status">
        {which !== undefined ? (
          <Text size="xs" tone="quiet" tabular>
            {which}
          </Text>
        ) : null}
      </span>
      {canShow ? (
        <Button variant="link" onClick={onShow}>
          Show
        </Button>
      ) : null}
      {waiting.question !== undefined && onHide !== undefined ? (
        <Tooltip content="Dismiss">
          <Button variant="quiet" iconOnly round className={s.attentionHide} aria-label="Dismiss" onClick={onHide}>
            <X />
          </Button>
        </Tooltip>
      ) : null}
    </div>
  );
}
