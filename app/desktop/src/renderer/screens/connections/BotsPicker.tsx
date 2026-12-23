// Which bots get a connection: a button that says who has it, opening the list to tick. Every bot, which takes the
// bots made later too, then each by name.
import { ChevronDown } from "lucide-react";
import type { ProjectRef } from "../../../shared/contracts";
import { Button, Menu, MenuCheckboxItem, MenuContent, MenuSeparator, MenuTrigger } from "../../ui";
import { ProjectAvatar } from "../projects/ProjectAvatar";
import type { Bot } from "./work";
import c from "./connections.module.css";

const keep = (e: Event) => e.preventDefault();

/** `may`: whether a bot's tick may change (one that reaches at least one bot keeps its last). */
export function BotsPicker(props: { text: string; every: boolean; bots: ReadonlyArray<Bot>; has: (b: ProjectRef) => boolean; may?: (b: ProjectRef) => boolean; onEvery?: (() => void) | undefined; onToggle: (b: ProjectRef) => void }) {
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button size="sm" className={c.picker} aria-label={`Bots: ${props.text}`}>
          <span className={c.pickerText}>{props.text}</span>
          <ChevronDown aria-hidden />
        </Button>
      </MenuTrigger>
      <MenuContent align="end" className={c.menu}>
        <MenuCheckboxItem checked={props.every} disabled={props.onEvery === undefined} onSelect={keep} onCheckedChange={() => props.onEvery?.()}>
          Every bot
        </MenuCheckboxItem>
        {props.bots.length === 0 ? null : <MenuSeparator />}
        {props.bots.map((b) => (
          <MenuCheckboxItem key={`${b.machineId}/${b.projectId}`} checked={props.has(b)} disabled={props.may?.(b) === false} onSelect={keep} onCheckedChange={() => props.onToggle(b)}>
            <span className={c.bot}>
              <ProjectAvatar project={b.project} size={20} />
              {b.title}
            </span>
          </MenuCheckboxItem>
        ))}
      </MenuContent>
    </Menu>
  );
}
