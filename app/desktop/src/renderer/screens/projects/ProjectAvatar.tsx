// A project's avatar where its chat shows (the sidebar, the chat's title, its settings): its picture once a
// person gave it one, read once per picture (project_avatar_get, refetched on its project.settings event), else its
// bot (ui's Bot), in the shape and color picked for it and the state its project is in (botState.ts).
import { memo, useEffect } from "react";
import type { ProjectSummary } from "../../../shared/contracts";
import { useToolQuery } from "../../src/data/react";
import { Avatar } from "../../ui";
import type { BotIn } from "../../../shared/bot";
import { useBotState } from "./botState";

type Pictured = Pick<ProjectSummary, "machineId" | "projectId" | "title" | "avatar" | "avatarColor" | "avatarShape">;

/** Its picture's data: URL, undefined while it has none or it loads. */
export const usePicture = (project: Pick<ProjectSummary, "machineId" | "projectId" | "avatar"> | undefined): string | undefined => {
  const avatar = project?.avatar;
  const got = useToolQuery("project_avatar_get", { machineId: project?.machineId ?? "", projectId: project?.projectId ?? "" }, { enabled: avatar !== undefined, keepPrevious: true });
  // A picture changed while this app wasn't listening (its disk cache holds the one before): read the new one.
  const stale = avatar !== undefined && got.data !== undefined && got.data.avatar !== avatar && !got.isFetching;
  const { refetch } = got;
  useEffect(() => {
    if (stale) void refetch();
  }, [stale, refetch]);
  return avatar === undefined || got.data === undefined ? undefined : `data:${got.data.mime};base64,${got.data.dataB64}`;
};

/** Only mounts the avatar query when the bot actually has a custom picture; avoids 40+ disabled query observers in the sidebar. */
function PicturedAvatar({ project, size, own, className }: { project: Pictured; size?: number | undefined; own?: Partial<BotIn> | undefined; className?: string | undefined }) {
  const picture = usePicture(project);
  const bot = useBotState(`${project.machineId}/${project.projectId}`, own);
  // While a new picture loads, the bot stays rather than flashing the letters.
  return <Avatar name={project.title} size={size} src={picture} bot={bot} color={project.avatarColor} shape={project.avatarShape} className={className} />;
}

const sameOwn = (a: Partial<BotIn> | undefined, b: Partial<BotIn> | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && a.needs === b.needs && a.blocked === b.blocked && a.done === b.done && a.running === b.running && a.doing === b.doing && a.asleep === b.asleep && a.start === b.start);

export const ProjectAvatar = memo(
  function ProjectAvatar({ project, size, own, className }: { project: Pictured; size?: number | undefined; own?: Partial<BotIn> | undefined; className?: string | undefined }) {
    if (project.avatar !== undefined) return <PicturedAvatar project={project} size={size} own={own} className={className} />;
    return <BotAvatar project={project} size={size} own={own} className={className} />;
  },
  (a, b) => a.project === b.project && a.size === b.size && a.className === b.className && sameOwn(a.own, b.own),
);

function BotAvatar({ project, size, own, className }: { project: Pictured; size?: number | undefined; own?: Partial<BotIn> | undefined; className?: string | undefined }) {
  const bot = useBotState(`${project.machineId}/${project.projectId}`, own);
  return <Avatar name={project.title} size={size} bot={bot} color={project.avatarColor} shape={project.avatarShape} className={className} />;
}
