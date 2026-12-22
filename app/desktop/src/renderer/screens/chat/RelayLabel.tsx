// The quiet line of a text between two bots, "Message to [avatar] Shop": what BotRelay and RelayGroup draw at rest. Apart
// from BotRelay, so a group of texts doesn't bring its chunk into the first chat's load.
import type { ProjectSummary } from "../../../shared/contracts";
import { useDataIf } from "../../src/data/react";
import { Avatar } from "../../ui";
import { ProjectAvatar } from "../projects/ProjectAvatar";
import s from "./view.module.css";

export const RELAY_AVATAR = 16;

/** Texts open, by their id: it outlives the row as the list unmounts it scrolled away. */
export const opened = new Set<string>();

/** Show these texts opened when they next mount: a group of them was just opened, to read them all. */
export const openRelays = (ids: readonly string[]): void => {
  for (const id of ids) opened.add(id);
};

/** The other bot by its title, when this hub has it: its avatar. */
export const useRelayBot = (name: string): ProjectSummary | undefined =>
  useDataIf((d) => (d === undefined ? undefined : Object.values(d.projects).find((p) => p.title === name)));

/**
 * The quiet centred label: "Message to [avatar] Name" or "Message from [avatar] Name".
 * `count`: a group of texts with the bot, "3 messages with [avatar] Name".
 */
export function BotRelayLabel({
  to,
  name,
  bot,
  count,
}: {
  to: boolean;
  name: string;
  bot?: ProjectSummary | undefined;
  count?: number | undefined;
}) {
  return (
    <span className={s.relayLabel}>
      <span>{relayWords(to, count)}</span>
      <span className={s.fromWho}>
        {bot !== undefined ? <ProjectAvatar project={bot} size={RELAY_AVATAR} className={s.fromAvatar} /> : <Avatar name={name} size={RELAY_AVATAR} className={s.fromAvatar} />}
        <span className={s.fromName}>{name}</span>
      </span>
    </span>
  );
}

/** The label's words before the bot's name. */
export const relayWords = (to: boolean, count?: number): string =>
  count !== undefined ? `${String(count)} messages with` : to ? "Message to" : "Message from";

/** A text's line until BotRelay has loaded: the same line at the same height, so nothing below it moves. */
export function BotRelayWaiting({ name, to }: { name: string; to: boolean }) {
  return (
    <div className={s.relayLine} data-line="">
      <div className={s.relay}>
        <div className={s.relayToggle}>
          <BotRelayLabel to={to} name={name} bot={useRelayBot(name)} />
        </div>
      </div>
    </div>
  );
}
