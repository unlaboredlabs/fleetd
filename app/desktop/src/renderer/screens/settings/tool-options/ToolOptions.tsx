// Settings › AI & models › Flags and variables: one line at the page's end opens the coding tools, and each tool its own
// flags and variables. An owner or admin types any flag that isn't fleetd's own; saving starts the tool with them once
// and keeps nothing it didn't start with. A value is typed, never shown again. Everyone else reads flags and names.
import { X } from "lucide-react";
import { useState } from "react";
import type { ToolOptionsEntry } from "../../../../shared/contracts";
import { Button, Input, SecretInput, Text, Textarea, toast } from "../../../ui";
import { when } from "../../live/when";
import { useNow } from "../../live";
import { useMachineName } from "../GoogleSignIn";
import { errorText } from "../hub";
import { NOT_SAVED, useKept, useUnsaved } from "../kept";
import { ListDetail, type Detail } from "../ListDetail";
import { AddButton, GroupNote, Notice, SettingsList, SettingsListRow, SettingsSection } from "../parts";
import { useServesOptions, useSaveOptions, useToolOptions } from "./data";
import { changed, countOf, draftOf, leftOut, listed, problemsOf, savedAs, wrongAt, type Draft, type Row } from "./model";
import e from "../endpoints/endpoints.module.css";
import o from "./toolOptions.module.css";

const TITLE = "Flags and variables";
const KEPT = "tool-options/";
// A tool's running save, and what the last one failed with: kept while its page is left, as what was typed is.
const RUNNING = "tool-options-running/";
const FAILED = "tool-options-failed/";
const line = { "data-line": "", "data-models": "" } as const;

export function ToolOptions() {
  const served = useServesOptions();
  const { tools, canEdit, error } = useToolOptions(served);
  const unsaved = useUnsaved();
  // "list", or the tool whose page is open over it.
  const [at, setAt] = useState<string | null>(null);
  if (!served) return null;
  const tool = tools.find((t) => t.tool === at);
  const left = tools.reduce((n, t) => n + leftOut(t), 0);
  const detail: Detail | null =
    at === null
      ? null
      : tool !== undefined
        ? { title: tool.name, screen: "settings.ai.options.tool", children: canEdit ? <ToolForm key={tool.tool} entry={tool} /> : <ToolRead entry={tool} /> }
        : {
            title: TITLE,
            screen: "settings.ai.options",
            children: (
              <SettingsSection title="Coding tools" hint="What fleetd starts each tool with beside its own, for leads, agents and reviewers of every bot.">
                {error === undefined ? null : <GroupNote tone="danger">{`Couldn't read them: ${errorText(error)}`}</GroupNote>}
                <SettingsList label="Coding tools">
                  {tools.map((t) => (
                    <SettingsListRow key={t.tool} name={t.name} label={t.name} state={unsaved(KEPT + t.tool) ? NOT_SAVED : undefined} controls={<End entry={t} />} open={{ onClick: () => setAt(t.tool) }} data={line} />
                  ))}
                </SettingsList>
              </SettingsSection>
            ),
          };
  return (
    <SettingsSection reveal="ai.options">
      <SettingsList label={TITLE}>
        <SettingsListRow
          name={TITLE}
          label={TITLE}
          hint="Command-line flags and environment variables of your own for Claude Code, Codex and the other coding tools."
          state={unsaved(KEPT) ? NOT_SAVED : undefined}
          controls={left === 0 ? undefined : <Text size="sm" tone="warning">{`${String(left)} left out`}</Text>}
          open={{ onClick: () => setAt("list") }}
          data={line}
        />
      </SettingsList>
      <ListDetail back={tool === undefined ? "AI & models" : TITLE} onBack={() => setAt(tool === undefined ? null : "list")} onClose={() => setAt(null)} detail={detail} />
    </SettingsSection>
  );
}

function End({ entry }: { entry: ToolOptionsEntry }) {
  const left = leftOut(entry);
  if (left > 0)
    return (
      <Text size="sm" tone="warning">
        {`${String(left)} left out`}
      </Text>
    );
  return <span className={e.ends}>{countOf(entry)}</span>;
}

