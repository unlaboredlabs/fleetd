import { ArrowLeft, ChevronRight, CircleAlert, Ellipsis, ExternalLink, Plus, TriangleAlert } from "lucide-react";
import { createContext, useContext, useId, type ReactElement, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import { Button, cx, Dialog, Dot, Menu, MenuContent, MenuItem, MenuTrigger, Text, Toggle, Tooltip, type ButtonProps, type TextTone } from "../../ui";
import { selectProjects } from "../../src/data/selectors";
import { useData } from "../../src/data/react";
import type { ProjectSummary } from "./contracts";
import type { Scope } from "./editor";
import { navigate } from "../shell/navigation";
import { useReveal } from "./search";
import s from "./settings.module.css";
import g from "./groups.module.css";

/** The hub's projects, for the pickers: the snapshot's, kept current by the data layer. Undefined until the
 * hub's first snapshot (not an empty list: an empty hub and one still loading must not look alike). */
export const useProjects = (): ReadonlyArray<ProjectSummary> | undefined => useData(selectProjects);

export function scopeName(scope: Scope, projects: ReadonlyArray<ProjectSummary> | undefined): string {
  if (scope.kind === "hub") return "Workspace-wide";
  const p = projects?.find((x) => x.machineId === scope.ref.machineId && x.projectId === scope.ref.projectId);
  return p?.title ?? scope.ref.projectId;
}

/** Asks before a switch drops unsaved edits. */
export function ConfirmDiscard(props: { open: boolean; what: string; why: string; onKeep: () => void; onDiscard: () => void }) {
  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => !open && props.onKeep()}
      title={`Discard your changes to ${props.what}?`}
      description={`They aren't saved. ${props.why}`}
      footer={
        <>
          <Button onClick={props.onKeep}>Keep editing</Button>
          <Button variant="danger" onClick={props.onDiscard}>
            Discard changes
          </Button>
        </>
      }
    />
  );
}

export const PageFrame = createContext<{ title: string; back?: Back; icon?: ReactNode } | null>(null);

/** A page's way back to what opened it: the arrow before its title, named for the page it returns to. */
export interface Back {
  readonly to: string;
  readonly onClick: () => void;
}

/** The sheet's header zone (SettingsSheet.tsx), where a page's head goes, so the page scrolls under it. */
export const HeadSlot = createContext<HTMLElement | null>(null);

export function PageLoading({ title }: { title: string }) {
  return (
    <div className={s.scroll} aria-busy="true">
      <div className={s.column}>
        <PageHead title={title} />
        <SettingsSection><GroupNote>Loading…</GroupNote></SettingsSection>
      </div>
    </div>
  );
}

/**
 * Every Settings page's title, in the window's top row like every page's. A page has no line of description: its
 * title names it, and what there is to explain is the hint of the section or row it is about. What opens the page
 * instead is state the person needs now (`children`: the hub is too old for this page), with a control for the whole
 * page beside it (a full-size field, too tall for the top row). A page opened from another (an item from its list, a
 * machine from Machines, a bot's built-in prompts from its Memory) has a back arrow before its title (`back`), as
 * the Connections sheet's Custom MCP has.
 */
export function PageHead(props: { title: string; icon?: ReactNode; back?: Back | undefined; children?: ReactNode; aside?: ReactNode }) {
  const frame = useContext(PageFrame);
  const slot = useContext(HeadSlot);
  const back = frame?.back ?? props.back;
  const icon = frame?.icon ?? props.icon;
  // The page's head: the way back to what opened it before its title, the set's picture beside the title (a bot's),
  // the control for the whole page at the title's line's end, with a way back when needed. In the sheet it
  // stands in the header zone, over the page that scrolls.
  const head = (
    <header className={s.pageHead}>
      <div className={s.pageTitleRow}>
        <div className={s.pageTitleStart}>
          {back === undefined ? null : (
            <Button variant="quiet" iconOnly aria-label={`Back to ${back.to}`} title={`Back to ${back.to}`} className={s.pageBack} onClick={back.onClick} data-page-back>
              <ArrowLeft aria-hidden />
            </Button>
          )}
          <h1 className={s.pageTitle}>
            {icon === undefined ? null : <span className={s.pageIcon}>{icon}</span>}
            {frame?.title ?? props.title}
          </h1>
        </div>
        {props.aside}
      </div>
    </header>
  );
  return (
    <>
      {slot === null ? head : createPortal(head, slot)}
      {props.children ? (
        <div className={s.pageIntro}>
          <Text tone="quiet">{props.children}</Text>
        </div>
      ) : null}
    </>
  );
}

