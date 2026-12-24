// What Connections is drawn with: a row of its list, a tile that adds something, and the facts on an item's own page.
import { Ellipsis, Search } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { Button, cx, Input, Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger, StateGlyph, Toggle, Tooltip, Truncate } from "../../ui";
import { ProjectAvatar } from "../projects/ProjectAvatar";
import { words } from "./SignIn";
import type { Stand } from "./stand";
import type { Bot } from "./work";
import c from "./connections.module.css";

/** Where a row or tile was left from, so coming back lands on the same control. */
export type Act = "open" | "fix" | "menu" | "add";

export type Data = Readonly<Record<`data-${string}`, string>>;

/** The bots that alone have a connection, and that in words. */
export interface Has {
  readonly text: string;
  readonly bots: ReadonlyArray<Bot>;
}

const FACES = 4;

/** The faces of the bots that alone have it, one's name beside it; the words on hover. */
function Faces({ has }: { has: Has }) {
  if (has.bots.length === 0) return <span className={c.word}>{has.text}</span>;
  const more = has.bots.length - FACES;
  return (
    <Tooltip content={has.bots.length === 1 ? has.text : `Only ${has.bots.map((b) => b.title).join(", ")}`} prose>
      <span className={c.faces} role="img" aria-label={has.text}>
        {has.bots.slice(0, FACES).map((b) => (
          <ProjectAvatar key={`${b.machineId}/${b.projectId}`} project={b.project} size={20} className={c.face} />
        ))}
        {has.bots.length === 1 ? <span className={c.word}>{has.bots[0]?.title}</span> : more > 0 ? <span className={c.word}>+{more}</span> : null}
      </span>
    </Tooltip>
  );
}

/** What is wrong, calmly: fleetd's own mark for it in its colour, the words in the text's. */
export function Trouble({ trouble, detail, wrap = false }: { trouble: NonNullable<Stand["trouble"]>; detail?: string | undefined; wrap?: boolean }) {
  return (
    <span className={cx(c.trouble, wrap && c.wrap)} data-tone={trouble.tone} role="status">
      <StateGlyph state={trouble.tone === "danger" ? "failed" : "waiting"} size="sm" settled />
      {wrap ? (
        <span className={c.troubleBody}>
          <span>{words(trouble.text)}</span>
          {detail === undefined ? null : <span className={c.troubleDetail}>{words(detail)}</span>}
        </span>
      ) : (
        <Truncate expand="none" size="sm" lines={2}>{trouble.text.replaceAll("`", "")}</Truncate>
      )}
    </span>
  );
}

/**
 * One connection: its mark, its name and whose it is, a quiet word, what fixes it, its switch and its menu. Its name's
 * button covers it, so a press anywhere on it opens its page.
 */
export function Row(props: {
  id: string;
  mark: ReactNode;
  name: string;
  /** Whose account it is, or what it may do. */
  account?: string | undefined;
  /** What it is, on hover, where its name can't say it all. */
  about?: string;
  /** The bots that alone have it; none while every bot does. */
  has?: Has | null;
  word?: string | null | undefined;
  busy?: boolean | undefined;
  trouble?: Stand["trouble"];
  fix?: { label: string; onClick: () => void; busy?: boolean } | null;
  onOpen?: (() => void) | undefined;
  toggle?: { on: boolean; busy: boolean; onChange: (on: boolean) => void } | null;
  /** Its menu's groups, a line between them; `label` names it to assistive tech. */
  menu?: { label: string; groups: ReadonlyArray<ReadonlyArray<MenuAct>> } | null;
  data?: Data;
}) {
  const name = <Truncate expand="none" className={c.name}>{props.name}</Truncate>;
  return (
    <li className={c.row} data-key={props.id} aria-label={props.name} {...props.data} {...(props.toggle?.on === false ? { "data-off": "" } : {})}>
      <span className={c.lead} aria-hidden>
        {props.mark}
      </span>
      {/* The words lie over the name's button, so what is cut shows whole on hover; a press on them is still the row's. */}
      <div className={c.main} onClick={(e) => !(e.target as Element).closest("button") && props.onOpen?.()}>
        <div className={c.top}>
          {props.onOpen === undefined ? (
            props.about === undefined ? <span className={c.open}>{name}</span> : <Tooltip content={props.about} prose><span className={c.open}>{name}</span></Tooltip>
          ) : (
            <button type="button" className={c.open} data-act="open" onClick={props.onOpen}>
              {name}
            </button>
          )}
          {props.account === undefined ? null : <Truncate expand="none" className={c.account}>{props.account}</Truncate>}
        </div>
        {props.trouble == null ? null : <Trouble trouble={props.trouble} />}
      </div>
      <div className={c.end}>
        {props.has == null || props.busy === true ? null : <Faces has={props.has} />}
        {/* What is wrong has the row to itself: when it was last used is on its page. */}
        {props.word == null || props.trouble != null ? null : (
          <span className={c.word} role={props.busy === true ? "status" : undefined}>
            {props.busy === true ? <StateGlyph state="working" size="sm" /> : null}
            {props.word}
          </span>
        )}
        {props.fix == null ? null : (
          <Button size="sm" data-act="fix" disabled={props.fix.busy === true} onClick={props.fix.onClick}>
            {props.fix.label}
          </Button>
        )}
        {props.toggle == null ? null : <Toggle aria-label={`${props.name} on`} checked={props.toggle.on} disabled={props.toggle.busy} onCheckedChange={props.toggle.onChange} />}
        {props.menu == null ? null : <RowMenu {...props.menu} />}
      </div>
    </li>
  );
}