/** What a tool started without, by computer, and the values a computer has yet to get. */
function Notices({ entry }: { entry: ToolOptionsEntry }) {
  const machine = useMachineName();
  const now = useNow(true, 30_000);
  const lacking = entry.variables.filter((v) => v.missingOn !== undefined);
  return (
    <>
      {entry.dropped?.map((d) => (
        <Notice key={d.machineId} tone="warning">{`On ${machine(d.machineId)}, ${entry.name} no longer takes ${listed(d.names)}, so it starts without ${d.names.length === 1 ? "it" : "them"} (${when(d.at, now)}).`}</Notice>
      ))}
      {lacking.map((v) => (
        <Notice key={v.name} tone="warning">{`${listed((v.missingOn ?? []).map(machine))} ${v.missingOn?.length === 1 ? "doesn't" : "don't"} have ${v.name}'s value yet, so ${entry.name} starts without it there.`}</Notice>
      ))}
    </>
  );
}

function ToolRead({ entry }: { entry: ToolOptionsEntry }) {
  return (
    <>
      <Notices entry={entry} />
      <SettingsSection title="Flags">{entry.flags === "" ? <GroupNote>None</GroupNote> : <div className={o.pad}><pre className={o.flags}>{entry.flags}</pre></div>}</SettingsSection>
      <SettingsSection title="Variables">
        {entry.variables.length === 0 ? <GroupNote>None</GroupNote> : <div className={o.pad}><pre className={o.flags}>{entry.variables.map((v) => v.name).join("\n")}</pre></div>}
      </SettingsSection>
    </>
  );
}

