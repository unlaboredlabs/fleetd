// fleetd's own workspace picker after a cloud sign-in (decision hosted.web-app: the workspace picked after sign-in),
// the web's (fleetd cloud's src/web/pick.ts) in the app: for a person in more than one workspace, each one a row that
// tells it apart (WorkspaceRow: its name, its address, its bots or "New, empty", its people, when they last used it),
// the one used last first and chosen, so Open opens it. The sign-in already opened that one (FinishOutcome.picked),
// so closing the picker leaves it on screen. With one workspace, or none read, it never shows.
//
// Asked from the sign-in (onboarding/SignIn.tsx), whose screen goes as soon as a workspace connects: the question is
// kept here and the dialog lives in the shell (Shell.tsx), which stays.
import { memo, useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { WorkspaceChoice } from "../../../shared/cloud";
import type { HubId } from "../../../shared/hubs";
import { preselected } from "../../../shared/workspaces";
import { Button, Dialog, Text } from "../../ui";
import { navigate } from "./navigation";
import { openHub } from "./sidebarLayout";
import { WorkspaceRow, workspaceFacts } from "./WorkspaceRow";
import s from "./workspaceRow.module.css";

/** A sign-in that connected more than one workspace: who signed in, and the one opened first. */
export interface PickAsk {
  readonly email: string;
  readonly picked?: HubId | undefined;
}

let asked: PickAsk | null = null;
const listeners = new Set<() => void>();
const tell = () => {
  for (const l of listeners) l();
};

/** Shows the picker for a sign-in that connected `teams` workspaces; one or none shows nothing. */
export const askWorkspace = (ask: PickAsk, teams: number): void => {
  if (teams < 2) return;
  asked = ask;
  tell();
};

const done = () => {
  asked = null;
  tell();
};

const usePickAsk = () =>
  useSyncExternalStore(
    (on) => {
      listeners.add(on);
      return () => void listeners.delete(on);
    },
    () => asked,
  );

/** The rows, read once per sign-in: null while they load. */
function useChoices(ask: PickAsk | null): ReadonlyArray<WorkspaceChoice> | null {
  const [read, setRead] = useState<{ ask: PickAsk; list: ReadonlyArray<WorkspaceChoice> } | null>(null);
  useEffect(() => {
    if (ask === null) return;
    let live = true;
    void window.fleetd.cloud.workspaces().then((list) => {
      if (!live) return;
      // One or none read: the sign-in's own choice stands, with nothing to pick between.
      if (list.length < 2) done();
      else setRead({ ask, list });
    });
    return () => {
      live = false;
    };
  }, [ask]);
  return read !== null && read.ask === ask ? read.list : null;
}

export const WorkspacePicker = memo(function WorkspacePicker() {
  const ask = usePickAsk();
  const list = useChoices(ask);
  return ask === null || list === null ? null : <Picker key={ask.email + String(list.length)} ask={ask} list={list} />;
});

/** The dialog itself, as the shell shows it (and its tests and screenshots, with a list given). */
export function Picker({ ask, list, now }: { ask: PickAsk; list: ReadonlyArray<WorkspaceChoice>; now?: number }) {
  // When it opened: its "Used 5 min ago" lines hold still while it shows.
  const [at] = useState(() => now ?? Date.now());
  const first = preselected(list, (w) => w.hub === ask.picked);
  const [chosen, setChosen] = useState<HubId | undefined>(first?.hub);
  const open = useCallback(() => {
    if (chosen !== undefined) openHub(chosen);
    done();
  }, [chosen]);
  const top = list[0];
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) done();
      }}
      title="Pick a workspace"
      description={`Signed in as ${ask.email}`}
      footer={
        <Button variant="primary" onClick={open} disabled={chosen === undefined}>
          Open
        </Button>
      }
    >
      <div className={s.list} data-screen="workspace-picker">
        <div
          className={s.rows}
          role="radiogroup"
          aria-label="Workspace"
        >
          {list.map((w) => (
            <WorkspaceRow
              key={w.hub}
              name={w.name}
              address={w.address}
              facts={workspaceFacts(w, at)}
              tag={w === top && w.usedMs !== undefined ? "Last used" : undefined}
              checked={chosen === w.hub}
              onPick={() => setChosen(w.hub)}
            />
          ))}
        </div>
        <Text size="sm" tone="quiet">
          Two look alike? Rename one in{" "}
          <Button
            variant="link"
            onClick={() => {
              if (chosen !== undefined) openHub(chosen);
              done();
              navigate({ id: "settings", tab: "hubs" });
            }}
          >
            {"Settings › Workspaces & devices"}
          </Button>
          .
        </Text>
      </div>
    </Dialog>
  );
}
