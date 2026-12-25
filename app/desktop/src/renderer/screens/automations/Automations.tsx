// Settings → Projects › Automations: one project's watchers (Watching.tsx) at the top, then its automations (the project picked in the sidebar), each a prompt the project's lead runs on a schedule, from a
// webhook or on Run now. Each run opens an order the lead starts on its own; reviews, the merge train and approvals
// still apply. A person makes, edits, pauses, runs and deletes them here and reads their runs, each linked to its
// order. A webhook URL holds its secret, so the hub returns it only when it is made or rotated: shown once, here.
// The nightly memory refresh isn't one of them: it is on the project's Memory, beside the memory it tidies.
// New automation (+) offers the Daily check-in (CheckIn.tsx) and New mail (NewMail.tsx) as presets beside one of your
// own: added, they are the first rows of Automations.
import { memo, useEffect, useState } from "react";
import type { Automation, ProjectRef } from "../../../shared/contracts";
import { Button, Dialog, Field, Input, Segmented, Switch, Text, Textarea, copyText, type TextTone } from "../../ui";
import { useToolQuery } from "../../src/data/react";
import { parseScope, projectRefOf, type Scope } from "../settings/editor";
import { errorText, useHubCall, useLive, useRefetch, useShown } from "../settings/hub";
import { ListDetail } from "../settings/ListDetail";
import { AddMenu, GroupNote, PageHead, RowMenu, scopeName, SettingsRow, SettingsSection, useProjects } from "../settings/parts";
import { BOT_ADMIN_ONLY, useBotLocked } from "../settings/botAdmin";
import { replaceRoute, type SettingsRoute } from "../settings/route";
import settings from "../settings/settings.module.css";
import { describeCron } from "./cron";
import {
  NAME_MAX,
  PROMPT_MAX,
  createInput,
  draftOf,
  emptyDraft,
  hasProblems,
  localZone,
  nextRunLine,
  onceLine,
  problems,
  runChip,
  triggersLine,
  updateInput,
  withWhen,
  when,
  type Draft,
} from "./model";
import s from "./automations.module.css";
import { Runs } from "./Runs";
import { isCheckIn, isWatcher } from "./watchModel";
import { CheckInRow, useAddCheckIn } from "./CheckIn";
import { isMail, MAIL_TITLE } from "./mailModel";
import { MailEditor, MailRow } from "./NewMail";
import { Watching } from "./Watching";

const READS = ["automation_list", "automation_runs"] as const;