/** In place of a project's page while the hub has no project. */
export function NoProject() {
  const projects = useProjects();
  if (projects === undefined) return <Text tone="quiet">Loading…</Text>;
  return (
    <div className={s.inline}>
      <Text tone="quiet">No bots yet.</Text>
      <Button size="sm" onClick={() => navigate({ id: "projects.add" })}>
        New bot
      </Button>
    </div>
  );
}

// ---- Settings as a document (DESIGN.md, Settings): every Settings page is built from these, and has no rows, lines or
// cards of its own. A section is a short title over its rows, apart from the next by room; a row is a title and one
// control at its right end; nothing draws a line between rows. A titled section sits on one quiet card in Settings.
// What explains a row or a section
// is its `hint`; the quiet line under a title (`line`, `intro`) is only for state the person needs now.

const said = (hint: ReactNode): boolean => hint !== undefined && hint !== null && hint !== false && hint !== "";

/**
 * The one way a Settings page explains itself: `hint` is what would otherwise be small text under a title. It shows
 * under the title, in the app's tooltip, while the pointer rests on `children` (a row's title and control, a
 * section's label, a list's row) or keyboard focus is inside it, and leaves on Escape, a press or the pointer going.
 * Screen readers get the same words from the page itself (`HintWords`), not from the tooltip, and so does a finger.
 */
function Hinted(props: { hint: ReactNode; children: ReactElement }) {
  if (!said(props.hint)) return props.children;
  return (
    <Tooltip content={props.hint} side="bottom" align="start" offset={HINT_INSET} gap={-6} prose>
      {props.children}
    </Tooltip>
  );
}
/** The tooltip's words start where the title's do: the row's inset less the tooltip's own. */
const HINT_INSET = 6;

/** A hint that explains several choices (a row of radios): one short line each, the choice's name first. */
export function HintLines(props: { lines: ReadonlyArray<readonly [name: string, what: ReactNode] | string> }) {
  return (
    <>
      {props.lines.map((line) =>
        typeof line === "string" ? (
          <span key={line} className={g.hintLine}>
            {line}
          </span>
        ) : (
          <span key={line[0]} className={g.hintLine}>
            <strong>{line[0]}</strong>
            {": "}
            {line[1]}
          </span>
        ),
      )}
    </>
  );
}

/** A hint's words in the page, unseen: what `aria-describedby` names, and what a screen reader reads after the title. */
function HintWords(props: { id: string; hint: ReactNode }) {
  return said(props.hint) ? (
    <span id={props.id} className={cx(s.srOnly, g.hint)} data-hint="">
      {props.hint}
    </span>
  ) : null;
}

/**
 * One section of a page: its title, then its rows, together on a card. What the
 * section is for is its `hint`, on the label (which then takes keyboard focus); `intro` is a line under the label for
 * state only (a warning, why the section can't be changed). A search or a link for `reveal` lands on it; a section
 * that search finds by an option inside it names itself with `part` instead, so one place is one search result. No
 * `title` when it is the page's first or only section, which the page title names. `aside` sits at the label's right
 * end: a section's plus. `bare` holds what is not rows (a long editor, a form that opens in place) as a plain block;
 * `card` puts one self-contained thing on a card.
 */
