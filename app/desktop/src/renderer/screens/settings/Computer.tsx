import { useCallback, useState } from "react";
import { Button, Select } from "../../ui";
import type { ComputerImage, ProjectSettings as Settings, RepoName } from "../../../shared/contracts";
import { useNow } from "../live";
import { useData, useHub, useSectionShown } from "../../src/data/react";
import { useBotSettings } from "./botSettings";
import { errorText, useHubCall, useRefetch } from "./hub";
import { CommandLine } from "../onboarding/Prose";
import { HoldsPlace } from "./HoldsPlace";
import { SettingsRow, SettingsSection } from "./parts";
import { AUTO, imageLine, pickOptions, pickValue, runsOnHint, whereOf, type PickOption } from "./computerModel";
import s from "./settings.module.css";

/** One of the project's other repos' computer, read with `repo`: in its place at once, filled in once the hub answers. */
export function RepoComputer({ project, repo }: { project: { machineId: string; projectId: string }; repo: RepoName }) {
  const read = useBotSettings(project, { repo });
  if (read.failed) return null;
  return <Computer project={project} settings={read.data?.settings} title={`Computer: ${repo}`} repo={repo} />;
}

const SETTINGS_READ = ["project_settings_get"] as const;
const COMPUTER_HINT = "Ask the lead in chat to change what runs on a fresh computer.";

export function Computer(props: {
  project: { machineId: string; projectId: string };
  settings: Settings | undefined;
  title: string;
  repo?: RepoName;
  reveal?: string;
  sizeOnly?: boolean;
}) {
  const { project, settings, title, repo, reveal } = props;
  useSectionShown("settings.bot.computer", settings !== undefined, SETTINGS_READ);
  const cloud = useHub().cloud === true;
  const options = settings && !settings.ownMachinesOnly && repo === undefined ? pickOptions(settings, cloud) : null;
  const commands = settings?.setup.commands?.length ?? 0;
  const image = props.sizeOnly ? undefined : settings?.image;
  const showImage = image && (image.state !== "none" || (commands > 0 && image.where !== undefined));
  if (settings && !options && !showImage) return null;
  return (
    <HoldsPlace id={`computer:${project.machineId}/${project.projectId}/${repo ?? ""}`} ready={settings !== undefined}>
      {settings ? (
        <SettingsSection title={title} reveal={reveal} hint={props.sizeOnly ? undefined : COMPUTER_HINT}>
          {options ? <RunsOnRow settings={settings} options={options} /> : null}
          {showImage ? <ImageRow settings={settings} repo={repo} image={image} commands={commands} /> : null}
        </SettingsSection>
      ) : null}
    </HoldsPlace>
  );
}

/**
 * Where the agents the bot's lead starts run (the lead itself stays on the bot's machine, as the hover says): one pick, each choice a real machine, provider and exact size together ("fleetd's computers ·
 * 4 vCPU / 8 GB"), or Automatic (its machine's own slots, then the team's hosted sandboxes). Saved as picked. Choices
 * that can't be used now are greyed, and the list says why once under them, with the command that fixes it; a pick that
 * can't be had now says so under the row, since its agents wait for it. No row when there is nothing to pick.
 */
function RunsOnRow({ settings, options }: { settings: Settings; options: PickOption[] }) {
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const machineName = useData((d) => d.machines[settings.machineId]?.name ?? settings.machineId);
  const cloud = useHub().cloud === true;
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
function ImageRow({ settings, repo, image: current, commands }: { settings: Settings; repo: RepoName | undefined; image: ComputerImage; commands: number }) {
  const hubCall = useHubCall();
  const refetch = useRefetch();
  // Rebuild's own answer, shown until the hub's next read replaces the image it answered over.
  const [mine, setMine] = useState<{ image: ComputerImage; over: ComputerImage | undefined } | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [showLog, setShowLog] = useState(false);
  const image = mine !== null && mine.over === current ? mine.image : current;
  const line = imageLine(image, useNow(true, 60_000));
  // The log opens at its end, where the build failed.
  const toEnd = useCallback((el: HTMLPreElement | null) => el?.scrollTo({ top: el.scrollHeight }), []);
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
