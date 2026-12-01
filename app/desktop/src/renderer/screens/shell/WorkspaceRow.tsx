// One cloud workspace as a picker row: its name, its address, and a facts line (what's in it, who's in it, when you
// last used it) to tell workspaces of the same name apart. The same row and words as the cloud's web picker (fleetd
// cloud's src/web/pick.ts). Move to the cloud lists its destinations with it; the sign-in's workspace picker is meant
// to use it too.
import { Text, cx } from "../../ui";
import s from "./workspaceRow.module.css";

export interface WorkspaceFactsInput {
  readonly bots?: number | undefined;
  readonly people?: number | undefined;
  /** When this person last used it. */
  readonly usedMs?: number | undefined;
  /** When this person joined it, or made it (`made`). */
  readonly joinedMs?: number | undefined;
  readonly made?: boolean | undefined;
}

const plural = (n: number, one: string) => `${String(n)} ${one}${n === 1 ? "" : "s"}`;

/** "just now", "5 min ago", "3 hours ago", "yesterday", "4 days ago", "2 weeks ago", "3 months ago". */
export function ago(ms: number, nowMs: number): string {
  const m = Math.floor(Math.max(nowMs - ms, 0) / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${String(m)} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${plural(h, "hour")} ago`;
  const d = Math.floor(h / 24);
  if (d < 2) return "yesterday";
  if (d < 7) return `${String(d)} days ago`;
  if (d < 30) return `${plural(Math.floor(d / 7), "week")} ago`;
  return `${plural(Math.max(1, Math.floor(d / 30)), "month")} ago`;
}

/**
 * The facts line, joined by " · ": "New, empty" or "N bots"; "Just you" or "N people"; "Used <ago>", else "Made <ago>"
 * or "Joined <ago>". What the workspace doesn't say is left out.
 */
export function workspaceFacts(w: WorkspaceFactsInput, nowMs: number): string {
  const parts: string[] = [];
  if (w.bots !== undefined) parts.push(w.bots === 0 ? "New, empty" : plural(w.bots, "bot"));
  if (w.people !== undefined) parts.push(w.people === 1 ? "Just you" : `${String(w.people)} people`);
  if (w.usedMs !== undefined) parts.push(`Used ${ago(w.usedMs, nowMs)}`);
  else if (w.joinedMs !== undefined) parts.push(`${w.made === true ? "Made" : "Joined"} ${ago(w.joinedMs, nowMs)}`);
  return parts.join(" · ");
}

export function WorkspaceRow(props: {
  name: string;
  address?: string | undefined;
  facts: string;
  /** A small tag beside the name ("Last used"). */
  tag?: string | undefined;
  /** Why it can't be picked, said in place of the tag. */
  off?: string | undefined;
  checked: boolean;
  onPick: () => void;
}) {
  const off = props.off !== undefined;
  return (
    <button
      type="button"
      role="radio"
      aria-checked={props.checked}
      aria-label={props.name}
      disabled={off}
      className={cx(s.row, props.checked && s.on)}
      data-workspace={props.name}
      onClick={props.onPick}
    >
      <span className={s.top}>
        <Text strong>{props.name}</Text>
        {off ? (
          <Text size="xs" tone="warning">
            {props.off}
          </Text>
        ) : props.tag !== undefined ? (
          <span className={s.tag}>
            <Text size="xs">{props.tag}</Text>
          </span>
        ) : null}
      </span>
      {props.address !== undefined ? (
        <Text size="sm" tone="quiet">
          {props.address}
        </Text>
      ) : null}
      <Text size="sm" tone="quiet">
        {props.facts}
      </Text>
    </button>
  );
}