export function SettingsSection(props: {
  title?: string | undefined;
  reveal?: string | undefined;
  part?: string | undefined;
  hint?: ReactNode | undefined;
  intro?: ReactNode | undefined;
  aside?: ReactNode | undefined;
  bare?: boolean | undefined;
  /**
   * The section holds one thing that stands on its own (the workspace's GitHub App, a plan): on a card even as one
   * row outside Settings.
   */
  card?: boolean | undefined;
  /**
   * A reveal lands on the section itself, at the top, never on its first control: for a section whose first control
   * acts at once on all it holds (the memory changes' Keep all), where a stray Enter would do too much.
   */
  revealWhole?: boolean | undefined;
  children?: ReactNode | undefined;
  /** Marks for tests and the QA screens (`data-…`). */
  data?: Readonly<Record<`data-${string}`, string | undefined>> | undefined;
}) {
  const ref = useReveal<HTMLElement>(props.reveal ?? "", props.revealWhole === true);
  const hintId = useId();
  const hinted = props.title !== undefined && said(props.hint);
  const head = props.title !== undefined || (props.intro !== undefined && props.intro !== null) || props.aside !== undefined;
  return (
    <section
      ref={ref}
      className={g.section}
      aria-label={props.title}
      aria-describedby={hinted ? hintId : undefined}
      data-part={props.reveal ?? props.part}
      tabIndex={-1}
      {...props.data}
    >
      {head ? (
        <div className={g.head}>
          <div className={g.headText}>
            {props.title === undefined ? null : (
              <Hinted hint={hinted ? props.hint : null}>
                <Text as="h2" size="sm" strong tone="quiet" className={g.label} {...(hinted ? { tabIndex: 0 } : {})}>
                  {props.title}
                </Text>
              </Hinted>
            )}
            {hinted ? <HintWords id={hintId} hint={props.hint} /> : null}
            {props.intro === undefined || props.intro === null ? null : (
              <Text size="sm" tone="quiet" className={g.intro}>
                {props.intro}
              </Text>
            )}
          </div>
          {props.aside}
        </div>
      ) : null}
      {props.children === undefined || props.children === null || props.children === false ? null : (
        <div className={props.bare === true ? g.bare : cx(g.group, props.card === true && g.card)}>{props.children}</div>
      )}
    </section>
  );
}

/**
 * One option in a section's group: its title on the left, its one `control` at the right end. At rest that is all of
 * it. What explains the option is its `hint`. `line`, the quiet line under the title, is only for state the person
 * needs now: a current value, an error, a warning before something that can't be undone, or why the control is off
 * and how to turn it on. What a row holds that is more than a control (a list, a form) is its children, full width
 * under the title. A search for `reveal` lands on it. A hinted row with no control beside its title takes keyboard
 * focus on the title, so the hint is in reach of the keyboard as well.
 */
export function SettingsRow(props: {
  reveal?: string | undefined;
  /** Where the row is a place agents or screens run (Hub › Machines): its state as a dot before the title. "none"
   * keeps the dot's room, so a group's titles start in one line. */
  mark?: Mark | "none" | undefined;
  markLabel?: string | undefined;
  title: ReactNode;
  /** The row's name for assistive tech and tests, when `title` isn't plain words. */
  label?: string | undefined;
  hint?: ReactNode | undefined;
  line?: ReactNode | undefined;
  lineTone?: TextTone | undefined;
  /** The one button that fixes what the line says, at its end (a danger or warning line's notice). */
  lineAction?: ReactNode | undefined;
  control?: ReactNode | undefined;
  children?: ReactNode | undefined;
  /** The title's id, for a control that names itself by it (aria-labelledby). */
  titleId?: string | undefined;
  /** The hint's id, for a control that describes itself by it (aria-describedby). */
  hintId?: string | undefined;
  /** Marks for tests and the QA screens (`data-…`). */
  data?: Readonly<Record<`data-${string}`, string | undefined>> | undefined;
  /** Flush with the fields around it, for a row inside a form (a profile's editor) rather than in a group. */
  flush?: boolean | undefined;
}) {
  const ref = useReveal<HTMLElement>(props.reveal ?? "");
  const own = useId();
  const hintId = props.hintId ?? own;
  const label = props.label ?? (typeof props.title === "string" ? props.title : undefined);
  const stop = said(props.hint) && props.control === undefined;
  return (
    <section ref={ref} className={cx(g.row, props.flush === true && g.flush)} aria-label={label} aria-describedby={said(props.hint) ? hintId : undefined} tabIndex={-1} {...props.data}>
      <Hinted hint={props.hint}>
        <div className={g.rowHead}>
          <div className={cx(g.rowText, props.mark !== undefined && g.marked)}>
            {props.mark === undefined ? null : <PlaceMark mark={props.mark} label={props.markLabel} />}
            <Text {...(props.titleId === undefined ? {} : { id: props.titleId })} {...(stop ? { tabIndex: 0, className: g.title } : {})}>
              {props.title}
            </Text>
            <HintWords id={hintId} hint={props.hint} />
            {props.line === undefined || props.line === null || props.line === false ? null : props.lineTone === "danger" || props.lineTone === "warning" ? (
              <Notice tone={props.lineTone} action={props.lineAction}>
                {props.line}
              </Notice>
            ) : (
              <Text size="sm" tone={props.lineTone ?? "quiet"}>
                {props.line}
              </Text>
            )}
          </div>
          {props.control === undefined ? null : <div className={g.control}>{props.control}</div>}
        </div>
      </Hinted>
      {props.children === undefined || props.children === null || props.children === false ? null : <div className={g.below}>{props.children}</div>}
    </section>
  );
}

