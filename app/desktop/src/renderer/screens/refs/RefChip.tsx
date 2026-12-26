// One of fleetd's ids in words a person reads (shared/refs: "T5945 finished W890"), as a chip with the thing's name as
// the workspace has it now: an agent's or an order's title, live, and opening it (the agent's work, or what it ended
// with; the order's own view, agents/OrderView), a decision opening the bot's decisions.
// Without a name, keep the id as written, with its tooltip and Copy id menu.
import { memo, type ReactElement } from "react";
import { useData, useHasData, useToolQuery } from "../../src/data/react";
import { selectAgentMaps, selectAgentOrderMap } from "../../src/data/selectors";
import { ContextMenu, ContextMenuCopy, ContextMenuItem, ContextMenuSeparator, cx, Tooltip, type RenderRef } from "../../ui";
import { REF_NOUN, type Ref } from "../../../shared/refs";
import { useHref, useRoute } from "../shell/navigation";
import { panelRoute, type PanelView, type ProjectKey } from "../shell/routes";
import { NAMES_FEATURE, useName } from "./names";
import s from "./refs.module.css";

interface Named {
  /** Its title; undefined while it is read, or when it can't be. */
  readonly title?: string | undefined;
  /** Its project, where it opens. */
  readonly project?: ProjectKey | undefined;
}

const NO_PROJECT = { machineId: "", projectId: "" };

/** An agent or order the live maps don't have, once the board has loaded: read with every other one on screen. */
function HistoricChip(props: RefChipProps) {
  const together = useData((d) => d.features.includes(NAMES_FEATURE));
  if (together) return <NamedChip {...props} />;
  return props.of.kind === "agent" ? <HistoricTaskChip {...props} /> : <HistoricOrderChip {...props} />;
}

function NamedChip(props: RefChipProps) {
  const name = useName(props.of.id);
  return <Chip {...props} named={name != null ? { title: name.title, project: name.projectRef } : {}} />;
}

/** On a workspace without names_get: a read of its own for each. */
function HistoricTaskChip(props: RefChipProps) {
  const task = useToolQuery("task_get", { taskId: props.of.id });
  const t = task.data?.task;
  return <Chip {...props} named={t !== undefined ? { title: t.title, project: t.projectRef } : {}} />;
}

function HistoricOrderChip(props: RefChipProps) {
  const opened = useToolQuery("order_get", { workstreamId: props.of.id });
  const o = opened.data?.order;
  return <Chip {...props} named={o !== undefined ? { title: o.title, project: o.projectRef } : {}} />;
}

function LiveAgentChip(props: RefChipProps) {
  const id = props.of.id;
  const row = useData((d) => selectAgentMaps(d)?.byId.get(id));
  const lane = useData((d) => selectAgentOrderMap(d)?.get(id));
  const boardRead = useData((d) => d.orders !== undefined);
  if (row !== undefined) return <Chip {...props} named={{ title: row.title, project: row.projectRef }} />;
  if (lane !== undefined) return <Chip {...props} named={{ title: lane.title, project: lane.project }} />;
  // Callers that already carry the agent's recorded title and project (e.g. DM log rows) need not fire N `task_get` calls.
  if (props.title !== undefined && props.project !== undefined) {
    return <Chip {...props} named={{ title: props.title, project: props.project }} />;
  }
  if (boardRead) return <HistoricChip {...props} />;
  return <Chip {...props} named={{}} />;
}

function LiveOrderChip(props: RefChipProps) {
  const id = props.of.id;
  const card = useData((d) => d.orders?.[id]);
  const boardRead = useData((d) => d.orders !== undefined);
  if (card !== undefined) return <Chip {...props} named={{ title: card.title, project: card.projectRef }} />;
  if (boardRead) return <HistoricChip {...props} />;
  return <Chip {...props} named={{}} />;
}

/** Where it opens in its project, if it opens anywhere. */
const viewOf = (r: Ref): PanelView | undefined => {
  switch (r.kind) {
    case "agent":
      return { tab: "agents", agent: r.id };
    case "order":
      return { tab: "agents", agent: r.id };
    case "decision":
      return { tab: "decisions" };
    default:
      return undefined;
  }
};

export interface RefChipProps {
  readonly of: Ref;
  /** Inside a clickable row or a one-line slot: it only names the thing; the row keeps the click, the menu and the tooltip. */
  readonly inRow?: boolean;
  /** Its title as the text around it already says it (a DM's sender): shown until the live one is read. */
  readonly title?: string | undefined;
  /** Where it opens when its own project isn't known (a decision, a gone agent): the screen's. */
  readonly project?: ProjectKey | undefined;
}

