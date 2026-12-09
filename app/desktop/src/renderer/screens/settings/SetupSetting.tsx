// Settings › Bots › Bot › Computer, its own section under Code (it was Setup): what runs in each new worktree of a repo
// before its agent starts (install dependencies, generate code), saved with project_settings_set, and the computer image
// those commands build, which agents start from instead of a clean box plus setup. Each repo has its own: the project's
// directory's is the project's, another repo's is saved with `repo`. The image rebuilds in the background when its
// commands change, and on Rebuild (project_image_rebuild); a missing, building or failed one only means a clean start plus
// setup, as before. Each setup run shows on the agent's thread, a command at a time with the end of its output, each
// within 10 minutes; when one fails the agent starts anyway and is told what failed.
import { useHoldOnReload } from "../../src/held";
import { useCallback, useState } from "react";
import { Button, Select, Textarea } from "../../ui";
import type { ComputerImage, ProjectSettings as Settings, RepoName } from "../../../shared/contracts";
import { useNow } from "../live";
import { useData, useHub, useToolQuery } from "../../src/data/react";
import { errorText, useHubCall, useRefetch } from "./hub";
import { CommandLine } from "../onboarding/Prose";
import { HoldsPlace } from "./HoldsPlace";
import { GroupNote, SettingsRow, SettingsSection } from "./parts";
import { AUTO, changed, draftOf, imageLine, pickOptions, pickValue, runsOnHint, setupFrom, whereOf, type SetupDraft } from "./setupModel";
import s from "./settings.module.css";

/** One of the project's other repos' computer, read with `repo`: in its place at once, filled in once the hub answers. */
export function RepoComputer({ project, repo }: { project: { machineId: string; projectId: string }; repo: RepoName }) {
  const read = useToolQuery("project_settings_get", { machineId: project.machineId, projectId: project.projectId, repo });
  if (read.isError) return null;
  return <Computer project={project} settings={read.data?.settings} title={`Computer: ${repo}`} repo={repo} />;
}

const COMPUTER_HINT = "What's installed on each agent's computer before it starts. Setup runs once on a fresh computer, and agents start from a saved copy of the result.";
const SETUP_HINT =
  "One command per line, run in order in the agent's working copy with the bot's variables (each with sh -c, for up to 10 minutes): install tools and dependencies, generate code. If one fails, the rest are skipped and the agent starts anyway, told what failed. Never write a secret to disk here: the saved copy would keep it.";
const SKIP_HINT =
  "Files that decide what setup produces, one per line, such as lockfiles. If the commands and these files haven't changed since a working copy was last set up, setup is skipped. Leave it empty to always run setup.";

/**
 * A repo's computer, its image and its setup: the project's own directory's without `repo`. Until the hub answers
 * (`settings` undefined) its rows hold their place, empty and off.
 */
export function Computer(props: {
  project: { machineId: string; projectId: string };
  settings: Settings | undefined;
  title: string;
  repo?: RepoName;
  reveal?: string;
}) {
  const { project, settings, title, repo, reveal } = props;
  // As tall as it was when last shown here until the hub answers, so its image and setup rows move nothing under them.
  return (
    <HoldsPlace id={`computer:${project.machineId}/${project.projectId}/${repo ?? ""}`} ready={settings !== undefined}>
      {settings === undefined ? (
        <SettingsSection title={title} reveal={reveal} hint={COMPUTER_HINT}>
          <SettingsRow title="Setup" hint={SETUP_HINT}>
            <Textarea mono aria-label="Setup commands" minRows={2} value="" disabled placeholder="…" onChange={() => undefined} />
          </SettingsRow>
          <SettingsRow title="Skip when unchanged" hint={SKIP_HINT}>
            <Textarea mono aria-label="Skip when unchanged" minRows={1} value="" disabled placeholder="…" onChange={() => undefined} />
          </SettingsRow>
        </SettingsSection>
      ) : (
        <ComputerRead settings={settings} title={title} {...(repo === undefined ? {} : { repo })} {...(reveal === undefined ? {} : { reveal })} />
      )}
    </HoldsPlace>
  );
}