/** A row whose one control is a switch: the row's title is the switch's own words, so nothing is said twice. */
export function SwitchRow(props: {
  reveal?: string | undefined;
  mark?: Mark | "none" | undefined;
  data?: Readonly<Record<`data-${string}`, string | undefined>> | undefined;
  title: string;
  hint?: ReactNode | undefined;
  line?: ReactNode | undefined;
  lineTone?: TextTone | undefined;
  checked: boolean;
  disabled?: boolean | undefined;
  onCheckedChange: (on: boolean) => void;
  /** A control before the switch (an added model ID's Remove). */
  before?: ReactNode | undefined;
}) {
  const id = useId();
  const hintId = `${id}-hint`;
  return (
    <SettingsRow
      reveal={props.reveal}
      mark={props.mark}
      data={props.data}
      title={<label htmlFor={id}>{props.title}</label>}
      label={props.title}
      hint={props.hint}
      hintId={hintId}
      line={props.line}
      lineTone={props.lineTone}
      control={
        <>
          {props.before}
          <Toggle
            id={id}
            checked={props.checked}
            disabled={props.disabled}
            aria-describedby={said(props.hint) ? hintId : undefined}
            onCheckedChange={props.onCheckedChange}
          />
        </>
      }
    />
  );
}

/**
 * One row of a list in a group (People, Machines, Devices, a project's repos): a glyph, the name with what it is beside
 * it, quiet lines under it for what it is now (never what it means: that is its `hint`, as a row's), and its controls
 * at the right end. A state is its word, coloured (`state`). A row that
 * only needs someone says so with one dot at its end instead (`needs`), why in its tooltip, as the sidebar's rows
 * do; never both. With `open`, the whole row opens what it names, and a chevron trails it; a row that unfolds rows
 * under it instead says so with `expanded`, and its chevron turns down while they show.
 */
