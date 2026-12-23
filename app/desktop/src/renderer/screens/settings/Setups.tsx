// Settings › AI's Recommended setup, first on the page: fleetd's own setups that fit the providers connected
// (`ai_setups_get`; hub/projects/setups.ts), as a small table of who leads, who works and who reviews: the one that is
// on, else the one fleetd recommends, then the others, a line each. A press opens what it would change
// (`ai_setup_preview`), each line of memory that already speaks of models among it, to keep or replace; nothing changes
// until it is confirmed (`ai_setup_set`). Owners and admins turn one on or off; everyone else reads.
import { ChevronRight } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { AiSetup, AiSetupLines, AiSetupModel, AiSetupPreviewOutput } from "../../../shared/contracts";
import { useDataLayer, useToolQuery } from "../../src/data/react";
import { cx } from "../../ui/lib/cx";
import { Button, Dialog, Segmented, Text } from "../../ui";
import { Problem } from "./claudeParts";
import { errorText, useHubCall, useLive, useRefetch } from "./hub";
import { companyName } from "./modelsModel";
import { GroupNote, Notice, SettingsSection } from "./parts";
import t from "./setups.module.css";
import { useCouldBeOn, useSetups } from "./setupsRead";

const noInput = {};

const listed = (names: readonly string[]): string => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
/** "Claude and OpenAI": what a setup is called, by the providers it runs on. */
const named = (setup: AiSetup): string => listed(setup.companies.map((c) => (c === "google" ? "Google" : companyName(c))));

