import { Mail } from "lucide-react";
import type { ChatMentionOrigin, ChatMessage } from "../../src/data/chat-contract";
import { useDataIf } from "../../src/data/react";
import { projectKey } from "../../src/data/store";
import { Avatar } from "../../ui";
import { ProjectAvatar } from "../projects/ProjectAvatar";
import { toHash } from "../shell/routes";
import s from "./view.module.css";

/** The avatar beside the name: a step over the label's 13 px text, as the phone's 14 pt is over its 12 pt. */
const AVATAR = 16;

/** Who the label names, and whether the message went to them. */
export const fromOf = (m: ChatMessage | undefined): { readonly name: string; readonly to: boolean } => {
  const to = m?.lead?.to;
  if (to !== undefined) return { name: to, to: true };
  if (m?.mentionFrom !== undefined) return { name: m.mentionFrom.title, to: false };
  return { name: m?.by ?? (m?.lead !== undefined ? "another bot" : "an agent"), to: false };
};

export function DirectSender({ origin }: { origin: ChatMentionOrigin }) {
  const bot = useDataIf((data) => data?.projects[projectKey(origin)]);
  const name = bot?.title ?? origin.title;
  const href = toHash({ id: "project", project: origin, message: origin.messageId });
  return (
    <div className={s.directSender} data-direct="">
      <a href={href} className={s.directLink} title={`Open ${name}`}>
        {bot !== undefined ? <ProjectAvatar project={bot} size={32} className={s.directAvatar} /> : <Avatar name={name} size={32} bot="idle" className={s.directAvatar} />}
        <span className={s.fromName}>{name}</span>
      </a>
      <span className={s.directLabel}>
        <Mail size={13} aria-hidden />
        Direct message
      </span>
    </div>
  );
}

export function FromLabel({ message }: { message: ChatMessage | undefined }) {
  const { name, to } = fromOf(message);
  return (
    <div className={s.from} data-from={to ? "to" : "from"}>
      <span>{to ? "Message to" : "Message from"}</span>
      <span className={s.fromWho}>
        <Avatar name={name} size={AVATAR} className={s.fromAvatar} />
        <span className={s.fromName}>{name}</span>
      </span>
    </div>
  );
}
