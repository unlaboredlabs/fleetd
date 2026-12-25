import { useCallback, useState } from "react";
import { Button } from "../../ui";
import type { ComputerImage, ProjectSettings as Settings, RepoName } from "../../../shared/contracts";
import { useNow } from "../live";
import { CallError } from "../../src/data/queries";
import { useSectionShown } from "../../src/data/react";
import { useBotSettings } from "./botSettings";
import { errorText, useHubCall, useRefetch } from "./hub";
import { HoldsPlace } from "./HoldsPlace";
import { GroupNote, SettingsRow, SettingsSection } from "./parts";
import { imageLine, whereOf } from "./computerModel";
import s from "./settings.module.css";

/** One of the project's other repos' computer, read with `repo`: in its place at once, filled in once the hub answers. */
export function RepoComputer({ project, repo }: { project: { machineId: string; projectId: string }; repo: RepoName }) {
  const read = useBotSettings(project, { repo });
  const title = `Computer: ${repo}`;
  if (read.failed) {
    // A repo the hub doesn't know, or a hub from before a repo had settings of its own: there is no computer to show.
    if (read.error instanceof CallError && (read.error.error.code === "not_found" || read.error.error.code === "invalid")) return null;
    return (
      <SettingsSection title={title}>
        <GroupNote tone="danger" action={<Button onClick={() => void read.retry()}>Try again</Button>}>
          {`Couldn't read this repo's computer: ${errorText(read.error)}`}
        </GroupNote>
      </SettingsSection>
    );
  }
  return <Computer project={project} settings={read.data?.settings} title={title} repo={repo} />;
}

const SETTINGS_READ = ["project_settings_get"] as const;
const COMPUTER_HINT = "Ask the lead in chat to change what runs on a fresh computer.";

export function Computer(props: {
  project: { machineId: string; projectId: string };
  settings: Settings | undefined;
  title: string;
  repo?: RepoName;
  reveal?: string;
}) {
  const { project, settings, title, repo, reveal } = props;
  useSectionShown("settings.bot.computer", settings !== undefined, SETTINGS_READ);
  const commands = settings?.setup.commands?.length ?? 0;
  const image = settings?.image;
  const showImage = image && (image.state !== "none" || (commands > 0 && image.where !== undefined));
  if (settings && !showImage) return null;
  return (
    <HoldsPlace id={`computer:${project.machineId}/${project.projectId}/${repo ?? ""}`} ready={settings !== undefined}>
      {settings && showImage ? (
        <SettingsSection title={title} reveal={reveal} hint={COMPUTER_HINT}>
          <ImageRow settings={settings} repo={repo} image={image} commands={commands} />
        </SettingsSection>
      ) : null}
    </HoldsPlace>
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