export const RefChip = memo(function RefChip(props: RefChipProps) {
  if (!useHasData()) return <Chip {...props} named={{}} />;
  if (props.of.kind === "decision" || props.of.kind === "file") return <CheckedChip {...props} />;
  if (props.of.kind === "agent") return <LiveAgentChip {...props} />;
  if (props.of.kind === "order") return <LiveOrderChip {...props} />;
  return <Chip {...props} named={{}} />;
});

const DECISIONS = 500;

/**
 * A decision's or a file's id: "D1" or "F12" is as often Cloudflare's database or a key, so it is a chip only once the
 * bot is found to have it (its decisions, its files), and as written until then or if not. A file says its name.
 */
function CheckedChip(props: RefChipProps) {
  const route = useRoute();
  const where = props.project ?? (route.id === "project" ? route.project : undefined);
  const r = props.of;
  const decision = r.kind === "decision";
  const projectRef = where ?? NO_PROJECT;
  const decisions = useToolQuery("decisions_list", { projectRef, limit: DECISIONS }, { enabled: decision && where !== undefined });
  // One byte, for its name: without an offset, the workspace reads the whole file (up to 25 MiB) and ignores `length`.
  const file = useToolQuery("attachment_get", { projectRef, attachmentId: r.id, offset: 0, length: 1 }, { enabled: !decision && where !== undefined });
  const found = decision ? decisions.data?.decisions.some((d) => d.decisionId === r.id) === true : file.data !== undefined;
  if (!found) return <>{r.id}</>;
  return <Chip {...props} project={where} named={decision ? {} : { title: file.data?.name }} />;
}

/** Only subscribes to route changes when neither the ref nor its caller provided a project. */
function RouteChip(props: RefChipProps & { named: Named }) {
  const route = useRoute();
  const where = route.id === "project" ? route.project : undefined;
  return <ChipView {...props} where={where} />;
}

function Chip(props: RefChipProps & { named: Named }) {
  const knownWhere = props.named.project ?? props.project;
  if (props.inRow === true || knownWhere !== undefined || viewOf(props.of) === undefined) {
    return <ChipView {...props} where={knownWhere} />;
  }
  return <RouteChip {...props} />;
}

function ChipView({ of: r, inRow = false, title, named, where }: RefChipProps & { named: Named; where: ProjectKey | undefined }) {
  const name = named.title ?? title;
  const view = viewOf(r);
  // A gone agent's or order's view has nothing on it: the chip only names it then.
  const opens = view !== undefined && where !== undefined && (name !== undefined || r.kind === "decision");
  const link = useHref();
  const href = opens ? link(panelRoute(where, view)) : undefined;
  const label = name ?? r.id;
  const className = cx(s.chip, name === undefined && s.word);
  const tip = `${REF_NOUN[r.kind]} ${r.id}`;
  // In a row, or a cut line's slot, whose own tooltip and copy hold the words as written.
  if (inRow) {
    return (
      <span className={s.inRow} data-ref={r.id}>
        {label}
      </span>
    );
  }
  return (
    <IdMenu id={r.id} href={href}>
      <Tooltip content={tip}>
        {href === undefined ? (
          <span className={className} data-ref={r.id} tabIndex={0}>
            {label}
          </span>
        ) : (
          <a className={className} href={href} data-ref={r.id}>
            {label}
          </a>
        )}
      </Tooltip>
    </IdMenu>
  );
}

/** Its right-click menu: Open, when it opens, and Copy id. */
function IdMenu({ id, href, children }: { id: string; href?: string | undefined; children: ReactElement }) {
  return (
    <ContextMenu
      menu={() => (
        <>
          {href === undefined ? null : (
            <>
              <ContextMenuItem onSelect={() => (window.location.hash = href)}>Open</ContextMenuItem>
              <ContextMenuSeparator />
            </>
          )}
          <ContextMenuCopy text={id}>Copy id</ContextMenuCopy>
        </>
      )}
    >
      {children}
    </ContextMenu>
  );
}

/** The app's RenderRef (ui RefsContext): every id in words a person reads, as its chip. */
export const renderRef: RenderRef = (r, inRow) => <RefChip of={r} inRow={inRow} />;
