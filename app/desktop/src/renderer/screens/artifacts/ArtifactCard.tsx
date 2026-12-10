// A report's card: its title over its format, version and who published it; the whole card opens that version in the
// panel's Artifacts. A lead's bubble shows one for each report its words link (LinkedReports): publishing posts nothing
// in the chat, so a report shows there only where a message links it. A chat line a hub posted on publishing before
// (W367) still shows as one, with its time.
import { memo, useMemo } from "react";
import type { ArtifactFormat, ArtifactPublished } from "../../../shared/contracts";
import { botNamed } from "../../../shared/artifactTarget";
import { useDataIf, useToolQuery } from "../../src/data/react";
import type { DataState } from "../../src/data/store";
import { Text } from "../../ui";
import { navigate } from "../shell/navigation";
import { panelRoute, type ProjectKey } from "../shell/routes";
import { FormatIcon } from "./FormatIcon";
import { formatWord, linkedArtifacts, type LinkedArtifact } from "./model";
import s from "./artifactCard.module.css";

/**
 * What a card shows: `format` and `by` once the report's list has them. It opens `opens`, a version the link named, else
 * the newest, whichever that is by then.
 */
type Shown = { name: string; version: number | undefined; opens?: number | undefined; title: string; format?: ArtifactFormat; by?: string };

/** Its line: the format, the version (past the first, or any a link named) and who published it. */
function Card({ project, shown, at }: { project: ProjectKey; shown: Shown; at?: string }) {
  const { format, by, version, opens } = shown;
  const line = [...(format === undefined ? [] : [formatWord(format)]), ...(version !== undefined && (version > 1 || opens !== undefined) ? [`version ${String(version)}`] : []), ...(by === undefined ? [] : [by])].join(" · ");
  return (
    <button
      type="button"
      className={s.card}
      data-artifact-card={shown.name}
      aria-label={`Open ${shown.title}`}
      onClick={() => navigate(panelRoute(project, { tab: "artifacts", artifact: shown.name, ...(opens === undefined ? {} : { version: opens }) }))}
    >
      <FormatIcon format={format ?? "md"} className={s.cardIcon} />
      <span className={s.words}>
        <span className={s.title}>{shown.title}</span>
        {/* Held at its line's height while the list loads, so the card doesn't grow as it comes. */}
        <Text size="xs" tone="quiet" className={s.meta}>
          {line === "" ? " " : line}
        </Text>
      </span>
      {at === undefined ? null : <span className={s.cardTime}>{at}</span>}
    </button>
  );
}

/** A chat line a hub posted when the report was published (before reports showed only where linked). */
export function ArtifactCard({ project, published, at }: { project: ProjectKey; published: ArtifactPublished; at: string }) {
  return <Card project={project} shown={{ ...published, opens: published.version }} at={at} />;
}

const selectBots = (st: DataState | undefined) => st?.projects;
const selectNoBots = () => undefined;

/** The cards of the reports a lead's words link, each once, under its words in the bubble. */
export const LinkedReports = memo(function LinkedReports({ project, text }: { project: ProjectKey; text: string }) {
  const hasArtifact = text.includes("artifact:");
  const links = useMemo(() => (hasArtifact ? linkedArtifacts(text) : []), [hasArtifact, text]);
  const bots = useDataIf(links.some((l) => l.bot !== undefined) ? selectBots : selectNoBots);
  if (links.length === 0) return null;
  const cards = links.flatMap((l) => {
    // Another bot's (`artifact:<bot>/<name>`) from that bot's list; one the workspace doesn't list stays a link only.
    const at = l.bot === undefined ? project : botNamed(l.bot, Object.values(bots ?? {}));
    return at === undefined ? [] : [{ link: l, at: { machineId: at.machineId, projectId: at.projectId } }];
  });
  if (cards.length === 0) return null;
  return (
    <div className={s.linked} data-linked-reports="">
      {cards.map(({ link, at }) => (
        <LinkedReport key={`${link.bot ?? ""}/${link.name}@${String(link.version ?? "")}`} project={at} link={link} />
      ))}
    </div>
  );
});

function LinkedReport({ project, link }: { project: ProjectKey; link: LinkedArtifact }) {
  const list = useToolQuery("artifacts_list", { projectRef: { machineId: project.machineId, projectId: project.projectId } });
  const newest = list.data?.artifacts.find((a) => a.name === link.name)?.newest;
  // Until the list comes, the link's own words; a report the list doesn't have (or a hub that can't say) is a link only.
  if (newest === undefined && (list.data !== undefined || list.isError)) return null;
  const title = newest?.title ?? (link.words.startsWith("artifact:") ? link.name : link.words);
  const version = link.version ?? newest?.version;
  return <Card project={project} shown={{ name: link.name, version, opens: link.version, title, ...(newest === undefined ? {} : { format: newest.format, by: newest.by }) }} />;
}