function ToolForm({ entry }: { entry: ToolOptionsEntry }) {
  const save = useSaveOptions();
  const [kept, setKept] = useKept<Draft>(KEPT + entry.tool);
  // What stands in the form while it leaves what is saved as it is: a row just added, a space typed. It is nothing to save,
  // so it is kept no longer than the page is open.
  const [idle, setIdle] = useState<Draft | null>(null);
  const draft = kept ?? (idle?.from === savedAs(entry) ? idle : draftOf(entry));
  const edits = changed(draft, entry);
  const clearing = edits !== null && edits.flags.trim() === "" && edits.variables.length === 0;
  // Someone else saved this tool since typing began: theirs isn't replaced unseen.
  const over = kept !== null && kept.from !== savedAs(entry);
  const [left, setLeft] = useState(false);
  const [asked, setAsked] = useState(false);
  const [running, setRunning] = useKept<true>(RUNNING + entry.tool);
  const busy = running !== null;
  const [failed, keepFailed] = useKept<string>(FAILED + entry.tool);
  const setFailed = (text: string | null) => keepFailed(() => text);
  const problems = problemsOf(entry, draft, { flags: left || asked, rows: asked });
  const edit = (next: Partial<Draft>) => {
    setFailed(null);
    const to = { ...draft, ...next };
    const same = changed(to, entry) === null;
    setIdle(same ? to : null);
    setKept(() => (same ? null : to));
  };
  const setRow = (id: number, to: Partial<Row>) => edit({ variables: draft.variables.map((r) => (r.id === id ? { ...r, ...to } : r)) });
  const discard = () => {
    setKept(() => null);
    setIdle(null);
    setFailed(null);
    setAsked(false);
  };
  const run = () => {
    setAsked(true);
    if (edits === null || busy || over || wrongAt(problemsOf(entry, draft, { flags: true, rows: true }))) return;
    setRunning(() => true);
    setFailed(null);
    save(entry.tool, edits)
      .then((out) => {
        if (out.failure !== undefined) return setFailed(`${entry.name} didn't start with these, so nothing was saved. It said: ${out.failure}`);
        discard();
        toast({ title: "Saved", ...(out.next === undefined ? {} : { description: out.next }) });
      })
      .catch((x: unknown) => setFailed(errorText(x)))
      .finally(() => setRunning(() => null));
  };
  return (
    <form
      className={o.form}
      aria-label={`${entry.name}'s flags and variables`}
      aria-busy={busy}
      onSubmit={(ev) => {
        ev.preventDefault();
        run();
      }}
    >
      <Notices entry={entry} />
      <SettingsSection title="Flags" hint={`Added to the ones fleetd starts ${entry.name} with. Everyone in the workspace can read them, so put a secret in a variable.`}>
        <div className={o.pad}>
          <Textarea
            mono
            aria-label="Flags"
            aria-invalid={problems.flags !== undefined || undefined}
            autoComplete="off"
            spellCheck={false}
            placeholder="--name value"
            value={draft.flags}
            readOnly={busy}
            onChange={(ev) => {
              setLeft(false);
              setAsked(false);
              edit({ flags: ev.target.value });
            }}
            onBlur={() => setLeft(true)}
          />
          <Wrong text={problems.flags} under />
        </div>
      </SettingsSection>
      <SettingsSection
        title="Variables"
        hint={`Set in ${entry.name}'s environment. A value is encrypted and never shown again here, but what runs in ${entry.name} can read it.`}
        aside={
          <AddButton
            label="Add a variable"
            disabled={busy}
            onClick={() => {
              setAsked(false);
              edit({ variables: [...draft.variables, { id: 1 + Math.max(-1, ...draft.variables.map((r) => r.id)), name: "", value: "", saved: false }] });
            }}
          />
        }
      >
        {draft.variables.length === 0 ? (
          <GroupNote>None</GroupNote>
        ) : (
          <div className={o.pad} role="list" aria-label="Variables">
            {draft.variables.map((r) => (
              <div key={r.id} className={o.row} role="listitem" aria-label={r.name === "" ? "New variable" : r.name}>
                <Input
                  mono
                  aria-label="Name"
                  aria-invalid={problems.rows.has(r.id) || undefined}
                  autoFocus={!r.saved && r.name === "" && r.value === ""}
                  autoComplete="off"
                  placeholder="NAME"
                  value={r.name}
                  readOnly={busy || r.saved}
                  onChange={(ev) => {
                    // NAME=value, pasted or typed into the name, fills both.
                    const [name = "", ...rest] = ev.target.value.split("=");
                    setRow(r.id, { name: name.trim(), ...(rest.length === 0 ? {} : { value: rest.join("=") }) });
                  }}
                />
                <SecretInput mono aria-label={r.name === "" ? "Value" : `${r.name}'s value`} placeholder={r.saved ? "Saved" : "Value"} value={r.value} readOnly={busy} onChange={(ev) => setRow(r.id, { value: ev.target.value })} />
                <Button variant="ghost" iconOnly disabled={busy} aria-label={`Remove ${r.name === "" ? "the new variable" : r.name}`} onClick={() => edit({ variables: draft.variables.filter((x) => x.id !== r.id) })}>
                  <X size={16} aria-hidden />
                </Button>
                <Wrong text={problems.rows.get(r.id)} />
              </div>
            ))}
            <Wrong text={problems.variables} />
          </div>
        )}
      </SettingsSection>
      {over ? (
        <Notice tone="warning" action={<Button size="sm" onClick={discard}>Discard mine</Button>}>
          {`Someone else changed ${entry.name}'s flags or variables while you typed. Discard yours to see theirs.`}
        </Notice>
      ) : null}
      {failed === null ? null : <Notice tone="danger">{failed}</Notice>}
      {edits === null || over ? null : (
        <div className={o.foot}>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? (clearing ? "Saving…" : `Starting ${entry.name}…`) : clearing ? "Save" : "Test and save"}
          </Button>
          <Button variant="ghost" disabled={busy} onClick={discard}>
            Discard
          </Button>
        </div>
      )}
    </form>
  );
}

function Wrong({ text, under = false }: { text: string | undefined; under?: boolean }) {
  return text === undefined ? null : (
    <p className={under ? `${o.wrong} ${o.under}` : o.wrong} role="alert">
      {text}
    </p>
  );
}
