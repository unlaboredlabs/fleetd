// The agents' small parts, shared by the list and one agent's head: the state dot, the model it thinks with and where
// the work is. Kept here until another screen wants them.
import type { AgentRole, AgentRow, ProfileName } from "../../../shared/contracts";
import { phaseOf } from "../../../shared/glyph";
import { computerWord, reviewModel, runModel } from "../../../shared/finished";
import { ranName, wholeId } from "../../../shared/modelLabel";
import { ContextMenuCopy, ContextMenuItem, cx, profileWord, ROLE_WORD, roleTint, StateGlyph, Text, Truncate, type GlyphState } from "../../ui";
import { MiddleCut } from "../live/parts";
import { steerNext } from "../live/Steer";
import { isFinal } from "../live/words";
import { agentState, STATE_WORD, workPlace } from "./model";
import s from "./agents.module.css";

/** The glyph for a lane's status; a working lane with nothing to show yet is thinking. */
export const glyphOf = (status: AgentRow["status"], thinking = false): GlyphState => {
  if (status === "parked") return "paused";
  const state = agentState(status);
  return state === "working" && thinking ? "thinking" : state;
};

/**
 * The agent's state as a 3×3 dither glyph (StateGlyph): working is grain, thinking walks its ring, the rest hold a
 * shape of their own, and it morphs as the state changes; `still` for a count, where only the shape speaks.
 */
export function StateDot({ status, thinking = false, still = false, seed }: { status: AgentRow["status"]; thinking?: boolean; still?: boolean; seed?: string }) {
  // Seeded by the agent, each glyph keeps its own place in the loop: a list of them never steps as one.
  return (
    <span className={s.state} data-state={agentState(status)}>
      <StateGlyph state={glyphOf(status, thinking)} still={still} phase={phaseOf(seed)} label={thinking && agentState(status) === "working" ? "thinking" : STATE_WORD[status]} />
    </span>
  );
}

type ModelProps = {
  role: AgentRole;
  profile?: ProfileName | undefined;
  model?: string | undefined;
  modelName?: string | undefined;
  effort?: string | undefined;
  threadRef?: unknown;
};

/** What an agent thinks with: its model's short name and reasoning level (withLevel), the same on every role's row;
 * from a hub before model names, the profile it runs on. */
export function modelWord(row: ModelProps): string | undefined {
  if (row.role === "reviewer" || row.role === "qa") return reviewModel(row);
  // A hub before model names sends only the id, shown as a reviewer's is. Launched with neither: said so, never its
  // profile's name (the hub sends none from today's profile).
  const name = ranName(row.modelName, row.model);
  if (name !== "" || row.threadRef !== undefined) return runModel(row, name);
  return row.profile === undefined ? undefined : profileWord(row.profile);
}

/** The recorded model in its role's tint. */
export function ProfilePill(props: ModelProps) {
  const { role } = props;
  const name = modelWord(props);
  if (name === undefined) return null;
  return (
    <span className={s.pill} style={{ color: roleTint(role) }} title={[ROLE_WORD[role], wholeId(props.model)].filter(Boolean).join(", ")}>
      {name}
    </span>
  );
}

export function ComputerSize({ size }: { size: AgentRow["size"] }) {
  return size ? <Text size="xs" tone="quiet">{computerWord(size)}</Text> : null;
}

/** Its PR with the train's word for it, or its branch in mono (its task id in the tooltip); nothing when it has neither yet. */
export function WorkPlaceTag({ row }: { row: Pick<AgentRow, "pr" | "branch"> }) {
  const place = workPlace(row);
  if (place === undefined) return null;
  if (place.kind === "branch") {
    return (
      // As wide as the branch in mono, up to its share of the line: a long one is cut in the middle.
      <span className={s.branch} style={{ flexBasis: `${String(place.text.length + 1)}ch` }} title={place.full}>
        <MiddleCut text={place.text} />
      </span>
    );
  }
  return (
    <span className={cx(s.place, place.tone === "danger" && s.failed, place.tone === "success" && s.merged)}>
      <Truncate size="xs" tone="inherit" expand="none">
        {place.state === undefined ? place.text : `${place.text} · ${place.state}`}
      </Truncate>
    </span>
  );
}

/**
 * An agent's right-click menu, its row's and its mark's: open it, open it to steer while it runs (once it has
 * started), or copy its branch.
 */
export function AgentMenu({ row, href }: { row: AgentRow; href: string }) {
  const { taskId, branch } = row;
  return (
    <>
      <ContextMenuItem onSelect={() => (window.location.hash = href)}>Open</ContextMenuItem>
      {/* Only when its view shows a steer box (AgentWork's, once it has a thread): with none, the box's focus would
          wait for one and take the cursor whenever it showed. */}
      {taskId !== undefined && row.workstreamId !== undefined && row.threadRef !== undefined && !isFinal(row.status) ? (
        <ContextMenuItem
          onSelect={() => {
            steerNext(taskId);
            window.location.hash = href;
          }}
        >
          Steer
        </ContextMenuItem>
      ) : null}
      {branch !== undefined ? <ContextMenuCopy text={branch}>Copy branch</ContextMenuCopy> : null}
    </>
  );
}
