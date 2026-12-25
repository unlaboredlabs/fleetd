// The lines of the hub on show in the hub switcher (Sidebar.tsx HubSwitcher; W607, W714): youMenu.ts words them, each
// one menu row under the list of hubs. All being well there is none. What is off is one row each, plain words then the one action a
// click takes: Retry, Pair again, Update, Try again, Open (a machine's page, Hub › Machines › Updates), Finish (Hub ›
// Setup). A row a member can do nothing about ends in who to ask and does nothing. This app's own update is no hub's:
// one row in the menu under your name (AppItem). The most pressing thing off also marks the switcher (linkMark,
// useWorkMark).
import { ArrowUp } from "lucide-react";
import { useDataLayer, useHub } from "../../src/data/react";
import { useWork } from "./workMark";
import { Arriving, Dot, MenuItem, MenuLabel, MenuSeparator } from "../../ui";
import { useHubState } from "./hubFeed";
import { revealNext } from "../settings/reveal";
import { tabHref } from "../settings/route";
import { useQuiet, useUpdateAct, useUpdateStatus } from "../updates/hooks";
import { useAppUpdate } from "../updates/state";
import { navigate } from "./navigation";
import { startScreen } from "../start/kept";
import { StartLeft } from "../start/startLeft";
import { guideScreen } from "../setup/reopen";
import { versionNumber, type UpdatesState } from "../../../shared/updates";
import { appStatus, type Status } from "../updates/model";
import { menuLines, updateLine, type LineDoes, type LineMark, type MenuLine } from "./youMenu";
import h from "./hubStatus.module.css";
import { onWeb } from "../../src/web";
import { RUNNER_ID } from "../../../shared/providers";

const TONE: Record<Exclude<LineMark, "ring" | "update">, string> = {
  success: "var(--success)",
  warning: "var(--warning)",
  danger: "var(--danger)",
  quiet: "var(--faint)",
  // As your picture's update mark (sidebar.module.css .meMark).
  accent: "var(--link)",
};

/**
 * Hubs & devices at this hub's row, as Settings search opens its "Hub" option: by its reveal key and the page's link,
 * not the search's list of every option, which the first load doesn't carry.
 */
const openHubRow = (key: string): void => {
  revealNext(key);
  window.location.hash = tabHref("hubs");
};

/** Pairing has no screen of the frame's: its own route. */
const pair = (hash: string): void => {
  window.location.hash = hash;
};

/** A line's mark: a plain dot in its state's colour, opened to a ring while the hub restarts; an arrow for an update. */
const Mark = ({ mark }: { mark: LineMark }) =>
  mark === "update" ? <ArrowUp aria-hidden /> : mark === "ring" ? <span className={h.ring} aria-hidden /> : <Dot color={TONE[mark]} />;

/** A row's words. A hub's or machine's `name` in them is the one part cut short when the row is too narrow (a label runs to 40 characters), whole on hover; what is wrong always shows, on a second row if it has to. */
function Words({ children, name }: { children: string; name: string | undefined }) {
  const at = name === undefined || name === "" ? -1 : children.indexOf(name);
  if (name === undefined || at < 0) return children;
  const before = children.slice(0, at);
  const after = children.slice(at + name.length);
  return (
    <span className={h.named}>
      {before === "" ? null : <span className={h.part}>{before}</span>}
      <span className={h.name} title={name}>
        {name}
      </span>
      {after === "" ? null : <span className={h.part}>{after}</span>}
    </span>
  );
}

/** A line as a menu row: its mark, its words, and its action or quiet word at the end; it does nothing without one. */
function LineItem({ line, act }: { line: MenuLine; act: (does: LineDoes) => void }) {
  const { does } = line;
  return (
    <MenuItem
      icon={<span className={h.mark}>{<Mark mark={line.mark} />}</span>}
      data-line={line.key}
      data-mark={line.mark}
      disabled={does === undefined}
      className={h.line}
      hint={line.action !== undefined ? <span className={h.action}>{line.action}</span> : line.aside !== undefined ? <span className={h.aside}>{line.aside}</span> : undefined}
      onSelect={(e) => {
        if (does === undefined) return;
        // Retry and an update's action change the row where it is: the menu stays open on it.
        if (does.to === "retry" || does.to === "update") e.preventDefault();
        act(does);
      }}
    >
      <Words name={line.name}>{line.text}</Words>
    </MenuItem>
  );
}

/**
 * This app's own update, the menu's one row of it whatever hubs it is paired with: one to take or one that didn't go
 * in, in the status's own title with its one button, and one going on in its title alone. One to take waits while a
 * hub offers its `whole` update, which takes this app's too. Null on the web, which has none.
 */
