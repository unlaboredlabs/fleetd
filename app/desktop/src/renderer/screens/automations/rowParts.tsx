// What the Automations tab's rows share: a switch or menu item's call to the hub and what came of it, the run history
// and the delete question a row's menu opens, and the row new mail and a watcher both are (LookRow).
import { useState, type ReactNode } from "react";
import type { Automation } from "../../../shared/contracts";
import { Button, Dialog, Text, Toggle } from "../../ui";
import { errorText, useHubCall, useRefetch } from "../settings/hub";
import { ListDetail } from "../settings/ListDetail";
import { RowMenu, SettingsRow, SettingsSection } from "../settings/parts";
import settings from "../settings/settings.module.css";
import { Runs } from "./Runs";
import s from "./automations.module.css";

/** What a change to an automation has to read again. */
export const READS = ["automation_list", "automation_runs"] as const;

type Echo = { ok: boolean; text: string };
type Act = (work: () => Promise<string | Echo | null>) => void;

/** One call at a time for a row: whether it runs, and what it said (a string is good news) or why it failed. */
export function useAct(): { busy: boolean; echo: Echo | null; act: Act } {
  const refetch = useRefetch();
  const [busy, setBusy] = useState(false);
  const [echo, setEcho] = useState<Echo | null>(null);
  const act: Act = (work) => {
    setBusy(true);
    setEcho(null);
    work().then(
      (done) => {
        setBusy(false);
        setEcho(typeof done === "string" ? { ok: true, text: done } : done);
        refetch([...READS]);
      },
      (e: unknown) => {
        setBusy(false);
        setEcho({ ok: false, text: errorText(e) });
      },
    );
  };
  return { busy, echo, act };
}

export const EchoText = ({ echo }: { echo: Echo | null }) =>
  echo === null ? null : (
    <Text size="xs" tone={echo.ok ? "quiet" : "danger"}>
      {echo.text}
    </Text>
  );

/** What a row's menu has open: its runs, a page of their own in the list's place (ListDetail.tsx), or the delete question. */
export type Opened = "runs" | "delete" | null;

export function OpenedPart(props: { automation: Automation; opened: Opened; onClose: () => void; act: Act; deleteTitle: string; deleteWords: string }) {
  const a = props.automation;
  const hubCall = useHubCall();
  if (props.opened === null) return null;
  if (props.opened === "runs") {
    return (
      <ListDetail
        back="Automations"
        onBack={props.onClose}
        detail={{ title: `${a.name}: runs`, screen: "settings.automations.runs", children: <SettingsSection title="Run history"><Runs automationId={a.automationId} projectRef={a.projectRef} /></SettingsSection> }}
      />
    );
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && props.onClose()}
      title={props.deleteTitle}
      description={props.deleteWords}
      footer={
        <>
          <Button onClick={props.onClose}>Keep it</Button>
          <Button
            variant="danger"
            onClick={() => {
              props.onClose();
              props.act(async () => {
                await hubCall("automation_delete", { automationId: a.automationId });
                return null;
              });
            }}
          >
            Delete
          </Button>
        </>
      }
    />
  );
}

/** An automation that looks and speaks only when it should: its name, its line, its switch and its menu. A member looks
 * now and reads its runs; only an admin changes it. */
export function LookRow(props: {
  automation: Automation;
  locked: boolean;
  onEdit: () => void;
  /** Beside its name while it runs: "Looking". */
  runningWord: string;
  hint?: string;
  data: Readonly<Record<`data-${string}`, string>>;
  line: ReactNode;
  switchLabel: string;
  /** Whether Look now is offered. */
  looks: boolean;
  /** What Look now says once it runs. */
  lookingWords: string;
  deleteTitle: string;
  deleteWords: string;
}) {
  const a = props.automation;
  const hubCall = useHubCall();
  const { busy, echo, act } = useAct();
  const [opened, setOpened] = useState<Opened>(null);
  const look = () =>
    act(async () => {
      const out = await hubCall("automation_run", { automationId: a.automationId });
      return out.run.state === "running" ? props.lookingWords : `Not now: ${out.run.why ?? "skipped"}.`;
    });
  return (
    <SettingsRow
      title={
        <>
          {a.name}
          {a.lastRun?.state === "running" ? (
            <Text size="sm" tone="accent" className={s.state}>
              {props.runningWord}
            </Text>
          ) : null}
        </>
      }
      label={a.name}
      hint={props.hint}
      data={props.data}
      line={props.line}
      control={
        <div className={settings.actions}>
          <Toggle
            aria-label={props.switchLabel}
            checked={!a.paused}
            disabled={busy || props.locked}
            onCheckedChange={(on) =>
              act(async () => {
                await hubCall("automation_pause", { automationId: a.automationId, paused: !on });
                return null;
              })
            }
          />
          <RowMenu
            label={a.name}
            disabled={busy}
            items={[
              ...(props.looks ? [{ label: "Look now", onSelect: look }] : []),
              ...(props.locked ? [] : [{ label: "Edit", onSelect: props.onEdit }]),
              { label: "Runs", onSelect: () => setOpened("runs") },
              ...(props.locked ? [] : [{ label: "Delete", onSelect: () => setOpened("delete"), danger: true }]),
            ]}
          />
        </div>
      }
    >
      {echo === null ? null : (
        <div role="status">
          <EchoText echo={echo} />
        </div>
      )}
      <OpenedPart automation={a} opened={opened} onClose={() => setOpened(null)} act={act} deleteTitle={props.deleteTitle} deleteWords={props.deleteWords} />
    </SettingsRow>
  );
}