export function SettingsListRow({
  ref,
  ...props
}: {
  name: ReactNode;
  /** The row's name for assistive tech and tests. */
  label: string;
  icon?: ReactNode | undefined;
  /** In place of `icon`: the row is a place agents or screens run, its state a dot before the name (SettingsRow's). */
  mark?: Mark | undefined;
  markLabel?: string | undefined;
  /** A quiet word beside the name ("you", a role). */
  meta?: ReactNode | undefined;
  state?: { word: string; tone: TextTone } | undefined;
  hint?: ReactNode | undefined;
  /** In place of `state`: why the row needs someone, as one dot at the row's end; the words are its name and the row's tooltip. */
  needs?: string | undefined;
  children?: ReactNode | undefined;
  /** Notices under the row's words (Notice): apart from them, so a picture stays centred on the name and its lines. */
  notices?: ReactNode | undefined;
  controls?: ReactNode | undefined;
  open?: { href: string } | { onClick: () => void } | undefined;
  /** What `open` opens is a page in the browser: an arrow out trails the row in the chevron's place. */
  external?: boolean | undefined;
  expanded?: boolean | undefined;
  /** Marks for tests and the QA screens (`data-…`). */
  data?: Readonly<Record<`data-${string}`, string | undefined>> | undefined;
  ref?: Ref<HTMLDivElement> | undefined;
}) {
  const name = <Text>{props.name}</Text>;
  const hintId = useId();
  // Why it needs someone, as the row's tooltip: its dot's words, at its end or before its name.
  const needsWords = props.needs ?? (props.mark !== undefined && props.mark !== "ready" ? props.markLabel : undefined);
  return (
    <Hinted hint={props.hint}>
      <div
        ref={ref}
        className={cx(g.listRow, props.icon !== undefined && g.withIcon, props.mark !== undefined && g.withMark, props.open !== undefined && g.opens)}
        role="listitem"
        aria-label={props.label}
        aria-describedby={said(props.hint) ? hintId : undefined}
        {...props.data}
      >
        {props.icon === undefined ? null : (
          <span className={g.icon} aria-hidden>
            {props.icon}
          </span>
        )}
        {props.mark === undefined ? null : <PlaceMark mark={props.mark} label={props.markLabel} />}
        <div className={g.rowText}>
          <div className={g.name}>
            {props.open === undefined ? (
              name
            ) : "href" in props.open ? (
              <a className={g.opener} href={props.open.href} title={needsWords}>
                {name}
              </a>
            ) : (
              <button type="button" className={g.opener} aria-expanded={props.expanded} onClick={props.open.onClick} title={needsWords}>
                {name}
              </button>
            )}
            {props.meta === undefined || props.meta === null ? null : <Text size="sm" tone="quiet">
                {props.meta}
              </Text>}
            {props.state === undefined ? null : (
              <Text size="sm" tone={props.state.tone}>
                {props.state.word}
              </Text>
            )}
            <HintWords id={hintId} hint={props.hint} />
          </div>
          {props.children}
        </div>
        {props.controls === undefined && props.open === undefined && props.needs === undefined ? null : (
          <div className={g.control}>
            {props.needs === undefined ? null : (
              <span className={g.needs}>
                <Dot color="var(--warning)" label={props.needs} />
              </span>
            )}
            {props.controls}
            {props.open === undefined ? null : props.external === true ? (
              <ExternalLink className={g.chevron} aria-hidden />
            ) : (
              <ChevronRight className={g.chevron} data-open={props.expanded === true ? "" : undefined} aria-hidden />
            )}
          </div>
        )}
        {/* After the controls, so the grid places them on the words' line and the notices on a line of their own. */}
        {props.notices === undefined || props.notices === null || props.notices === false ? null : <div className={g.rowNotices}>{props.notices}</div>}
      </div>
    </Hinted>
  );
}

/**
 * A place's state, as one dot: ready (it runs agents or screens now), needs someone (offline, logged out), failed (a
 * provider refused its key) or off (not connected, nothing to run on). "none" is its room, empty. Its words are its
 * label; the row says them where they matter.
 */
export type Mark = "ready" | "starting" | "needs" | "failed" | "off";

export function PlaceMark({ mark, label }: { mark: Mark | "none"; label?: string | undefined }) {
  return (
    <span className={g.mark} data-mark={mark} {...(label === undefined || mark === "none" ? { "aria-hidden": true } : { role: "img", "aria-label": label })} />
  );
}

/** A list's rows on their section's card, no lines between them. `nested`: the rows a row of another list unfolds, set in under it. */
export function SettingsList(props: { label: string; nested?: boolean | undefined; children: ReactNode }) {
  return (
    <div className={cx(g.list, props.nested === true && g.nested)} role="list" aria-label={props.label}>
      {props.children}
    </div>
  );
}

/** Add is a plus, at the end of its row or its section's label; its words are its name and tooltip. */
export function AddButton({ label, ...rest }: Omit<ButtonProps, "children" | "iconOnly" | "variant"> & { label: string; ref?: Ref<HTMLButtonElement> | undefined }) {
  return (
    <Button variant="ghost" iconOnly aria-label={label} title={label} className={g.add} {...rest}>
      <Plus size={16} aria-hidden />
    </Button>
  );
}