function ComputerRead({ settings, title, repo, reveal }: { settings: Settings; title: string; repo?: RepoName; reveal?: string }) {
  const [draft, setDraft] = useState<SetupDraft>(() => draftOf(settings.setup));
  const [busy, setBusy] = useState(false);
  const [echo, setEcho] = useState<{ ok: boolean; text: string } | null>(null);
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const next = setupFrom(draft);
  const edit = (patch: Partial<SetupDraft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setEcho(null);
  };
  const save = () => {
    if (!next.ok) return;
    setBusy(true);
    setEcho(null);
    hubCall("project_settings_set", { machineId: settings.machineId, projectId: settings.projectId, ...(repo === undefined ? {} : { repo }), setup: next.setup }).then(
      (out) => {
        setBusy(false);
        const off = next.setup.commands.length === 0;
        setEcho({ ok: true, text: off ? "Setup is off: agents start from a clean computer." : `Saved. ${out.next ?? "The computer image is rebuilt with them."}` });
        refetch(["project_settings_get"]);
      },
      (e: unknown) => {
        setBusy(false);
        setEcho({ ok: false, text: errorText(e) });
      },
    );
  };
  const dirty = changed(draft, settings.setup);
  useHoldOnReload(dirty);
  return (
    <SettingsSection
      title={title}
      reveal={reveal}
      hint={COMPUTER_HINT}
    >
      {repo === undefined ? <RunsOnRow settings={settings} /> : null}
      <ImageRow settings={settings} repo={repo} commands={(settings.setup.commands ?? []).length} />
      <SettingsRow
        title="Setup"
        hint={SETUP_HINT}
      >
        <Textarea
          mono
          aria-label="Setup commands"
          minRows={2}
          value={draft.commands}
          disabled={busy}
          spellCheck={false}
          placeholder={"pnpm install --frozen-lockfile\npnpm codegen"}
          onChange={(e) => edit({ commands: e.target.value })}
        />
      </SettingsRow>
      <SettingsRow
        title="Skip when unchanged"
        hint={SKIP_HINT}
      >
        <Textarea
          mono
          aria-label="Skip when unchanged"
          minRows={1}
          value={draft.inputs}
          disabled={busy}
          spellCheck={false}
          placeholder="pnpm-lock.yaml"
          onChange={(e) => edit({ inputs: e.target.value })}
        />
      </SettingsRow>
      {/* Save shows once there is something to save; while it can't save, its line says why. */}
      {dirty ? (
        <SettingsRow
          title="Unsaved changes"
          hint="New agents run the saved setup until you save."
          line={next.ok ? null : next.problem}
          lineTone={next.ok ? "quiet" : "danger"}
          control={
            <>
              <Button variant="ghost" disabled={busy} onClick={() => setDraft(draftOf(settings.setup))}>
                Revert
              </Button>
              <Button variant="primary" disabled={busy || !next.ok} onClick={save}>
                {busy ? "Saving…" : "Save setup"}
              </Button>
            </>
          }
        />
      ) : null}
      {echo ? (
        <GroupNote tone={echo.ok ? "quiet" : "danger"}>
          <span role={echo.ok ? "status" : "alert"}>{echo.text}</span>
        </GroupNote>
      ) : null}
    </SettingsSection>
  );
}

/**
 * Where the agents the bot's lead starts run (the lead itself stays on the bot's machine, as the hover says): one pick, each choice a real machine, provider and exact size together ("fleetd's computers ·
 * 4 vCPU / 8 GB"), or Automatic (its machine's own slots, then the team's hosted sandboxes). Saved as picked. Choices
 * that can't be used now are greyed, and the list says why once under them, with the command that fixes it; a pick that
 * can't be had now says so under the row, since its agents wait for it. No row when there is nothing to pick.
 */
