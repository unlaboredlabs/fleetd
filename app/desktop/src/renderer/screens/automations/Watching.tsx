// The Automations tab's Watching group: the bot's watchers, each a look at one thing (about its software, where it has a
// repo) on a schedule that says one line in the chat only when something is off. A row is what it watches, then how often
// and its last day's cost, with its on switch; + adds one (a preset the bot can have, or one sentence). Its menu looks
// now, edits how often, shows its runs, and deletes it. Watchers think with the bot's Agents pick (Settings › AI).
import { memo, useState } from "react";
import type { Automation, AutomationWatch, KnownWatchEvery, KnownWatchKind, ProjectRef, WatchKind } from "../../../shared/contracts";
import { Button, Dialog, Field, Input, Segmented, Text, Toggle } from "../../ui";
import { errorText, useHubCall, useRefetch } from "../settings/hub";
import { ListDetail } from "../settings/ListDetail";
import { AddButton, GroupNote, RowMenu, SettingsRow, SettingsSection } from "../settings/parts";
import { BOT_ADMIN_ONLY, useBotLocked } from "../settings/botAdmin";
import settings from "../settings/settings.module.css";
import { localZone } from "./model";
import { Runs } from "./Runs";
import s from "./automations.module.css";
import { EVERY_OPTIONS, kindLabel, offered, SENTENCE_MAX, sentenceProblem, watchersAbout, watcherInput, watchLine } from "./watchModel";

const READS = ["automation_list", "automation_runs"] as const;

export function Watching(props: { projectRef: ProjectRef; watchers: Automation[]; watchable: WatchKind[] | undefined }) {
  const [editing, setEditing] = useState<string | null>(null);
  const kinds = offered(props.watchable, props.watchers);
  // A member sees the watchers and looks now; only an admin makes, changes or stops one.
  const locked = useBotLocked();
  // A new or changed watcher is its own page in the list's place (ListDetail.tsx).
  const edited = editing === null || editing === "new" ? undefined : props.watchers.find((w) => w.automationId === editing);
  const editor =
    editing === null || (editing !== "new" && edited === undefined)
      ? null
      : {
          title: edited === undefined ? "New watcher" : `Edit ${edited.name}`,
          screen: "settings.automations.watcher",
          children:
            edited === undefined ? (
              <Editor key="new" projectRef={props.projectRef} kinds={kinds} onClose={() => setEditing(null)} />
            ) : (
              <Editor key={edited.automationId} projectRef={props.projectRef} watcher={edited} kinds={[edited.watch?.kind as KnownWatchKind]} onClose={() => setEditing(null)} />
            ),
        };
  return (
    <SettingsSection
      title="Watching"
      hint={watchersAbout(props.watchable)}
      intro={locked ? BOT_ADMIN_ONLY : undefined}
      aside={locked ? undefined : <AddButton label="New watcher" disabled={kinds.length === 0} onClick={() => setEditing("new")} />}
      data={{ "data-group": "watching" }}
    >
      {props.watchers.length === 0 ? <GroupNote>Nothing watched yet.</GroupNote> : null}
      {props.watchers.length === 0 ? null : (
        <ul className={s.list} aria-label="Watchers">
          {props.watchers.map((w) => (
            <li key={w.automationId}>
              <Row watcher={w} locked={locked} onEdit={() => setEditing(w.automationId)} />
            </li>
          ))}
        </ul>
      )}
      {editor !== null ? <ListDetail back="Automations" onBack={() => setEditing(null)} detail={editor} /> : null}
    </SettingsSection>
  );
}

/** One watcher: its name, its line, its switch and menu; its runs as a page of their own when opened. */
const Row = memo(function Row(props: { watcher: Automation; locked: boolean; onEdit: () => void }) {
  const a = props.watcher;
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
  const looking = a.lastRun?.state === "running";
  return (
    <SettingsRow
      title={
        <>
          {a.name}
          {looking ? (
            <Text size="sm" tone="accent" className={s.state}>
              Looking
            </Text>
          ) : null}
        </>
      }
      label={a.name}
      data={{ "data-watcher": a.automationId }}
      line={watchLine(a)}
      control={
        <div className={settings.actions}>
          <Toggle
            aria-label={`Watch ${a.name}`}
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
              {
                label: "Look now",
                onSelect: () =>
                  act(async () => {
                    const out = await hubCall("automation_run", { automationId: a.automationId });
                    return out.run.state === "running" ? "Looking. It speaks in the chat only if something is off." : `Not now: ${out.run.why ?? "skipped"}.`;
                  }),
              },
              ...(props.locked ? [] : [{ label: "Edit", onSelect: props.onEdit }]),
              { label: "Runs", onSelect: () => setHistory(true) },
              ...(props.locked ? [] : [{ label: "Delete", onSelect: () => setDeleting(true), danger: true }]),
            ]}
          />
        </div>
      }
    >
      {echo ? (
        <div role="status">
          <Text size="xs" tone={echo.ok ? "quiet" : "danger"}>
            {echo.text}
          </Text>
        </div>
      ) : null}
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
          title={`Stop watching ${a.name}?`}
          description="It stops looking, and its run history goes. What it said in the chat stays."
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

/** A new watcher (what to watch, how often) or one being edited (how often). */
function Editor(props: { projectRef: ProjectRef; watcher?: Automation; kinds: KnownWatchKind[]; onClose: () => void }) {
  const w = props.watcher;
  const [kind, setKind] = useState<KnownWatchKind>(((w?.watch?.kind as KnownWatchKind | undefined) ?? props.kinds[0]) ?? "other");
  const [sentence, setSentence] = useState("");
  const [every, setEvery] = useState<KnownWatchEvery>((w?.watch?.every as KnownWatchEvery | undefined) ?? (kind === "other" ? "hour" : "15m"));
  const [requestId] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const problem = w ? undefined : sentenceProblem(kind, sentence);
  // An older app's own profile on it is dropped: the hub runs every watcher on the bot's Agents pick.
  const watch: AutomationWatch = { kind, every };

  const save = () => {
    setTried(true);
    if (problem !== undefined) return;
    setBusy(true);
    setError(null);
    const work = w
      ? hubCall("automation_update", { automationId: w.automationId, watch })
      : hubCall("automation_create", watcherInput(watch, sentence, props.projectRef, localZone(), requestId));
    work.then(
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
    // The page it opens on names it (New watcher, Edit …).
    <SettingsSection bare title="What it watches">
      {/* A pick of one (Something else alone, as on a bot with no repo) isn't a choice: no switch. */}
      {w || props.kinds.length < 2 ? null : (
        <Segmented<KnownWatchKind> label="Watch" options={props.kinds.map((k) => ({ value: k, label: kindLabel(k) }))} value={kind} onChange={setKind} />
      )}
      {!w && kind === "other" ? (
        <Field label="What to watch" error={tried ? problem : undefined}>
          <Input
            value={sentence}
            maxLength={SENTENCE_MAX}
            placeholder="Watch the checkout errors in Sentry"
            autoFocus
            onChange={(e) => setSentence(e.target.value)}
          />
        </Field>
      ) : null}
      <Segmented<KnownWatchEvery> label="How often" options={EVERY_OPTIONS} value={every} onChange={setEvery} />
      <div className={settings.actions}>
        <Button variant="primary" disabled={busy} onClick={save}>
          {busy ? "Saving…" : w ? "Save" : "Watch"}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={props.onClose}>
          Cancel
        </Button>
      </div>
      <div role="status">{error ? <Text tone="danger">{error}</Text> : null}</div>
    </SettingsSection>
  );
}