export function Setups() {
  const live = useLive();
  const refetch = useRefetch();
  const read = useSetups();
  // A provider connected, signed out or given another key or endpoint has its models read again, not always with an
  // event: the setups follow it, by the models they need as well as by who is connected.
  const companies = useToolQuery("ai_models_get", noInput, { enabled: live }).data?.companies;
  const connected = companies?.filter((c) => c.connected).map((c) => [c.company, ...c.models.map((m) => m.id)].join(" ")).join();
  const seen = useRef(connected);
  useEffect(() => {
    if (seen.current !== undefined && connected !== undefined && connected !== seen.current) refetch(["ai_setups_get"]);
    seen.current = connected ?? seen.current;
  }, [connected, refetch]);
  const [opened, setOpened] = useState<{ setup: AiSetup | null } | null>(null);
  const view = read.data;
  const on = view?.on;
  const first = on?.setup ?? view?.setups[0];
  if (view === undefined && read.error !== null) return <Unread onRetry={() => void read.refetch()} />;
  if (view === undefined || first === undefined) return null;
  const others = view.setups.filter((x) => x.id !== first.id);
  const edit = view.canEdit;
  return (
    <SettingsSection
      title="Recommended setup"
      reveal="ai.setup"
      hint="Who leads, who works and who reviews. A setup pins the Leads model and adds its rules to memory, where you can read and change them."
      data={{ "data-setup": first.id }}
      aside={
        <span className={t.aside}>
          {on === undefined ? null : (
            <Text size="sm" tone={on.drift.length > 0 ? "warning" : "success"}>
              {on.drift.length > 0 ? "Changed since" : "On"}
            </Text>
          )}
          {!edit ? null : on === undefined ? (
            <Button variant="primary" disabled={!live} onClick={() => setOpened({ setup: first })}>
              Turn on
            </Button>
          ) : (
            <Button disabled={!live} onClick={() => setOpened({ setup: null })}>
              Turn off
            </Button>
          )}
        </span>
      }
    >
      <Roles setup={first} />
      {on === undefined || on.drift.length === 0 ? null : (
        <div className={t.drift}>
          <Notice tone="warning" action={!edit || !view.setups.some((x) => x.id === first.id) ? undefined : <Button onClick={() => setOpened({ setup: first })}>Match again</Button>}>
            {`This no longer matches: ${on.drift.join(", ")}.`}
          </Notice>
        </div>
      )}
      {on?.newer === true && on.drift.length === 0 ? (
        <GroupNote action={edit ? <Button onClick={() => setOpened({ setup: view.setups.find((x) => x.id === first.id) ?? first })}>See what changed</Button> : undefined}>fleetd has a newer version of this setup.</GroupNote>
      ) : null}
      {others.length === 0 ? null : (
        <div className={t.others}>
          <p className={t.label} aria-hidden>
            Other setups
          </p>
          <div role="list" aria-label="Other setups">
            {others.map((x) => (
              <div key={x.id} role="listitem">
                <button type="button" className={t.other} disabled={!edit || !live} aria-label={`${named(x)} setup`} data-setup={x.id} onClick={() => setOpened({ setup: x })}>
                  <Models models={[x.lead]} />
                  <Models models={x.agents} />
                  <Models models={x.reviews} />
                  {edit ? <ChevronRight className={t.chevron} aria-hidden /> : null}
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
      {opened === null ? null : <Confirm setup={opened.setup} from={on?.setup} onClose={() => setOpened(null)} />}
    </SettingsSection>
  );
}

/** The setups couldn't be read: said only where one could be on, never to someone who has connected nothing. */
function Unread({ onRetry }: { onRetry: () => void }) {
  if (useCouldBeOn() !== true) return null;
  return (
    <SettingsSection title="Recommended setup" reveal="ai.setup" data={{ "data-unread": "" }}>
      <GroupNote action={<Button onClick={onRetry}>Try again</Button>}>Couldn’t load this just now. A setup that is on stays on.</GroupNote>
    </SettingsSection>
  );
}

function Models({ models, stacked = false }: { models: readonly AiSetupModel[]; stacked?: boolean }) {
  return (
    <span className={stacked ? t.stacked : t.models}>
      {models.map((m) => (
        <span key={m.model} className={t.model} data-provider={m.company}>
          {m.name}
        </span>
      ))}
    </span>
  );
}

/** Who leads, who works, who reviews, side by side, each with how. */
function Roles({ setup }: { setup: AiSetup }) {
  const roles: [string, readonly AiSetupModel[], string][] = [
    ["Leads", [setup.lead], "High"],
    ["Agents", setup.agents, "High for hard work\nMedium for small changes"],
    ["Reviews", setup.reviews, setup.reviewed],
  ];
  return (
    <dl className={t.roles}>
      {roles.map(([role, models, how]) => (
        <div key={role} className={t.role}>
          <dt className={t.label}>{role}</dt>
          <dd className={t.who}>
            <Models models={models} stacked />
            <span className={t.how}>{how}</span>
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** A sentence whose hyphenated names ("GPT-6.3") don't break over a line. */
const whole = (text: string): React.ReactNode[] => text.split(/(\w+-\d[\w.]*)/).map((part, i) => (i % 2 === 0 ? part : <span key={i} className={t.whole}>{part}</span>));

/** What turning a setup on (or, null, the one that is on off) changes, and the button that does it. */
function Confirm({ setup, from, onClose }: { setup: AiSetup | null; from: AiSetup | undefined; onClose: () => void }) {
  const layer = useDataLayer();
  const call = useHubCall();
  const refetch = useRefetch();
  const live = useLive();
  const read = useToolQuery("ai_setup_preview", { setup: setup?.id ?? null }, { enabled: live });
  const [replace, setReplace] = useState<readonly string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const p = read.data;
  const switching = setup !== null && from !== undefined && from.id !== setup.id;
  const title = setup === null ? "Turn off this setup?" : switching ? "Switch to this setup?" : from !== undefined ? "Match this setup again?" : "Turn on this setup?";
  const act = setup === null ? "Turn off" : switching ? "Switch" : from !== undefined ? "Match again" : "Turn on";
  const confirm = () => {
    setBusy(true);
    setError(null);
    call("ai_setup_set", { setup: setup?.id ?? null, ...(replace.length === 0 ? {} : { replace: [...replace] }) }).then(
      (out) => {
        layer.queryClient.setQueryData(layer.toolQuery("ai_setups_get", noInput).queryKey, out);
        refetch(["ai_picks_get", "ai_models_get", "memory_get"]);
        onClose();
      },
      (e: unknown) => {
        setBusy(false);
        setError(errorText(e));
        // Memory changed under it: what it shows is read again, and each line is asked about anew.
        setReplace([]);
        refetch(["ai_setup_preview"]);
      },
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={title}
      wide="medium"
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" disabled={busy || !live || p === undefined || p.full !== undefined} onClick={confirm}>
            {busy ? "Saving…" : act}
          </Button>
        </>
      }
    >
      <div className={t.preview} data-setup-preview={setup?.id ?? "off"}>
        {setup === null ? null : <Roles setup={setup} />}
        {p === undefined ? (
          read.error ? null : (
            <div className={t.loading}>
              <GroupNote>Loading…</GroupNote>
            </div>
          )
        ) : (
          <Changes preview={p} off={setup === null} replace={replace} onReplace={setReplace} disabled={busy} />
        )}
        <Problem text={error ?? (read.error ? errorText(read.error) : (p?.full ?? null))} />
      </div>
    </Dialog>
  );
}

function Changes({ preview: p, off, replace, onReplace, disabled }: { preview: AiSetupPreviewOutput; off: boolean; replace: readonly string[]; onReplace: (ids: readonly string[]) => void; disabled: boolean }) {
  const rows: [string, React.ReactNode][] = [];
  const change = (c: { from: string; to: string }) => (
    <span>
      <span className={t.was}>{c.from}</span> → {c.to}
    </span>
  );
  if (p.leads !== undefined) rows.push(["Leads", change(p.leads)]);
  if (p.agents !== undefined) rows.push(["Agents", change(p.agents)]);
  if (p.switchedOn.length > 0) rows.push(["Switches on", listed(p.switchedOn.map((m) => m.name))]);
  for (const own of p.ownPicks) rows.push([own.bot, `Keeps its own ${own.parts.map((part) => (part === "leads" ? "Leads" : "Agents")).join(" and ")} model`]);
  const lines = (texts: readonly string[], gone = false) => (
    <ul className={t.lines} data-gone={gone ? "" : undefined}>
      {texts.map((x) => (
        <li key={x}>{whole(x)}</li>
      ))}
    </ul>
  );
  const said = (x: AiSetupLines, gone = false) =>
    x.hidden === undefined ? lines(x.lines, gone) : <span className={t.was}>{`${String(x.hidden)} ${x.hidden === 1 ? "line" : "lines"}, shown only to them`}</span>;
  for (const x of p.adds) rows.push([`${off ? "Back in" : "Added to"} ${x.where}`, said(x)]);
  for (const x of p.removes) rows.push([`Taken out of ${x.where}`, said(x, true)]);
  return (
    <>
      {rows.length === 0 ? <GroupNote>{off ? "Nothing else changes: its rules were edited or taken out already." : "Nothing changes: everything already matches."}</GroupNote> : (
        <dl className={t.changes}>
          {rows.map(([what, value]) => (
            <div key={what} className={t.change}>
              <dt>{what}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {p.conflicts.length === 0 ? null : (
        <dl className={cx(t.changes, t.conflicts)}>
          {p.conflicts.map((c, i) => (
            <div key={c.id} className={t.change} data-conflict="">
              <dt>
                {i > 0 ? null : "Already in memory"}
                {i > 0 || p.conflicts.length === 1 ? null : <span className={t.where}>{`${String(p.conflicts.length)} lines`}</span>}
              </dt>
              <dd className={t.conflict}>
                <span className={t.conflictText} data-replaced={replace.includes(c.id) ? "" : undefined}>
                  {whole(c.text)}
                  {c.where.join() !== "Your memory" ? <span className={t.where}>{listed(c.where)}</span> : null}
                </span>
                <Segmented
                  label={`“${c.text}”`}
                  options={[
                    { value: "keep", label: "Keep" },
                    { value: "replace", label: "Replace" },
                  ]}
                  value={replace.includes(c.id) ? "replace" : "keep"}
                  disabled={disabled}
                  onChange={(v) => onReplace(v === "replace" ? [...replace.filter((id) => id !== c.id), c.id] : replace.filter((id) => id !== c.id))}
                />
              </dd>
            </div>
          ))}
        </dl>
      )}
      <p className={t.when}>Running agents keep their model. A lead reads {off ? "the change" : "the rules"} when it next starts.</p>
    </>
  );
}