function RunsOnRow({ settings }: { settings: Settings }) {
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const machineName = useData((d) => d.machines[settings.machineId]?.name ?? settings.machineId);
  const cloud = useHub().cloud === true;
  const options = pickOptions(settings, cloud);
  if (options === null) return null;
  const value = pickValue(settings.computer);
  const current = options.find((o) => o.value === value);
  const hint = runsOnHint(settings.machineId, machineName, cloud);
  const pick = (next: string) => {
    if (next === value) return;
    const chosen = options.find((o) => o.value === next);
    if (!chosen) return;
    setBusy(true);
    setProblem(null);
    const input = chosen.pick ? { computer: chosen.pick } : { computerDefault: true };
    hubCall("project_settings_set", { machineId: settings.machineId, projectId: settings.projectId, ...input }).then(
      () => {
        setBusy(false);
        refetch(["project_settings_get"]);
      },
      (e: unknown) => {
        setBusy(false);
        setProblem(errorText(e));
      },
    );
  };
  const waiting = value !== AUTO && current?.why !== undefined ? `Its agents wait: ${current.why}.` : null;
  return (
    <SettingsRow
      title="Runs on"
      hint={hint}
      line={problem ?? waiting}
      lineTone={problem !== null || waiting !== null ? "danger" : "quiet"}
      data={{ "data-computer": value }}
      control={
        <Select
          aria-label="Runs on"
          value={value}
          disabled={busy}
          onValueChange={pick}
          options={options.map((o) => ({
            value: o.value,
            textValue: o.label,
            ...(o.why !== undefined && o.value !== value ? { disabled: true } : {}),
            // Each option its label alone; why the ones that can't be used now can't, once under the last of them.
            label: o.label,
            ...(o.note === undefined
              ? {}
              : {
                  note: (
                    <>
                      <span>{o.note.why}</span>
                      {o.note.fix === undefined ? null : <CommandLine command={o.note.fix} />}
                    </>
                  ),
                }),
          }))}
        />
      }
    />
  );
}

/**
 * The image this repo's setup builds: when it was built and its size, or that it is building, or that it failed (its
 * log behind Log), and Rebuild. No row while there are no commands (no image), on a machine that can't build one, nor
 * from a hub too old to say.
 */
function ImageRow({ settings, repo, commands }: { settings: Settings; repo: RepoName | undefined; commands: number }) {
  const hubCall = useHubCall();
  const refetch = useRefetch();
  // Rebuild's own answer, shown until the hub's next read replaces the image it answered over.
  const [mine, setMine] = useState<{ image: ComputerImage; over: ComputerImage | undefined } | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [showLog, setShowLog] = useState(false);
  const image = mine !== null && mine.over === settings.image ? mine.image : settings.image;
  const nowMs = useNow(image !== undefined, 60_000);
  const line = imageLine(image, commands, nowMs);
  // The log opens at its end, where the build failed.
  const toEnd = useCallback((el: HTMLPreElement | null) => el?.scrollTo({ top: el.scrollHeight }), []);
  if (line === null || image === undefined) return null;
  const rebuild = () => {
    const over = settings.image;
    setBusy(true);
    setProblem(null);
    hubCall("project_image_rebuild", { machineId: settings.machineId, projectId: settings.projectId, ...(repo === undefined ? {} : { repo }) }).then(
      (out) => {
        setBusy(false);
        setMine({ image: out.image, over });
        refetch(["project_settings_get"]);
      },
      (e: unknown) => {
        setBusy(false);
        setProblem(errorText(e));
      },
    );
  };
  const failed = image.state === "failed" && image.log !== undefined && image.log !== "";
  const where = whereOf(image);
  return (
    <SettingsRow
      title="Computer image"
      hint={`Agents start from this saved copy of a set-up computer instead of running setup each time. It rebuilds in the background when the setup changes; until it's ready, agents start on a fresh computer and run setup.${where === null ? "" : ` Kept as ${where}.`}`}
      line={problem ?? line.text}
      lineTone={problem === null ? line.tone : "danger"}
      data={{ "data-image-state": image.state }}
      control={
        <>
          {failed ? (
            <Button variant="ghost" aria-expanded={showLog} onClick={() => setShowLog((v) => !v)}>
              {showLog ? "Hide log" : "Log"}
            </Button>
          ) : null}
          {image.state === "building" || commands === 0 ? null : (
            <Button disabled={busy} onClick={rebuild}>
              {busy ? "Starting…" : "Rebuild"}
            </Button>
          )}
        </>
      }
    >
      {failed && showLog ? (
        <pre className={s.imageLog} aria-label="Image build log" ref={toEnd}>
          {image.log}
        </pre>
      ) : null}
    </SettingsRow>
  );
}