/**
 * A plus that adds in more than one way (New skill or Install from a source…): the ways are its menu's items, so the
 * row or section still ends in one control.
 */
export function AddMenu(props: { label: string; disabled?: boolean | undefined; items: ReadonlyArray<{ label: string; onSelect: () => void; disabled?: boolean | undefined }> }) {
  return (
    <Menu>
      <MenuTrigger asChild disabled={props.disabled}>
        <AddButton label={props.label} disabled={props.disabled} />
      </MenuTrigger>
      <MenuContent align="end">
        {props.items.map((i) => (
          <MenuItem key={i.label} disabled={i.disabled === true} onSelect={i.onSelect}>
            {i.label}
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

/** Danger is one red pill: Delete project, Remove machine. What it does is confirmed in a dialog. */
export function DangerButton({ className, ...rest }: Omit<ButtonProps, "variant">) {
  return <Button variant="danger" className={cx(g.danger, className)} {...rest} />;
}

/**
 * Words a group holds that aren't a row, and only state: Loading…, an empty list, an error. Never an explanation.
 * An empty list's note holds the one thing that adds its first (`action`) on its own line, rather than pointing at
 * a plus elsewhere.
 */
export function GroupNote(props: { tone?: TextTone | undefined; action?: ReactNode; children: ReactNode }) {
  // Loading is the shape of what comes: two quiet rows that breathe, the words for assistive tech.
  if (props.children === "Loading…") {
    return (
      <div className={g.loading} role="status">
        <span className={s.srOnly}>Loading…</span>
        <span className={g.ghostRow} aria-hidden />
        <span className={g.ghostRow} aria-hidden />
      </div>
    );
  }
  if (props.action !== undefined && props.action !== null) {
    return (
      <div className={cx(g.note, g.noteAction)}>
        <Text tone={props.tone ?? "quiet"}>{props.children}</Text>
        {props.action}
      </div>
    );
  }
  return (
    <Text className={g.note} tone={props.tone ?? "quiet"}>
      {props.children}
    </Text>
  );
}


/**
 * What a page or list holds when it has nothing yet: its glyph, one line saying so, and the one thing that makes the
 * first (New bot), centred in its group.
 */
export function EmptyState(props: { icon: ReactNode; title: string; action?: ReactNode }) {
  return (
    <div className={g.empty}>
      <span className={g.emptyIcon} aria-hidden>
        {props.icon}
      </span>
      <Text strong>{props.title}</Text>
      {props.action}
    </div>
  );
}

/**
 * What went wrong or needs a look, as one compact notice: a tinted box, its mark, the words in the text's own colour
 * (never a wall of red), and the one action that fixes it.
 */
export function Notice(props: { tone: "warning" | "danger"; children: ReactNode; action?: ReactNode }) {
  return (
    <div className={g.notice} data-tone={props.tone} role={props.tone === "danger" ? "alert" : "status"}>
      {props.tone === "danger" ? <CircleAlert className={g.noticeMark} aria-hidden /> : <TriangleAlert className={g.noticeMark} aria-hidden />}
      <span className={g.noticeText}>{props.children}</span>
      {props.action === undefined ? null : <span className={g.noticeAction}>{props.action}</span>}
    </div>
  );
}

/** A row's actions past its first, behind one quiet "…": Test, Replace, Disconnect. The last may be a danger. */
export function RowMenu(props: { label: string; disabled?: boolean | undefined; items: ReadonlyArray<{ label: string; onSelect: () => void; danger?: boolean }> }) {
  return (
    <Menu>
      <MenuTrigger asChild disabled={props.disabled}>
        <Button size="sm" variant="ghost" iconOnly aria-label={`${props.label}: more`} title="More">
          <Ellipsis size={16} aria-hidden />
        </Button>
      </MenuTrigger>
      <MenuContent align="end">
        {props.items.map((i) => (
          <MenuItem key={i.label} danger={i.danger === true} onSelect={i.onSelect}>
            {i.label}
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}
