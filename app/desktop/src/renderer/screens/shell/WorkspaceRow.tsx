// One cloud workspace as a picker row: its name, its address, and a facts line (what's in it, who's in it, when you
// last used it) to tell workspaces of the same name apart. The same row and words as the cloud's web picker (fleetd
// cloud's src/web/pick.ts). Move to the cloud lists its destinations with it, and the picker after sign-in
// (WorkspacePicker.tsx) its workspaces.
import { Text, cx } from "../../ui";
import s from "./workspaceRow.module.css";

// The row's words live in shared/workspaces.ts, which the phone's picker reads too.
export { ago, workspaceFacts, type WorkspaceFactsInput } from "../../../shared/workspaces";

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
