// A card that asks for something, laid out: who asks and for what, what it is about, what fleetd knows of it, and the
// answers: the thing itself on a sheet as the Google cards' (GoogleAskDetail.tsx), and under it the answers. What the
// bot wrote stands in quotation marks; what fleetd says is never in them.
import { ChevronRight, CreditCard, Globe, KeyRound, MousePointerClick, PenLine, Send, ShieldAlert, Terminal, UserPlus, Vault, type LucideIcon } from "lucide-react";
import { useContext, type ReactNode, type Ref } from "react";
import { cx } from "../../ui";
import { unquoted } from "../../../shared/hidden";
import { Exact, marks } from "./Exact";
import { WaitsOn } from "./waitsOn";
import s from "./Ask.module.css";
import g from "./GoogleAsk.module.css";

/** What a yes can lead to, in fleetd's words: its mark and the few words under it. */
export type Sign = "undo" | "money" | "secret" | "access" | "send" | "write" | "site" | "click" | "once" | "blocked" | "vault" | "variables";

/** The arrow that takes a thing back, crossed out: there is no way back. */
function NoWayBack() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3.5 4.5v4.75h4.75" />
      <path d="M3.9 9.2a8.6 8.6 0 1 1-.4 4.3" />
      <path d="m9.75 9.75 4.75 4.75m0-4.75-4.75 4.75" />
    </svg>
  );
}

const SIGNS: Readonly<Record<Sign, { readonly icon: LucideIcon | typeof NoWayBack; readonly words: string }>> = {
  undo: { icon: NoWayBack, words: "Can't be undone" },
  money: { icon: CreditCard, words: "Costs money" },
  secret: { icon: KeyRound, words: "Uses a secret" },
  access: { icon: UserPlus, words: "Gives access" },
  send: { icon: Send, words: "Sends" },
  write: { icon: PenLine, words: "Makes a change" },
  site: { icon: Globe, words: "First visit" },
  click: { icon: MousePointerClick, words: "Last step" },
  once: { icon: Terminal, words: "Runs once" },
  blocked: { icon: ShieldAlert, words: "Blocked" },
  vault: { icon: Vault, words: "Into the workspace vault" },
  variables: { icon: KeyRound, words: "Into the bot's variables" },
};

const isGrave = (sign: Sign): boolean => sign === "undo" || sign === "blocked";

/** Longer than this, only its first sentence is the title. */
const TITLE_MAX = 150;

/**
 * The bot's own words, as the bot's: in quotation marks, which nothing fleetd says is. A long one reads as a page does,
 * its first sentence over the rest.
 */
export function Said({ text, draw }: { text: string; draw: (text: string) => ReactNode }) {
  const all = unquoted(text.trim());
  const end = all.length <= TITLE_MAX ? -1 : all.search(/[.!?]\s/u) + 1;
  if (end <= 0) return <h4 className={cx(s.title, all.length > TITLE_MAX * 2 && s.long)}>“{draw(all)}”</h4>;
  return (
    <>
      <h4 className={s.title}>“{draw(all.slice(0, end))}</h4>
      <p className={g.large}>{draw(all.slice(end).trim())}”</p>
    </>
  );
}

/** A name the bot gave a thing, inside fleetd's own sentence: in quotation marks too. */
export function Quote({ text }: { text: string }) {
  return (
    <span className={g.account} data-sent="">
      “<Exact text={unquoted(text)} />”
    </span>
  );
}

/** What the card is about, by name: a site, a file, a sum. */
export function Title({ children, code = false, sum = false }: { children: ReactNode; code?: boolean; sum?: boolean }) {
  return <h4 className={cx(s.title, code && s.code, sum && s.sum)}>{children}</h4>;
}

/** The line that opens what is behind the card, and closes it again. Opening it answers nothing. */
export function Toggle({ open, show, hide = show, onClick }: { open: boolean; show: string; hide?: string; onClick: () => void }) {
  return (
    <button type="button" className={s.toggle} title={open ? hide : show} aria-expanded={open} onClick={onClick}>
      {open ? hide : show}
      <ChevronRight aria-hidden />
    </button>
  );
}

/** The answers, with what is said beside them, or whom they wait on; once answered, how it went in their place. */
export function Decide({ ref, group, said, tone, children }: { ref?: Ref<HTMLDivElement>; group?: string | undefined; said?: ReactNode; tone?: "danger" | "warning" | "quiet" | undefined; children?: ReactNode }) {
  const other = useContext(WaitsOn);
  const beside = said ?? (children === undefined || other === undefined ? undefined : `Waiting on ${other}`);
  return (
    <div ref={ref} className={s.decide} {...(group === undefined ? {} : { role: "group", tabIndex: -1, "aria-labelledby": group })}>
      {children === undefined ? null : <div className={s.answers}>{children}</div>}
      {beside === undefined ? null : (
        <p className={s.word} data-tone={tone ?? "quiet"} data-short={(typeof beside === "string" && beside.length < 12) || undefined} id={group} title={children === undefined && typeof said === "string" ? said : undefined} role={group === undefined ? (tone === "danger" ? "alert" : "status") : undefined}>
          {beside}
        </p>
      )}
    </div>
  );
}

export interface AskParts {
  readonly who: string;
  readonly face?: ReactNode;
  /** What it asks for, after its name: "wants to run a command on devbox". */
  readonly wants: ReactNode;
  readonly sign?: Sign | undefined;
  /** What the safety check said, hidden characters, why it is open again. */
  readonly notes?: ReactNode;
  /** A line over the sheet's words, edge to edge: the address of the site it is about. */
  readonly bar?: ReactNode;
  readonly children?: ReactNode;
  /** What fleetd knows of it: where it runs, with which secrets. */
  readonly facts?: ReactNode;
  /** What the person types in, edge to edge at the sheet's foot. */
  readonly fields?: ReactNode;
  readonly decide: ReactNode;
  /** Beside the answers: one short assurance, or a choice that goes with them. */
  readonly aside?: ReactNode;
  /** What opens more of it. */
  readonly end?: ReactNode;
  /** What the toggle opened. */
  readonly opened?: ReactNode;
}

function Mark({ sign }: { sign: Sign }) {
  const { icon: Icon, words } = SIGNS[sign];
  return (
    <div className={s.sign} data-grave={isGrave(sign) || undefined}>
      <Icon strokeWidth={1.5} aria-hidden />
      <span>{words}</span>
    </div>
  );
}

export function Ask(p: AskParts) {
  return (
    <>
      <div className={g.head}>
        {p.face}
        <p>
          <span className={g.who}>{marks(p.who)}</span> {p.wants}
        </p>
      </div>
      <div className={cx(g.sheet, s.sheet)}>
        {p.sign === undefined ? null : <Mark sign={p.sign} />}
        <div className={s.body}>
          {p.bar}
          <div className={s.about}>
            {p.children}
            {p.notes}
            {p.facts}
          </div>
          {p.fields}
        </div>
      </div>
      <div className={s.foot}>
        {p.decide}
        {p.aside}
        {p.end}
      </div>
      {p.opened}
    </>
  );
}
