// An automation's or a watcher's runs, newest first: when, what started it, its state, and the message it wrote in the
// chat (its first line, which opens it there) or why it was skipped or failed. A run of new mail lists what it read.
import type { ProjectRef } from "../../../shared/contracts";
import { StatusChip, Text } from "../../ui";
import { useToolQuery } from "../../src/data/react";
import { errorText } from "../settings/hub";
import { messageRoute, runChip, runNote, triggerWord, when } from "./model";
import { dollars } from "./watchModel";
import { runMailWord } from "./mailModel";
import { useHref } from "../shell/navigation";
import s from "./automations.module.css";

/** Of the mail one run read, those listed under it: the ones that need the person first. */
const MAILS_SHOWN = 10;

/** Its runs, newest first, each with its trigger, state, its message in the chat, and a watcher's cost. */
export function Runs({ automationId, projectRef }: { automationId: string; projectRef: ProjectRef }) {
  const href = useHref();
  const runs = useToolQuery("automation_runs", { automationId, limit: 30 });
  if (runs.isError) return <Text tone="danger">{errorText(runs.error)}</Text>;
  if (runs.data === undefined) return <Text tone="quiet">Loading runs…</Text>;
  if (runs.data.runs.length === 0) return <Text tone="quiet">No runs yet.</Text>;
  return (
    <ul className={s.runs} aria-label="Runs">
      {runs.data.runs.map((r) => {
        const chip = runChip(r);
        // A watcher's look shows what it cost beside what it said.
        const cost = r.noPrice === true ? "No price" : r.costUsd !== undefined && r.costUsd > 0 ? dollars(r.costUsd) : null;
        const note = runNote(r);
        return (
          <li key={r.runId} className={s.run}>
            <Text size="xs">{when(r.at)}</Text>
            <Text size="xs" tone="quiet">
              {triggerWord(r.trigger)}
            </Text>
            <StatusChip tone={chip.tone} inRow>
              {chip.label}
            </StatusChip>
            {/* What it said, on one line: its message's first line opens the message in the chat. */}
            <Text size="xs" tone="quiet" className={s.said}>
              {note !== null && r.messageId !== undefined ? (
                <a className={s.saidLink} href={href(messageRoute(projectRef, r.messageId))} title={`${note}\nOpen in the chat`}>
                  {note}
                </a>
              ) : (
                note
              )}
              {note !== null && cost !== null ? " · " : null}
              {cost}
            </Text>
            {r.mails === undefined || r.mails.length === 0 ? null : (
              <ul className={s.mails} aria-label="Mail">
                {[...r.mails]
                  .sort((x, y) => Number(y.finding !== undefined) - Number(x.finding !== undefined))
                  .slice(0, MAILS_SHOWN)
                  .map((m) => (
                  <li key={m.messageId}>
                    <Text size="xs" tone="quiet" className={s.mail}>
                      {runMailWord(m)}
                    </Text>
                  </li>
                ))}
                {r.mails.length > MAILS_SHOWN ? (
                  <li>
                    <Text size="xs" tone="quiet">{`${String(r.mails.length - MAILS_SHOWN)} more`}</Text>
                  </li>
                ) : null}
              </ul>
            )}
          </li>
        );
      })}
    </ul>
  );
}