export function Automations({ route }: { route: SettingsRoute }) {
  const live = useLive();
  const shown = useShown();
  const projects = useProjects();
  const picked = route.for ? parseScope(route.for) : null;
  const project: Scope | null = picked?.kind === "project" ? picked : null;
  const ref = project ? projectRefOf(project) : undefined;
  const list = useToolQuery("automation_list", { projectRef: ref ?? { machineId: "", projectId: "" } }, { enabled: live && ref !== undefined });
  const [editing, setEditing] = useState<string | null>(null);
  const [url, setUrl] = useState<{ name: string; url: string } | null>(null);
  // A member sees them and runs one now; only an admin makes, changes, pauses or deletes one.
  const locked = useBotLocked();
  const checkIn = useAddCheckIn(ref);

  useEffect(() => {
    replaceRoute({ tab: "automations", for: route.for });
  }, [route.for]);

  if (!shown) {
    return (
      <div className={settings.scroll} data-screen="settings.automations">
        <div className={settings.column}>
          <PageHead title="Automations" />
          <SettingsSection>
            <GroupNote>Not connected. Connect to a workspace to see its automations.</GroupNote>
          </SettingsSection>
        </div>
      </div>
    );
  }

  const all = list.data?.automations ?? [];
  const automations = [...all.filter(isMail), ...all.filter((a) => a.watch === undefined && !isMail(a))];
  const mailAccounts = list.data?.mailAccounts;
  const daily = all.find(isCheckIn);
  const name = project ? scopeName(project, projects) : null;
  // A new or changed automation is its own page in this one's place (ListDetail.tsx).
  const edited = automations.find((a) => a.automationId === editing);
  const mail = editing === "mail" || edited?.mail !== undefined;
  const editor =
    ref === undefined || editing === null || (editing !== "new" && editing !== "mail" && edited === undefined)
      ? null
      : {
          title: edited !== undefined ? `Edit ${edited.name}` : mail ? MAIL_TITLE : "New automation",
          screen: "settings.automations.editor",
          children: mail ? (
            <MailEditor key={editing} projectRef={ref} accounts={mailAccounts ?? []} {...(edited === undefined ? {} : { automation: edited })} onClose={() => setEditing(null)} />
          ) : (
            <Editor key={editing} projectRef={ref} {...(edited === undefined ? {} : { automation: edited })} onClose={() => setEditing(null)} onUrl={(u) => setUrl(u)} />
          ),
        };
  return (
    <div className={settings.scroll} data-screen="settings.automations">
      <div className={settings.column}>
        <PageHead title="Automations" />
        {url ? <WebhookUrl {...url} onDone={() => setUrl(null)} /> : null}
        {ref && list.data ? <Watching projectRef={ref} watchers={all.filter(isWatcher)} watchable={list.data.watchable} /> : null}
        <SettingsSection
          title={ref && list.data ? "Automations" : undefined}
          intro={locked && ref ? BOT_ADMIN_ONLY : undefined}
          aside={
            locked ? undefined : (
              <AddMenu
                label="New automation"
                disabled={!ref}
                items={[
                  // Offered until the bot has one: a bot checks in once a day at most.
                  ...(daily !== undefined || list.data === undefined ? [] : [{ label: "Daily check-in", onSelect: checkIn.add }]),
                  // An older hub names no accounts: it can't hear of mail.
                  ...(mailAccounts === undefined ? [] : [{ label: `${MAIL_TITLE}…`, onSelect: () => setEditing("mail") }]),
                  { label: "Your own…", onSelect: () => setEditing("new") },
                ]}
              />
            )
          }
        >
          {list.isLoadingError ? (
            <SettingsRow
              title={<Text tone="danger">{errorText(list.error)}</Text>}
              label="Couldn't read the automations"
              control={<Button onClick={() => void list.refetch()}>Try again</Button>}
            />
          ) : null}
          {daily ? <CheckInRow checkIn={daily} locked={locked} /> : null}
          {checkIn.problem === null ? null : <GroupNote tone="danger">{checkIn.problem}</GroupNote>}
          {list.data && automations.length === 0 && !daily ? <GroupNote>{name ? `${name} has no automations yet.` : "Pick a bot."}</GroupNote> : null}
          {list.data === undefined && !list.isLoadingError && ref ? <GroupNote>Loading automations…</GroupNote> : null}
          {automations.length === 0 ? null : (
            <ul className={s.list} aria-label="Automations">
              {automations.map((a) => (
                <li key={a.automationId}>
                  {isMail(a) ? (
                    <MailRow automation={a} accounts={mailAccounts ?? []} locked={locked} onEdit={() => setEditing(a.automationId)} />
                  ) : (
                    <Card automation={a} locked={locked} onEdit={() => setEditing(a.automationId)} onUrl={(u) => setUrl(u)} />
                  )}
                </li>
              ))}
            </ul>
          )}
        </SettingsSection>
        {editor !== null ? <ListDetail back="Automations" onBack={() => setEditing(null)} detail={editor} /> : null}
      </div>
    </div>
  );
}