export interface MenuAct {
  readonly label: string;
  readonly danger?: true;
  readonly onSelect: () => void;
}

function RowMenu({ label, groups }: { label: string; groups: ReadonlyArray<ReadonlyArray<MenuAct>> }) {
  const shown = groups.filter((g) => g.length > 0);
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button size="sm" variant="quiet" iconOnly data-act="menu" aria-label={`${label}: more`} className={c.more}>
          <Ellipsis aria-hidden />
        </Button>
      </MenuTrigger>
      <MenuContent align="end" className={c.menu}>
        {shown.map((group, i) => (
          <Fragment key={group[0]?.label}>
            {i === 0 ? null : <MenuSeparator />}
            {group.map((a) => (
              <MenuItem key={a.label} danger={a.danger === true} onSelect={a.onSelect}>
                {a.label}
              </MenuItem>
            ))}
          </Fragment>
        ))}
      </MenuContent>
    </Menu>
  );
}

/** Something to add: its mark and its name, what it is for on hover, or under it where the tiles have the window. */
export function Tile(props: { id: string; mark: ReactNode; name: string; label?: string; what: string; again?: true; busy?: boolean; said?: boolean; onClick: () => void; data?: Data }) {
  const tile = (
    <button type="button" className={c.tile} data-act="add" aria-label={props.label ?? `Connect ${props.name}`} aria-disabled={props.busy === true} aria-describedby={`add-${props.id}`} onClick={() => props.busy !== true && props.onClick()}>
      <span className={c.lead} aria-hidden>
        {props.busy === true ? <StateGlyph state="working" /> : props.mark}
      </span>
      <span className={c.tileText}>
        <span className={c.name}>
          {props.name}
          {props.again === true ? <span className={c.again}>Added</span> : null}
        </span>
        <span id={`add-${props.id}`} className={props.said === true ? c.what : c.hidden}>
          {props.what}
        </span>
      </span>
    </button>
  );
  return (
    <li className={c.cell} data-key={`add:${props.id}`} {...props.data}>
      {props.said === true ? tile : <Tooltip content={props.again === true ? `Add another ${props.name} account` : props.what} prose>{tile}</Tooltip>}
    </li>
  );
}

/** The window's search field, in its head: Escape empties it, ↓ goes to the first result, Enter presses it. `inline`: on Settings' page, its own field. */
export function Find({ label, value, onChange, focus = false, inline = false }: { label: string; value: string; onChange: (query: string) => void; focus?: boolean; inline?: boolean }) {
  if (inline) return <Input type="search" aria-label={label} placeholder={label} autoFocus={focus} value={value} onChange={(e) => onChange(e.target.value)} />;
  return (
    <label className={c.find}>
      <Search aria-hidden />
      <input type="search" aria-label={label} placeholder={label} autoFocus={focus} autoComplete="off" spellCheck={false} value={value} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

/** A fact on an item's page: what it is, its value, and what changes it at the end. */
export function Fact({ label, children, end }: { label: string; children?: ReactNode; end?: ReactNode }) {
  return (
    <div className={c.fact} role="group" aria-label={label}>
      <span className={c.factLabel}>{label}</span>
      <div className={c.factValue}>{children}</div>
      {end == null ? null : <div className={c.factEnd}>{end}</div>}
    </div>
  );
}
