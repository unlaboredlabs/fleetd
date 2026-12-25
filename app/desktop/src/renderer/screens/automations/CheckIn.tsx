// The Automations tab's Daily check-in, a preset of New automation (+) rather than a switch of its own: added, the hub
// makes the check-in (a watcher of kind `checkin`, daily at 09:00 in this computer's zone) and it shows as the first
// row of Automations, with its on switch, Check in now and Delete. Its line says when it runs next and how the last one
// went. The offers come in the chat, with buttons.
import { useState } from "react";
import type { Automation, ProjectRef } from "../../../shared/contracts";
import { Text, Toggle } from "../../ui";
import { errorText, useHubCall, useRefetch } from "../settings/hub";
import { RowMenu, SettingsRow } from "../settings/parts";
import settings from "../settings/settings.module.css";
import { localZone, when } from "./model";
import { CHECKIN_ABOUT, CHECKIN_TITLE, checkInInput, checkInLast } from "./watchModel";

const READS = ["automation_list", "automation_runs"] as const;

type Echo = { ok: boolean; text: string };

/** Adds the check-in from New automation's menu; its failure, as one line under the section's rows. */
export function useAddCheckIn(projectRef: ProjectRef | undefined) {
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [requestId] = useState(() => crypto.randomUUID());
  const [problem, setProblem] = useState<string | null>(null);
  const add = () => {
    if (projectRef === undefined) return;
    setProblem(null);
    hubCall("automation_create", checkInInput(projectRef, localZone(), requestId)).then(
      () => refetch([...READS]),
      (e: unknown) => setProblem(errorText(e)),
    );
  };
  return { add, problem };
}

/** The check-in once added: its switch pauses it, its menu checks in now or deletes it (only an admin changes it). */
export function CheckInRow(props: { checkIn: Automation; locked: boolean }) {
  const a = props.checkIn;
  const on = !a.paused;
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [busy, setBusy] = useState(false);
  const [echo, setEcho] = useState<Echo | null>(null);
  const act = (work: () => Promise<Echo | null>) => {
    setBusy(true);
    setEcho(null);
    work().then(
      (done) => {
        setBusy(false);
        setEcho(done);
        refetch([...READS]);
      },
      (e: unknown) => {
        setBusy(false);
        setEcho({ ok: false, text: errorText(e) });
      },
    );
  };
  // Check in now: the same look as the day's, which posts an offer only when something waits.
  const now = () =>
    act(async () => {
      const out = await hubCall("automation_run", { automationId: a.automationId });
      return out.run.state === "running"
        ? { ok: true, text: "Checking in. An offer comes in the chat only if something waits." }
        : { ok: false, text: `Not now: ${out.run.why ?? "skipped"}.` };
    });
  const tz = a.schedule?.tz.trim() ?? "";
  const otherZone = tz !== "" && tz !== localZone();
  const line = on
    ? [otherZone ? `Daily at 09:00 (${tz})` : null, a.nextRunAt ? `Next ${when(a.nextRunAt)}${otherZone ? " your time" : ""}` : null, checkInLast(a)]
        .filter(Boolean)
        .join(" · ")
    : "Paused";
  return (
    <SettingsRow
      reveal="automations.checkin"
      title={CHECKIN_TITLE}
      label={CHECKIN_TITLE}
      hint={CHECKIN_ABOUT}
      line={line}
      data={{ "data-group": "checkin" }}
      control={
        <div className={settings.actions}>
          <Toggle
            aria-label={CHECKIN_TITLE}
            checked={on}
            disabled={busy || props.locked}
            onCheckedChange={(next) =>
              act(async () => {
                await hubCall("automation_pause", { automationId: a.automationId, paused: !next });
                return null;
              })
            }
          />
          <RowMenu
            label={CHECKIN_TITLE}
            disabled={busy}
            items={[
              ...(on ? [{ label: "Check in now", onSelect: now }] : []),
              ...(props.locked
                ? []
                : [
                    {
                      label: "Delete",
                      danger: true,
                      onSelect: () =>
                        act(async () => {
                          await hubCall("automation_delete", { automationId: a.automationId });
                          return null;
                        }),
                    },
                  ]),
            ]}
          />
        </div>
      }
    >
      <div role="status">
        {echo ? (
          <Text size="xs" tone={echo.ok ? "quiet" : "danger"}>
            {echo.text}
          </Text>
        ) : null}
      </div>
    </SettingsRow>
  );
}