/** A webhook URL the hub just made: shown once, with Copy. */
function WebhookUrl(props: { name: string; url: string; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <SettingsSection title="Webhook URL">
      <SettingsRow
        title={`Webhook URL for ${props.name}`}
        lineTone="warning"
        hint="POST to it to start a run with the request body as context. Rotate makes a new one and the old one stops working."
        line="It holds a secret and is shown only now: copy it."
      >
        <div data-text="code">
          <Input mono readOnly value={props.url} aria-label="Webhook URL" onFocus={(e) => e.currentTarget.select()} />
        </div>
        <div className={settings.actions}>
          <Button variant="primary" onClick={() => void copyText(props.url).then(() => setCopied(true))}>
            {copied ? "Copied" : "Copy"}
          </Button>
          <Button variant="ghost" onClick={props.onDone}>
            Done
          </Button>
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}

/** One automation: its triggers, state and last run, its actions, and (opened) its runs. */
const Card = memo(function Card(props: { automation: Automation; locked: boolean; onEdit: () => void; onUrl: (u: { name: string; url: string }) => void }) {
  const a = props.automation;
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [busy, setBusy] = useState(false);
  const [echo, setEcho] = useState<{ ok: boolean; text: string } | null>(null);
  const [history, setHistory] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const act = (work: () => Promise<string | null>) => {
    setBusy(true);
    setEcho(null);
    work().then(
      (done) => {
        setBusy(false);
        if (done) setEcho({ ok: true, text: done });
        refetch([...READS]);
      },
      (e: unknown) => {
        setBusy(false);
        setEcho({ ok: false, text: errorText(e) });
      },
    );
  };

  const last = a.lastRun;
  const running = last?.state === "running";
  // Its state is its word, coloured: never a chip or a dot.
  const state: { word: string; tone: TextTone } | null = a.paused
    ? { word: "Paused", tone: "quiet" }
    : running
      ? { word: "Running", tone: "accent" }
      : a.doneAt
        ? { word: "Done", tone: "success" }
        : null;
  return (
    <SettingsRow
      title={
        <>
          {a.name}
          {state === null ? null : (
            <Text size="sm" tone={state.tone} className={s.state}>
              {state.word}
            </Text>
          )}
        </>
      }
      label={a.name}
      data={{ "data-automation": a.automationId }}
      line={
        <>
          {triggersLine(a)}
          <br />
          {[
            a.paused ? null : nextRunLine(a),
            last ? `Last run ${when(last.at)}: ${runChip(last).label.toLowerCase()}` : "Not run yet",
          ]
            .filter(Boolean)
            .join(" · ")}
        </>
      }
    >
      <div className={settings.actions}>
        <Button
          disabled={busy}
          onClick={() =>
            act(async () => {
              const out = await hubCall("automation_run", { automationId: a.automationId });
              return out.run.workstreamId ? "Running. Follow it in the chat." : `Not run: ${out.run.why ?? "skipped"}.`;
            })
          }
        >
          Run now
        </Button>
        <Button variant="ghost" onClick={() => setHistory(true)}>
          Runs
        </Button>
        {props.locked ? null : (
          <RowMenu
            label={a.name}
            disabled={busy}
            items={[
              {
                label: a.paused ? "Resume" : "Pause",
                onSelect: () =>
                  act(async () => {
                    await hubCall("automation_pause", { automationId: a.automationId, paused: !a.paused });
                    return null;
                  }),
              },
              { label: "Edit", onSelect: props.onEdit },
              ...(a.webhook
                ? [
                    {
                      label: "Rotate webhook URL",
                      onSelect: () =>
                        act(async () => {
                          const out = await hubCall("automation_rotate", { automationId: a.automationId });
                          props.onUrl({ name: a.name, url: out.webhookUrl });
                          return null;
                        }),
                    },
                  ]
                : []),
              { label: "Delete", onSelect: () => setDeleting(true), danger: true },
            ]}
          />
        )}
      </div>
      <div role="status">
        {echo ? (
          <Text size="xs" tone={echo.ok ? "quiet" : "danger"}>
            {echo.text}
          </Text>
        ) : null}
      </div>
      {/* Its runs are a page of their own in the list's place (ListDetail.tsx). */}
      {history ? (
        <ListDetail
          back="Automations"
          onBack={() => setHistory(false)}
          detail={{ title: `${a.name}: runs`, screen: "settings.automations.runs", children: <SettingsSection title="Run history"><Runs automationId={a.automationId} projectRef={a.projectRef} /></SettingsSection> }}
        />
      ) : null}
      {deleting ? (
        <Dialog
          open
          onOpenChange={(open) => !open && setDeleting(false)}
          title={`Delete ${a.name}?`}
          description="Its schedule and webhook stop, and its run history goes. Orders its runs opened stay."
          footer={
            <>
              <Button onClick={() => setDeleting(false)}>Keep it</Button>
              <Button
                variant="danger"
                onClick={() => {
                  setDeleting(false);
                  act(async () => {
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
      ) : null}
    </SettingsRow>
  );
});

const WHEN = [
  { value: "repeats", label: "Repeats" },
  { value: "once", label: "Once" },
] as const;

/** A new automation, or one being edited: name, prompt, schedule (repeating on a cron, or once) with its preview, webhook. */
function Editor(props: { projectRef: ProjectRef; automation?: Automation; onClose: () => void; onUrl: (u: { name: string; url: string }) => void }) {
  const a = props.automation;
  const [draft, setDraft] = useState<Draft>(() => (a ? draftOf(a, localZone()) : emptyDraft(localZone())));
  const [requestId] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const issues = problems(draft);
  const shown = tried ? issues : {};
  const here = localZone();
  const preview = draft.scheduled && draft.at === undefined ? describeCron(draft.cron, draft.tz, here) : null;
  const set = (patch: Partial<Draft>) => setDraft({ ...draft, ...patch });

  const save = () => {
    setTried(true);
    if (hasProblems(issues)) return;
    setBusy(true);
    setError(null);
    const work = async () => {
      if (!a) {
        const out = await hubCall("automation_create", createInput(draft, props.projectRef, requestId));
        if (out.webhookUrl) props.onUrl({ name: out.automation.name, url: out.webhookUrl });
        return;
      }
      const input = updateInput(a, draft);
      if (!input) return;
      const out = await hubCall("automation_update", input);
      if (out.webhookUrl) props.onUrl({ name: out.automation.name, url: out.webhookUrl });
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
    <SettingsSection bare
      // The page it opens on names it (New automation, Edit …).
      title="What it does and when"
      hint="Something the lead does on a schedule or from a webhook. Reviews and approvals still apply. A run missed while the workspace is down runs once when it is back."
    >
      <Field label="Name" error={shown.name}>
        <Input value={draft.name} maxLength={NAME_MAX} placeholder="Weekly dependency check" onChange={(e) => set({ name: e.target.value })} />
      </Field>
      <Field label="Prompt" error={shown.prompt}>
        <Textarea
          value={draft.prompt}
          minRows={4}
          maxRows={14}
          maxLength={PROMPT_MAX}
          placeholder="Check the dependencies for updates and open one PR with the safe ones."
          onChange={(e) => set({ prompt: e.target.value })}
        />
      </Field>
      <Switch label="On a schedule" checked={draft.scheduled} onCheckedChange={(on) => set({ scheduled: on })} />
      {draft.scheduled ? (
        <>
          <Segmented<"repeats" | "once">
            label="When"
            options={WHEN}
            value={draft.at === undefined ? "repeats" : "once"}
            onChange={(when) => setDraft(withWhen(draft, when, new Date()))}
          />
          <div className={s.scheduleRow}>
            {draft.at === undefined ? (
              <Field label="Cron" description="Minute, hour, day of month, month, day of week." error={shown.cron}>
                <Input mono value={draft.cron} onChange={(e) => set({ cron: e.target.value })} />
              </Field>
            ) : (
              <Field label="Once at" description="It runs once, then it's done. A new time runs it again." error={shown.cron}>
                <Input type="datetime-local" value={draft.at} onChange={(e) => set({ at: e.target.value })} />
              </Field>
            )}
          </div>
          <Text size="sm" tone={preview === null || preview.ok ? "default" : "danger"} aria-label="Schedule preview">
            {preview ? (preview.ok ? preview.text : shown.cron === undefined ? preview.error : null) : draft.at !== undefined ? onceLine(draft.at, draft.tz, here) : null}
          </Text>

        </>
      ) : null}
      <Switch
        label="Webhook"
        description={a?.webhook ? "Off removes its URL." : "A URL to POST to, shown once when you save."}
        checked={draft.webhook}
        onCheckedChange={(on) => set({ webhook: on })}
      />
      <div className={settings.actions}>
        <Button variant="primary" disabled={busy} onClick={save}>
          {busy ? "Saving…" : a ? "Save" : "Create"}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={props.onClose}>
          Cancel
        </Button>
      </div>
      <div role="status">{error ? <Text tone="danger">{error}</Text> : null}</div>
    </SettingsSection>
  );
}
