// Quiet single line under a bubble naming each bot a mention went to ("Sent to [16px bot] Name") or came from
// ("From [16px bot] Name"), linking straight to that bot's chat or message. Loaded lazily once the chat is idle.
import { Fragment, type CSSProperties } from "react";
import { useDataIf } from "../../src/data/react";
import { projectKey } from "../../src/data/store";
import { Avatar, cx } from "../../ui";
import { ProjectAvatar } from "../projects/ProjectAvatar";
import { useHref } from "../shell/navigation";
import s from "./view.module.css";

const MINI_AVATAR = 16;

export interface BotLinkTarget {
  readonly machineId: string;
  readonly projectId: string;
  readonly title: string;
  readonly messageId?: string | undefined;
}

function BotRefLink({ machineId, projectId, title, messageId }: BotLinkTarget) {
  const live = useDataIf((d) => d?.projects[projectKey({ machineId, projectId })]);
  const label = live?.title ?? title;
  const href = useHref()({ id: "project", project: { machineId, projectId }, message: messageId ?? null });
  return (
    <a href={href} className={s.sentToBot} title={`Open ${label}`}>
      {live !== undefined ? <ProjectAvatar project={live} size={MINI_AVATAR} /> : <Avatar name={label} size={MINI_AVATAR} bot="idle" />}
      <span>{label}</span>
    </a>
  );
}

export function MentionLine({
  label,
  bots,
  enter,
  origin,
}: {
  label: string;
  bots: readonly BotLinkTarget[];
  enter: { className?: string | undefined; style?: CSSProperties | undefined };
  origin?: boolean;
}) {
  return (
    <div className={cx(s.sentTo, enter.className)} style={enter.style} data-sent-to={origin ? undefined : ""} data-mention-from={origin ? "" : undefined}>
      <span>{label}</span>
      {bots.map((b, idx) => (
        <Fragment key={`${b.machineId}/${b.projectId}`}>
          {idx > 0 ? <span aria-hidden>,</span> : null}
          <BotRefLink {...b} />
        </Fragment>
      ))}
    </div>
  );
}