const appLine = (state: UpdatesState | null, whole = false): MenuLine | null => {
  const said = state === null ? null : appStatus(state);
  if (said === null || (said.kind !== "available" && said.kind !== "updating" && said.kind !== "failed")) return null;
  if (whole && said.kind === "available") return null;
  const line = { key: "app", mark: said.kind === "failed" ? "danger" : "update", text: said.title } as const;
  return said.action === undefined ? line : { ...line, action: said.action.label, does: { to: "update", act: said.action.act } };
};

/**
 * An update this person can take now, as the Updates page offers it (the hub's whole update for an owner or admin,
 * else this app's own): one row naming the version it brings, "Update to 0.9.4", whose press is the page's button.
 * Null while there is none to take.
 */
const updateToLine = (status: Status | null): MenuLine | null => {
  if (status?.kind !== "available" || status.action === undefined || status.to === undefined) return null;
  return { key: "app", mark: "accent", text: `Update to ${versionNumber(status.to)}`, does: { to: "update", act: status.action.act } };
};

export const useAppLine = (): MenuLine | null => appLine(useAppUpdate());

/**
 * The update row in the menu under your name: "Update to 0.9.4" while one is there to take (the Updates page's, which
 * its press starts), else this app's own update going on or not taken; nothing while there is none to say.
 */
export function AppItem() {
  const offer = updateToLine(useUpdateStatus());
  const own = useAppLine();
  const line = offer ?? own;
  const update = useUpdateAct();
  // Its one action is the update's own, which changes the row where it is.
  const act = (does: LineDoes) => {
    if (does.to === "update") update(does.act);
  };
  return line === null ? null : <LineItem line={line} act={act} />;
}

/**
 * The hub in scope's update that needs someone, an owner's or admin's to take or one that didn't go in (youMenu.ts
 * updateLine): the hub switcher's dot, its words in the tooltip; null while there is none.
 */
export const useHubUpdate = (): string | null => updateLine(useQuiet(useHubState(), false))?.text ?? null;

/**
 * The hub in scope's lines under the hub switcher's list: what is off with it, each with the one thing to do, headed by
 * its name (`of`) when there are several. The hub's own line shows only when it has something to do (Retry, Pair) or to
 * say (Updating…, Updated, Reconnecting…): all well or connecting, its row says enough, and so there is nothing here.
 */
export function HubLines({ of }: { of?: string | undefined }) {
  const lines = (startLeft: number | null) => <Lines startLeft={startLeft ?? 0} of={of} />;
  return (
    <Arriving fallback={lines(0)}>
      <StartLeft>{lines}</StartLeft>
    </Arriving>
  );
}

function Lines({ startLeft, of }: { startLeft: number; of: string | undefined }) {
  const hub = useHubState();
  const work = useWork();
  const quiet = useQuiet(hub, false);
  const self = useHub();
  // One of the account's fleetd cloud workspaces, not one paired with a code: its key came with the sign-in.
  const account = self.cloud === true && self.codePaired !== true;
  // Small and cheap: read on every render, against the clock.
  // eslint-disable-next-line react-hooks/purity
  const lines = menuLines({ hub, quiet, ...work, startLeft, now: Date.now(), cloud: account }).filter((l) => !(l.key === "hub" && l.action === undefined && l.aside === undefined));
  const layer = useDataLayer();
  const several = work.label !== null;
  const update = useUpdateAct();
  const act = (does: LineDoes) => {
    if (does.to === "retry") return layer.retryNow();
    if (does.to === "update") return update(does.act);
    if (does.to === "pair" && onWeb()) window.location.assign("/web/sign-in");
    // Signed in again where the account is (Settings › fleetd account), never with a pairing code.
    else if (does.to === "pair" && account) openHubRow("hubs.account.signin");
    else if (does.to === "pair") pair(several ? `#/onboarding?another&at=${self.id}` : "#/onboarding");
    else if (does.to === "setup") navigate(guideScreen(self));
    else if (does.to === "accounts") navigate({ id: "settings", tab: "accounts", at: self.id });
    else if (does.to === "start") navigate(startScreen(self.id));
    else if (does.to === "updates") navigate({ id: "settings", tab: "hub.updates", at: self.id });
    else if (does.to === "hosted") {
      // The provider's row, in Hub › Machines (admin/HubPages.tsx reveals it); Try again tests its key there too.
      navigate({ id: "settings", tab: "hub.machines", at: self.id, machine: RUNNER_ID });
      if (does.retry !== undefined) void layer.call("sandbox_test", { provider: does.retry }, { timeoutMs: 60_000 });
    } else if (does.to === "machines") navigate({ id: "settings", tab: "hub.machines", at: self.id, ...(does.machineId === undefined ? {} : { machine: does.machineId }) });
    else openHubRow(several ? `hubs.${self.id}` : "hubs.hub");
  };
  if (lines.length === 0) return null;
  return (
    <>
      <MenuSeparator />
      {of === undefined ? null : <MenuLabel>{of}</MenuLabel>}
      {lines.map((line) => (
        <LineItem key={line.key} line={line} act={act} />
      ))}
    </>
  );
}
