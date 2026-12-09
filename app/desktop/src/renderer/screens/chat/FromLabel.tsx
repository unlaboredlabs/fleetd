// Who a message from a mirrored cross-bot `@mention` reply, an agent or an integration writing in is from, as one
// quiet centred line over its ordinary bubble: "Message from [avatar] Name". Texts between two bots' leads render as
// compact BotRelay rows instead (BotRelay.tsx).
import type { ChatMessage } from "../../src/data/chat-contract";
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

export function FromLabel({ message }: { message: ChatMessage | undefined }) {
  const { name, to } = fromOf(message);
  const origin = message?.mentionFrom;
  // Another bot's lead (or a mirrored `@mention` reply): its own avatar when this hub has it, else its letter/bot.
  const bot = useDataIf((d) => {
    if (d === undefined) return undefined;
    if (origin !== undefined) return d.projects[projectKey(origin)];
    if (message?.lead !== undefined) return Object.values(d.projects).find((p) => p.title === name);
    return undefined;
  });
  const href =
    origin === undefined
      ? undefined
      : toHash({ id: "project", project: { machineId: origin.machineId, projectId: origin.projectId }, message: origin.messageId });
  const label = bot?.title ?? name;
  const avatar =
    bot !== undefined ? (
      <ProjectAvatar project={bot} size={AVATAR} className={s.fromAvatar} />
    ) : origin !== undefined ? (
      <Avatar name={label} size={AVATAR} bot="idle" className={s.fromAvatar} />
    ) : (
      <Avatar name={label} size={AVATAR} className={s.fromAvatar} />
    );
  return (
    <div className={s.from} data-from={to ? "to" : "from"}>
      <span>{to ? "Message to" : "Message from"}</span>
      {href !== undefined ? (
        <a href={href} className={s.sentToBot} title={`Open ${label}`}>
          {avatar}
          <span className={s.fromName}>{label}</span>
        </a>
      ) : (
        <span className={s.fromWho}>
          {avatar}
          <span className={s.fromName}>{label}</span>
        </span>
      )}
    </div>
  );
}
