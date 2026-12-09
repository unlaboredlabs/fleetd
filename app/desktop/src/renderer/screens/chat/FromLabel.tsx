// Who a message from an agent or an integration writing in is from, as one quiet centred line over its ordinary bubble:
// "Message from [avatar] Name". Texts between two bots' leads render as compact BotRelay rows instead (BotRelay.tsx).
import type { ChatMessage } from "../../src/data/chat-contract";
import { useDataIf } from "../../src/data/react";
import { Avatar } from "../../ui";
import { ProjectAvatar } from "../projects/ProjectAvatar";
import s from "./view.module.css";

/** The avatar beside the name: a step over the label's 13 px text, as the phone's 14 pt is over its 12 pt. */
const AVATAR = 16;

/** Who the label names, and whether the message went to them. */
export const fromOf = (m: ChatMessage | undefined): { readonly name: string; readonly to: boolean } => {
  const to = m?.lead?.to;
  if (to !== undefined) return { name: to, to: true };
  return { name: m?.by ?? (m?.lead !== undefined ? "another bot" : "an agent"), to: false };
};

export function FromLabel({ message }: { message: ChatMessage | undefined }) {
  const { name, to } = fromOf(message);
  // Another bot's lead names that bot by its title: its own avatar when this hub has it, else its letter.
  const bot = useDataIf((d) => (message?.lead === undefined || d === undefined ? undefined : Object.values(d.projects).find((p) => p.title === name)));
  return (
    <div className={s.from} data-from={to ? "to" : "from"}>
      <span>{to ? "Message to" : "Message from"}</span>
      <span className={s.fromWho}>
        {bot !== undefined ? <ProjectAvatar project={bot} size={AVATAR} className={s.fromAvatar} /> : <Avatar name={name} size={AVATAR} className={s.fromAvatar} />}
        <span className={s.fromName}>{name}</span>
      </span>
    </div>
  );
}
