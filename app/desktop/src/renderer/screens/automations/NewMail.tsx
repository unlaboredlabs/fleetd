// New mail in the Automations tab: a row like the Daily check-in's, with its on switch, which mail it hears about and
// the last one it handled, and the form that makes or changes it (account, which mail, what to do). The hub does the
// rest: a mail that needs the person comes as one chat message with a draft, and every other stays in the row's runs.
import { memo, useState } from "react";
import type { Automation, MailAccount, ProjectRef } from "../../../shared/contracts";
import { Button, Field, Input, preloadOnReach, Segmented, Select, Text, Textarea } from "../../ui";
import { useEveryone } from "../admin/role";
import { ConnectionsSheet } from "../connections/sheet";
import { openConnections } from "../connections/state";
import { errorText, useHubCall, useRefetch } from "../settings/hub";
import { GroupNote, SettingsSection } from "../settings/parts";
import settings from "../settings/settings.module.css";
import { accountWord, MAIL_ABOUT, type MailDraft, mailDraft, mailInput, mailProblems, mailState, mailUpdate, WHICH, type Which, whichWord } from "./mailModel";
import { PROMPT_MAX } from "./model";
import { LookRow, READS } from "./rowParts";

/** One automation new mail starts. */
export const MailRow = memo(function MailRow(props: { automation: Automation; accounts: MailAccount[]; locked: boolean; onEdit: () => void }) {
  const a = props.automation;
  return (
    <LookRow
      automation={a}
      locked={props.locked}
      onEdit={props.onEdit}
      runningWord="Reading"
      hint={MAIL_ABOUT}
      data={{ "data-automation": a.automationId }}
      line={
        <>
          {[whichWord(a.mail ?? {}), accountWord(a.mail?.account, props.accounts)].filter(Boolean).join(" · ")}
          <br />
          {/* Off by itself is for the person to put right. */}
          <Text size="xs" tone={a.paused && a.note !== undefined ? "warning" : "quiet"}>
            {mailState(a)}
          </Text>
        </>
      }
      switchLabel={a.name}
      looks={!a.paused}
      lookingWords="Looking. It speaks in the chat only if a mail needs you."
      deleteTitle={`Delete ${a.name}?`}
      deleteWords="The bot hears about no more mail through it, and its run history goes. Drafts it saved and what it said in the chat stay."
    />
  );
});

/** New mail for the bot, or one being edited: the account when there are several, which mail, and what to do with it. */
export function MailEditor(props: { projectRef: ProjectRef; automation?: Automation; accounts: MailAccount[]; onClose: () => void }) {
  const a = props.automation;
  const [draft, setDraft] = useState<MailDraft>(() => mailDraft(a, props.accounts));
  const [requestId] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const everyone = useEveryone();
  const issues = mailProblems(draft);
  const shown = tried ? issues : {};
  const set = (patch: Partial<MailDraft>) => setDraft({ ...draft, ...patch });

  if (props.accounts.length === 0) {
    return (
      <SettingsSection title="Which mail" hint={MAIL_ABOUT}>
        <GroupNote
          action={
            <Button size="sm" variant="quiet" onClick={openConnections} data-opens="connections" {...preloadOnReach(ConnectionsSheet)}>
              Open Connections
            </Button>
          }
        >
          This bot has no Google account to read. Connect one, or give it one that is connected.
        </GroupNote>
      </SettingsSection>
    );
  }

  // The account it was on stays in the list when the bot can't use it any more, so the pick shows what it is.
  const accounts = draft.account === undefined || props.accounts.some((x) => x.name === draft.account) ? props.accounts : [...props.accounts, { name: draft.account }];
  const save = () => {
    setTried(true);
    if (Object.keys(issues).length > 0) return;
    setBusy(true);
    setError(null);
    const work = async () => {
      const update = a ? mailUpdate(a, draft) : undefined;
      if (update === undefined) await hubCall("automation_create", mailInput(draft, props.projectRef, requestId));
      else if (update !== null) await hubCall("automation_update", update);
    };
    work().then(
      () => {
        setBusy(false);
        refetch([...READS]);
        props.onClose();
      },
      (e: unknown) => {
        setBusy(false);
        setError(errorText(e));
      },
    );
  };

  return (
    // The page it opens on names it (New mail, Edit …).
    <SettingsSection bare title="Which mail" hint={MAIL_ABOUT}>
      {accounts.length < 2 ? null : (
        <Field label="Account">
          <Select value={draft.account} onValueChange={(account) => set({ account })} options={accounts.map((x) => ({ value: x.name, label: x.account ?? x.name }))} />
        </Field>
      )}
      <Segmented<Which> label="Which mail" options={WHICH} value={draft.which} onChange={(which) => set({ which })} />
      {draft.which === "primary" ? (
        <Text size="sm" tone="quiet">
          {`What Gmail puts in Primary${accounts.length === 1 && accounts[0]?.account !== undefined ? ` for ${accounts[0].account}` : ""}: no promotions, social mail or updates.`}
        </Text>
      ) : null}
      {draft.which === "from" ? (
        <Field label="From" description="Addresses or whole domains, with commas between them." error={shown.which}>
          <Input value={draft.from} placeholder="anna@example.com, example.org" autoFocus autoCapitalize="none" spellCheck={false} onChange={(e) => set({ from: e.target.value })} />
        </Field>
      ) : null}
      {draft.which === "search" ? (
        <Field label="Search" description="As you would type it in Gmail." error={shown.which}>
          <Input mono value={draft.search} placeholder="label:invoices" autoFocus autoCapitalize="none" spellCheck={false} onChange={(e) => set({ search: e.target.value })} />
        </Field>
      ) : null}
      <Field label="What to do" description="It saves drafts and never sends one until you say so." error={shown.prompt}>
        <Textarea value={draft.prompt} minRows={3} maxRows={10} maxLength={PROMPT_MAX} onChange={(e) => set({ prompt: e.target.value })} />
      </Field>
      {everyone === undefined ? null : (
        <Text size="sm" tone="quiet">
          {`${everyone} can read this bot's chat, so also what it says about this mail.`}
        </Text>
      )}
      <div className={settings.actions}>
        <Button variant="primary" disabled={busy} onClick={save}>
          {busy ? "Saving…" : "Save"}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={props.onClose}>
          Cancel
        </Button>
      </div>
      <div role="status">{error ? <Text tone="danger">{error}</Text> : null}</div>
    </SettingsSection>
  );
}
