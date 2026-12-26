import { Mail } from "lucide-react";
import type { ChatMentionOrigin, ChatMessage } from "../../src/data/chat-contract";
import { useDataIf } from "../../src/data/react";
import { projectKey } from "../../src/data/store";
import { Avatar } from "../../ui";
import { ProjectAvatar } from "../projects/ProjectAvatar";
import { useHref } from "../shell/navigation";
import type { Screen } from "../shell/routes";
import { authorLabel, type Row } from "./model";
import type { ProjectRef } from "./slots";
import s from "./view.module.css";

const AVATAR = 20;

/** Who the label names, and whether the message went to them. */
export const fromOf = (m: ChatMessage | undefined): { readonly name: string; readonly to: boolean } => {
  const to = m?.lead?.to;
  if (to !== undefined) return { name: to, to: true };
  if (m?.mentionFrom !== undefined) return { name: m.mentionFrom.title, to: false };
  return { name: m?.by ?? (m?.lead !== undefined ? "another bot" : "an agent"), to: false };
};

const source = (origin: ChatMentionOrigin): Screen => ({ id: "project", project: origin, message: origin.messageId });

export function DirectSource({ origin }: { origin: ChatMentionOrigin }) {
  const href = useHref();
  const label = `Open direct message from ${origin.title}`;
  return (
    <a href={href(source(origin))} className={s.directSource} title={label} aria-label={label}>
      <Mail size={13} aria-hidden />
    </a>
  );
}

export function SenderHeader({ row, project }: { row: Extract<Row, { kind: "message" }>; project: ProjectRef | undefined }) {
  const href = useHref();
  const { item, direct } = row;
  const ref = direct ?? (item.author === "lead" ? project : undefined);
  const bot = useDataIf((data) => ref === undefined ? undefined : data?.projects[projectKey(ref)]);
  const deleted = useDataIf((data) => (ref === undefined ? undefined : data?.deletedBy?.[projectKey(ref)]?.bot));
  const name = bot?.title ?? direct?.title ?? deleted ?? row.by ?? (item.author === "agent" ? fromOf(item.message).name : authorLabel(item));
  const sender = (
    <>
      {bot !== undefined ? <ProjectAvatar project={bot} size={AVATAR} /> : <Avatar name={name} size={AVATAR} bot={ref === undefined ? undefined : "idle"} />}
      <span className={s.fromName}>{name}</span>
    </>
  );
  if (direct === undefined) return <div className={s.head} data-head>{sender}</div>;
  const label = `Open direct message from ${name}`;
  return (
    <a className={s.head} data-direct="" href={href(source(direct))} title={label} aria-label={label}>
      {sender}
      <Mail className={s.envelope} size={13} aria-hidden />
    </a>
  );
}
