// The orders board and status of every bot, each one read that many places share. An event reads again only the bots
// it concerns ({ projectRef }) and puts them into the whole answer, a hidden window waits until it is shown, and no
// read goes out twice at once: what an event changes while one is on its way is read once that has landed.
import type { QueryClient } from "@tanstack/react-query";
import { BOTS_EACH, withBotOrders, withBotRow } from "../../../shared/bots";
import type { ToolInput, ToolName, ToolOutput } from "../../../shared/contracts";
import { refOf } from "./chat-layer";
import type { ProjectKey } from "./store";

export const FLEET_TOOLS = ["orders_board", "status_get"] as const;
export type FleetTool = (typeof FLEET_TOOLS)[number];
export const isFleetTool = (tool: unknown): tool is FleetTool => FLEET_TOOLS.some((t) => t === tool);

/** Whether this window is hidden; one without a document (a test) never is. */
export const hiddenWindow = (): boolean => typeof document !== "undefined" && document.visibilityState === "hidden";

type Board = ToolOutput<"orders_board">;
type Status = ToolOutput<"status_get">;

/** The whole answer with one bot's part replaced by a newer read of it alone. */
const withBot = (tool: FleetTool, whole: Board | Status, part: Board | Status, bot: ProjectKey): Board | Status =>
  tool === "orders_board"
    ? { ...(whole as Board), orders: withBotOrders((whole as Board).orders, bot, (part as Board).orders) }
    : { ...whole, rows: withBotRow((whole as Status).rows ?? [], bot, (part as Status).row) };

export interface FleetReads {
  /** These bots' part changed: read it again as soon as the reads on their way have landed and the window shows. */
  owe(tool: FleetTool, bots: Iterable<ProjectKey>): void;
  /** Read what is owed, if it can go now. */
  run(tool: FleetTool): void;
  /** The bots an answer of the whole fleet landing now is older than. */
  readonly owed: Readonly<Record<FleetTool, ReadonlySet<ProjectKey>>>;
  /** A read of the whole fleet is going out: it answers all that was owed. */
  settled(tool: FleetTool): void;
}

export const createFleetReads = (o: {
  readonly queryClient: QueryClient;
  readonly toolQuery: <T extends ToolName>(tool: T, input: ToolInput<T>) => { queryKey: readonly unknown[]; queryFn: () => Promise<ToolOutput<T>> };
  readonly readOf: <T extends ToolName>(tool: T, input: ToolInput<T>) => number | undefined;
  /** Whether the read on its way for this query went out before an event that concerns it. */
  readonly outdated: (queryHash: string) => boolean;
}): FleetReads => {
  const { queryClient, toolQuery, readOf } = o;
  const owed: Record<FleetTool, Set<ProjectKey>> = { orders_board: new Set(), status_get: new Set() };
  const reading = new Set<FleetTool>();
  const find = (tool: FleetTool, input: ToolInput<FleetTool>) => queryClient.getQueryCache().find<Board | Status>({ queryKey: toolQuery(tool, input).queryKey, exact: true });
  /** All of it, now, or once the window shows. */
  const readWhole = (tool: FleetTool): void => {
    void queryClient.invalidateQueries({ queryKey: toolQuery(tool, {}).queryKey, exact: true, refetchType: hiddenWindow() ? "none" : "active" });
  };

  const readBot = async (tool: FleetTool, bot: ProjectKey): Promise<void> => {
    const input = { projectRef: refOf(bot) };
    // A screen's own read of this bot, asked before the event: the next one has what it changed.
    const flying = find(tool, input);
    if (flying !== undefined && o.outdated(flying.queryHash)) await flying.promise?.catch(() => undefined);
    const query: { queryKey: readonly unknown[]; queryFn: () => Promise<Board | Status> } = toolQuery(tool, input);
    const part = await queryClient.query({ ...query, staleTime: 0, gcTime: 0, retry: false });
    const whole = find(tool, {});
    // One of the whole fleet that went out since has this already, or is about to.
    if (whole?.state.data === undefined || whole.state.isInvalidated || whole.state.fetchStatus !== "idle") return;
    if ((readOf(tool, input) ?? 0) < (readOf(tool, {}) ?? 0)) return;
    queryClient.setQueryData(whole.queryKey, withBot(tool, whole.state.data, part, bot));
  };

  const run = (tool: FleetTool): void => {
    const whole = find(tool, {});
    if (whole === undefined || owed[tool].size === 0) return;
    if (!whole.isActive()) {
      // Nothing shows it: read when something does.
      owed[tool].clear();
      readWhole(tool);
      return;
    }
    if (whole.state.fetchStatus !== "idle" || hiddenWindow()) return;
    const bots = [...owed[tool]];
    if (whole.state.data === undefined || whole.state.isInvalidated || bots.length > BOTS_EACH) {
      readWhole(tool);
      return;
    }
    if (reading.has(tool)) return;
    reading.add(tool);
    owed[tool].clear();
    void Promise.all(bots.map((bot) => readBot(tool, bot)))
      // A bot that is gone, or a server that can't answer for one alone: the whole fleet says.
      .catch(() => readWhole(tool))
      .finally(() => {
        reading.delete(tool);
        run(tool);
      });
  };

  return {
    owed,
    owe: (tool, bots) => {
      for (const bot of bots) owed[tool].add(bot);
      run(tool);
    },
    run,
    settled: (tool) => owed[tool].clear(),
  };
};
