// The agents' small parts, shared by the list and one agent's head: the state dot, the model it thinks with and where
// the work is. Kept here until another screen wants them.
import type { AgentRole, AgentRow, ProfileName } from "../../../shared/contracts";
import { phaseOf } from "../../../shared/glyph";
import { useToolQuery } from "../../src/data/react";
import { ContextMenuCopy, ContextMenuItem, cx, profileWord, ROLE_WORD, roleTint, StateGlyph, Truncate, type GlyphState } from "../../ui";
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

const noInput = {};

/**
 * What an agent thinks with, in a word or two: its model's short name, which the hub sends ("Sonnet 5.5", "Opus 5.5
 * Fast"); from a hub before model picks, the profile it runs on as Settings named it, else the workspace's default;
 * undefined until that is read.
 */
export function useModelWord(row: { modelName?: string | undefined; profile?: ProfileName | undefined }): string | undefined {
  const older = row.modelName === undefined && row.profile === undefined;
  const fallback = useToolQuery("profiles_list", noInput, { enabled: older }).data?.profiles.find((p) => p.default)?.name;
  if (row.modelName !== undefined) return row.modelName;
  const name = row.profile ?? fallback;
  return name === undefined ? undefined : profileWord(name);
}

/** What it thinks with (useModelWord), in its role's tint on a faint wash of it; its role in the hover. */
export function ProfilePill({ role, profile, modelName }: { role: AgentRole; profile: ProfileName | undefined; modelName?: string | undefined }) {
  const name = useModelWord({ modelName, profile });
  if (name === undefined) return null;
  return (
    <span className={s.pill} style={{ color: roleTint(role) }} title={ROLE_WORD[role]}>
      {name}
    </span>
  );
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
