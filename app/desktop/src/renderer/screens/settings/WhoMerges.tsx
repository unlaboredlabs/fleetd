// A bot's Who merges (its Projects page, Safety): You, people merging its PRs on GitHub (a new bot's default), or
// fleetd's merge train, both explained on hover. While You, Rules opens its risk rules below the row: the
// files whose PRs merge themselves all the same, and those that always wait for a person, one rule a line. The hub
// enforces both in its train. Reads the project's summary (`merges`) and project_settings_get (`mergeRules`); writes
// project_settings_set.
import { useState } from "react";
import type { Merger, RiskRules } from "../../../shared/contracts";
import { Button, Segmented, Text, Textarea } from "../../ui";
import { useReadSettings } from "./botSettings";
import { errorText, useHubCall, useLive, useRefetch } from "./hub";
import { useKeptText, useUnsaved } from "./kept";
import { HintLines, SettingsRow } from "./parts";
import { linesOf, RULES_CHANGED, RULES_WORDS, rulesText, WHO_MERGES, whoMergesWords } from "./whoMergesModel";
import s from "./settings.module.css";

type Ref = { machineId: string; projectId: string };

const hint = (host: string) => [
  "Who merges the bot's pull requests once they're reviewed and their tests pass.",
  ["You", whoMergesWords(host).people],
  ["fleetd", whoMergesWords(host).fleetd],
  ["Rules", RULES_WORDS],
] as const;

export function WhoMergesSetting({ host, projectRef, merges, rules, locked = false }: { host: string; projectRef: Ref; merges: Merger; rules: RiskRules | undefined; locked?: boolean }) {
  const live = useLive();
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [picked, setPicked] = useState<{ to: Merger; over: Merger } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const kept = `rules/${projectRef.machineId}/${projectRef.projectId}/`;
  const unsaved = useUnsaved();
  // Open on the way back to rules you left half typed.
  const [open, setOpen] = useState(() => unsaved(kept));
  // A pick shows at once, until the hub's own word on it comes back.
  const shown = picked !== null && picked.over === merges ? picked.to : merges;
  const pick = (to: Merger) => {
    if (to === shown) return;
    const mine = { to, over: merges };
    setPicked(mine);
    setProblem(null);
    hubCall("project_settings_set", { ...projectRef, merges: to }).then(
      () => refetch(["project_settings_get"]),
      (e: unknown) => {
        setPicked((p) => (p === mine ? null : p));
        setProblem(errorText(e));
      },
    );
  };
  const people = shown === "people";
  return (
    <SettingsRow
      reveal="projects.merges"
      title="Who merges"
      hint={<HintLines lines={hint(host)} />}
      line={problem}
      lineTone={problem === null ? undefined : "danger"}
      control={
        <>
          {people && rules !== undefined && !locked ? (
            <Button variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
              Rules
            </Button>
          ) : null}
          <Segmented label="Who merges" options={WHO_MERGES} value={shown} disabled={!live || locked} onChange={pick} />
        </>
      }
    >
      {people && open && rules !== undefined && !locked ? <RulesEditor kept={kept} projectRef={projectRef} rules={rules} /> : null}
    </SettingsRow>
  );
}

/** The two lists of rules, one a line, saved together; what you typed is kept under `kept` until then. */
function RulesEditor({ kept, projectRef, rules }: { kept: string; projectRef: Ref; rules: RiskRules }) {
  const live = useLive();
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const readNow = useReadSettings();
  const itself = useKeptText(`${kept}itself`, rulesText(rules.itself));
  const person = useKeptText(`${kept}person`, rulesText(rules.person));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [joined, setJoined] = useState(false);
  const dirty = itself.dirty || person.dirty;
  const save = async () => {
    // Someone may have saved other rules since these were opened: theirs come in beside yours, to look at first.
    const now = (await readNow(projectRef)).mergeRules ?? rules;
    const [nowItself, nowPerson] = [rulesText(now.itself), rulesText(now.person)];
    if (nowItself !== itself.draft.from || nowPerson !== person.draft.from) {
      const left = [itself.join(nowItself), person.join(nowPerson)];
      if (left.includes(true)) return setJoined(true);
    } else {
      await hubCall("project_settings_set", { ...projectRef, mergeRules: { itself: linesOf(itself.draft.text), person: linesOf(person.draft.text) } });
      itself.settle(itself.draft.text);
      person.settle(person.draft.text);
    }
    refetch(["project_settings_get"]);
  };
  const onSave = () => {
    setBusy(true);
    setProblem(null);
    setJoined(false);
    save()
      .catch((e: unknown) => setProblem(errorText(e)))
      .finally(() => setBusy(false));
  };
  return (
    <div className={s.stack}>
      <label className={s.stack}>
        <Text size="sm">Merges itself when every file matches</Text>
        <Textarea mono aria-label="Merges itself" value={itself.draft.text} minRows={3} maxRows={12} onChange={(e) => itself.type(e.target.value)} />
      </label>
      <label className={s.stack}>
        <Text size="sm">Always waits for a person when any file matches</Text>
        <Textarea mono aria-label="Always a person" value={person.draft.text} minRows={3} maxRows={12} onChange={(e) => person.type(e.target.value)} />
      </label>
      {problem === null ? null : (
        <div role="alert">
          <Text size="sm" tone="danger">
            {problem}
          </Text>
        </div>
      )}
      {joined && dirty ? (
        <div role="alert">
          <Text size="sm" tone="warning">
            {RULES_CHANGED}
          </Text>
        </div>
      ) : null}
      {dirty ? (
        <div className={s.inline}>
          <Button variant="primary" disabled={!live || busy} onClick={onSave}>
            {busy ? "Saving…" : "Save rules"}
          </Button>
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => {
              itself.discard();
              person.discard();
              setProblem(null);
            }}
          >
            Cancel
          </Button>
        </div>
      ) : null}
    </div>
  );
}
