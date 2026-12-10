// Move to the cloud (decision hosted.move-hub-to-cloud): a self-hosted hub, whole, into an empty fleetd cloud team.
// The foot of Settings › Workspace › Machines opens a short sheet listing the person's cloud workspaces this app is already
// signed in to, read with the keys it holds (no second sign-in): the empty ones to pick, the others saying why not,
// and a new one made for the move. Only with none, or with this app's keys there no longer taken, does it ask to sign
// in, saying which. Then Move: main hands the hub the team's address and this device's key there (the page never sees
// it); the hub packs, uploads, the cloud loads it, and the sheet follows hub_move_status with how far each step is,
// then each machine rejoining the team by itself. Done, the app opens the team. A move that stops says why and the
// one way forward whenever the sheet opens (the hub keeps it until the next Move or Undo); nothing changed.
// A moved hub shows a banner (MovedBanner) over every screen, with Undo.
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { closeMove, openMove, useMoveOpen } from "./moveOpen";
import type { HubMove, HubMoveMachine } from "../../../shared/contracts";
import type { MoveTakes, MoveTarget } from "../../../shared/cloud";
import { MOVE_TO_CLOUD } from "../../../shared/settingsPages";
import { useDataLayer, useHub, useHubs } from "../../src/data/react";
import { Button, Dialog, Text } from "../../ui";
import { refreshCloud, useCloud } from "../onboarding/cloud";
import { errorText, useHubCall } from "../settings/hub";
import { SettingsRow, SettingsSection } from "../settings/parts";
import { switchHub } from "../shell/hubSwipe";
import { useAdministers } from "./role";
import { WorkspaceRow, workspaceFacts } from "../shell/WorkspaceRow";
import m from "./move.module.css";
import b from "../onboarding/onboarding.module.css";

const noInput = {};
const BUSY: ReadonlyArray<HubMove["phase"]> = ["packing", "uploading", "loading"];

/** The hub's move, read every second while `fast`, every 5 s while a move is running, and otherwise only once (no idle polling). */
function useMove(fast: boolean, enabled = true): { move: HubMove | undefined; refetch: () => void } {
  const layer = useDataLayer();
  const q = useQuery({
    ...layer.toolQuery("hub_move_status", noInput),
    enabled,
    refetchInterval: (query) => {
      if (fast) return 1000;
      const phase = query.state.data?.move.phase;
      return phase !== undefined && BUSY.includes(phase) ? 5_000 : false;
    },
    retry: false,
  });
  return { move: q.data?.move, refetch: () => void q.refetch() };
}

/**
 * Whether Move to the cloud is offered here: on a self-hosted hub this build can move to fleetd cloud, which serves
 * the move, to an owner or admin (`administers`; the row is in their Workspace group alone). Its row and Settings
 * search's option show only then.
 */
export function useMoveShown(administers = true): HubMove | undefined {
  const hub = useHub();
  const { state } = useCloud();
  const offered = administers && state.available && hub.cloud !== true;
  const { move } = useMove(false, offered);
  return offered ? move : undefined;
}

/**
 * The foot of Settings › Workspace › Machines while the move is offered (useMoveShown): one row whose Move… opens the
 * sheet, as Settings search's Move to the cloud does (moveOpen.ts). The sheet stays while it's open, even when the
 * row's read blinks (a reconnect resets it): it says how the move ends.
 */
export function MoveToCloud() {
  const open = useMoveOpen();
  const move = useMoveShown();
  // Machines closed, or Settings, takes the sheet with it.
  useEffect(() => closeMove, []);
  if (move === undefined && !open) return null;
  return (
    <>
      {move !== undefined ? (
        <SettingsSection data={{ "data-move": move.phase }}>
          <SettingsRow
            title={MOVE_TO_CLOUD}
            hint="Moves this workspace, whole, into an empty fleetd cloud workspace: its bots, their memory and history, and its people. Its machines join the cloud workspace by themselves."
            control={
              <Button variant="secondary" onClick={openMove}>
                {move.phase === "idle" ? "Move…" : "Open"}
              </Button>
            }
          />
        </SettingsSection>
      ) : null}
      {open ? <MoveSheet onClose={closeMove} /> : null}
    </>
  );
}

/** A machine's state in words, as the sheet and the banner say it. */
export const machineWords = (x: HubMoveMachine): string =>
  x.state === "joined"
    ? "Rejoined"
    : x.state === "rejoining"
      ? "Rejoining…"
      : x.state === "offline"
        ? "Rejoins when it's back online"
        : x.state === "updating"
          ? "Updating fleetd first"
          : x.why !== undefined
            ? "Waiting"
            : "Moves too";

const pending = (move: HubMove) => move.machines.some((x) => x.state === "waiting" || x.state === "rejoining" || x.state === "updating");

/** The team's hub in this app: the one picked here, else the account's hub of the team's name. */
function useTeamHub(name: string | undefined, picked?: MoveTarget): { id: string; label: string } | undefined {
  const hubs = useHubs();
  const at = hubs.find((h) => h.cloud === true && (picked !== undefined ? h.id === picked.hub : h.label === name));
  return at === undefined ? undefined : { id: at.id, label: at.label };
}

function Machines({ move }: { move: HubMove }) {
  if (move.machines.length === 0) return null;
  return (
    <ul className={m.machines} aria-label="Machines">
      {move.machines.map((x) => (
        <li key={x.machineId} data-machine={x.machineId} data-state={x.state}>
          <Text>{x.name}</Text>
          <Text size="sm" tone={x.state === "joined" ? "success" : x.why !== undefined && x.state !== "offline" ? "warning" : "quiet"} {...(x.why === undefined ? {} : { title: x.why })}>
            {machineWords(x)}
          </Text>
        </li>
      ))}
    </ul>
  );
}

/** A workspace's hub, or NEW: a workspace made for this move. */
type Pick = string;
type Local =
  | { at: "finding" }
  | { at: "signin"; why: "none" | "expired" }
  | { at: "signing" }
  | { at: "pick"; targets: MoveTarget[]; chosen: Pick | undefined; now: number }
  | { at: "handing" }
  | { at: "refused"; message: string };

const NEW: Pick = "new";

/** Bytes as the hub says them: "480 MB". */
export const sizeText = (bytes: number): string => {
  const units = ["B", "kB", "MB", "GB", "TB"];
  let n = bytes;
  let u = 0;
  while (n >= 1000 && u < units.length - 1) {
    n /= 1000;
    u++;
  }
  return `${u === 0 || n >= 100 ? String(Math.round(n)) : n.toFixed(1)} ${units[u] ?? "B"}`;
};

/** How far the step is, 0 to 1; undefined when the hub doesn't say. */
const share = (move: HubMove): number | undefined => {
  const p = move.progress;
  if (p !== undefined && p.total > 0) return Math.min(1, p.done / p.total);
  if (move.phase === "uploading" && move.totalBytes) return Math.min(1, (move.bytes ?? 0) / move.totalBytes);
  return undefined;
};
const pct = (move: HubMove) => Math.round((share(move) ?? 0) * 100);

/** What fleetd cloud is doing at each of its import's steps (checking and staging count bytes, loading rows). */
const LOADING: Partial<Record<string, string>> = {
  checking: "is checking the upload",
  staging: "is unpacking it",
  loading: "is loading chats, orders and the rest",
  finishing: "is finishing: people, memory and skills",
};

/** The sheet's line while the move runs. */
export const progressLine = (move: HubMove): string => {
  const team = move.team ?? "fleetd cloud";
  const p = move.progress;
  switch (move.phase) {
    case "packing":
      if (p?.step === "rows") return `Packing up this workspace… ${String(p.done)} of ${String(p.total)} parts`;
      if (p?.step === "files") return `Packing files… ${sizeText(p.done)} of ${sizeText(p.total)}`;
      return "Packing this workspace…";
    case "uploading":
      return `Uploading to ${team}… ${String(pct(move))}%`;
    case "loading": {
      // The cloud's own steps, each named, so its bar starting again at the next step reads as the next step.
      const doing = LOADING[p?.step ?? ""] ?? "is loading this workspace";
      if (p?.step === "finishing") return `${team} ${doing}…`;
      return share(move) === undefined ? `${team} ${doing}…` : `${team} ${doing}… ${String(pct(move))}%`;
    }
    default:
      return "";
  }
};

/** Why a workspace can't take this one, said on its row. */
const OFF: Record<Exclude<MoveTakes, "yes">, string> = {
  has_data: "Has bots or data",
  busy: "Another move is going in",
  not_owner: "Only its owner can move into it",
  signed_out: "Signed out here",
  offline: "Can't reach it now",
};

/** The failures whose way forward is another workspace or a new sign-in, not the same one again. */
const ELSEWHERE = new Set(["not_empty", "signed_out"]);

export function MoveSheet({ onClose }: { onClose: () => void }) {
  const hub = useHub();
  const call = useHubCall();
  const [local, setLocal] = useState<Local>({ at: "finding" });
  const [chosen, setChosen] = useState<MoveTarget>();
  const [startedHere, setStartedHere] = useState(false);
  // A failure read and set aside (Try again): the sheet goes on to the workspaces.
  const [dismissed, setDismissed] = useState(false);
  const { move, refetch } = useMove(true);
  const team = useTeamHub(move?.team, chosen);
  const busy = move !== undefined && BUSY.includes(move.phase);
  const shown = move !== undefined && (busy || move.phase === "done" || (move.phase === "failed" && move.failure !== undefined && !dismissed));

  // Done with every machine handed over (or offline, to come later), and nothing left out to read first: the app opens
  // the team. With something left out (fleetd's GitHub App to install there, say), the sheet stays to say it.
  const settled = move?.phase === "done" && !pending(move) && (move.skipped ?? []).length === 0;
  useEffect(() => {
    if (settled && startedHere && team !== undefined) {
      onClose();
      switchHub(team.id);
    }
  }, [settled, startedHere, team, onClose]);

  /** The workspaces this app is signed in to, read with its keys; a sign-in asked only with none that works. */
  const show = (targets: MoveTarget[]) => {
    if (!targets.some((t) => t.takes !== "signed_out")) return setLocal({ at: "signin", why: targets.length === 0 ? "none" : "expired" });
    const first = targets.find((t) => t.takes === "yes");
    if (first !== undefined) setChosen(first);
    setLocal({ at: "pick", targets, chosen: first?.hub ?? NEW, now: Date.now() });
  };
  const find = async () => {
    setLocal({ at: "finding" });
    show(await window.fleetd.cloud.moveTargets());
  };

  // Once, as the sheet opens; later finds are the person's own. A move under way or its end is shown instead.
  useEffect(() => {
    if (!shown) void window.fleetd.cloud.moveTargets().then(show);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const signIn = async () => {
    setLocal({ at: "signing" });
    const signed = await window.fleetd.cloud.signIn({ move: true });
    if (!signed.ok) {
      setLocal(signed.cancelled === true ? { at: "signin", why: "none" } : { at: "refused", message: `${signed.failure.message}${signed.failure.fix ? ` ${signed.failure.fix}` : ""}` });
      return;
    }
    // Invitations are another team's: the move goes into the person's own.
    const finished = await window.fleetd.cloud.finish([]);
    if (!finished.ok) return setLocal({ at: "refused", message: `${finished.failure.message}${finished.failure.fix ? ` ${finished.failure.fix}` : ""}` });
    // Signed in now: Settings › Hubs & devices and the rest read it, as after the first screen's sign-in.
    void refreshCloud();
    await find();
  };

  const go = async (target: MoveTarget) => {
    setLocal({ at: "handing" });
    setStartedHere(true);
    setDismissed(false);
    const out = await window.fleetd.cloud.move(hub.id, target.hub);
    if (!out.ok) {
      setStartedHere(false);
      setLocal({ at: "refused", message: out.message });
      return;
    }
    refetch();
  };

  /** Into a workspace made now, asked on one of the person's that still takes this app's key. */
  const goNew = async (targets: MoveTarget[]) => {
    const from = targets.find((t) => t.takes !== "signed_out" && t.takes !== "offline") ?? targets.find((t) => t.takes !== "signed_out");
    if (from === undefined) return setLocal({ at: "signin", why: "expired" });
    setLocal({ at: "handing" });
    const name = hub.label.trim() || "Moved workspace";
    const made = await window.fleetd.cloud.newWorkspace(from.hub, name);
    if (!made.ok) return setLocal({ at: "refused", message: `${made.failure.message}${made.failure.fix ? ` ${made.failure.fix}` : ""}` });
    const target: MoveTarget = { hub: made.hub, name, takes: "yes" };
    setChosen(target);
    await go(target);
  };

  const stop = () => void call("hub_move_cancel", noInput).then(refetch, (e: unknown) => setLocal({ at: "refused", message: errorText(e) }));

  let body: React.ReactNode;
  let footer: React.ReactNode;
  if (shown) {
    const line =
      move.phase === "done" ? `Moved to ${move.team ?? "fleetd cloud"}.` : move.phase === "failed" ? (move.failure?.message ?? "The move stopped.") : progressLine(move);
    const part = share(move);
    body = (
      <div className={m.body} data-move-phase={move.phase}>
        <p role={move.phase === "failed" ? "alert" : "status"} className={m.line}>
          <Text tone={move.phase === "failed" ? "danger" : "default"}>{line}</Text>
        </p>
        {busy ? (
          <div className={m.bar} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={part === undefined ? undefined : pct(move)}>
            <span data-indeterminate={part === undefined || undefined} style={part === undefined ? undefined : { width: `${String(pct(move))}%` }} />
          </div>
        ) : null}
        {move.phase === "failed" && move.failure !== undefined ? <Text tone="quiet">{move.failure.fix}</Text> : null}
        {move.phase !== "failed" ? <Machines move={move} /> : null}
        {move.phase === "done" && move.skipped !== undefined && move.skipped.length > 0 ? (
          <div className={m.left} data-move-skipped="">
            <Text size="sm" tone="quiet">
              Not moved
            </Text>
            <ul aria-label="Not moved">
              {move.skipped.map((line) => (
                <li key={line}>
                  <Text size="sm">{line}</Text>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    );
    footer =
      move.phase === "failed" ? (
        <>
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
          <Button
            variant="primary"
            onClick={() => {
              setStartedHere(false);
              // The same workspace again, in one click, when it's still the way forward; else the workspaces again.
              if (chosen !== undefined && !ELSEWHERE.has(move.failure?.reason ?? "")) void go(chosen);
              else {
                setDismissed(true);
                void find();
              }
            }}
          >
            Try again
          </Button>
        </>
      ) : move.phase === "done" ? (
        <Button variant="primary" disabled={team === undefined} onClick={() => team !== undefined && (onClose(), switchHub(team.id))}>
          {`Open ${team?.label ?? move.team ?? "the workspace"}`}
        </Button>
      ) : move.phase === "loading" ? null : (
        // While the cloud loads it, all or nothing, there is nothing to stop: no button at all.
        <Button variant="ghost" onClick={stop}>
          Stop
        </Button>
      );
  } else if (local.at === "pick") {
    const now = local.now;
    const recent = local.targets.reduce<MoveTarget | undefined>((a, t) => (t.usedMs !== undefined && (a?.usedMs === undefined || t.usedMs > a.usedMs) ? t : a), undefined);
    const pick = (to: Pick) => {
      setChosen(local.targets.find((t) => t.hub === to));
      setLocal({ ...local, chosen: to });
    };
    body = (
      <div className={m.body}>
        <Text tone="quiet">Into</Text>
        <div className={m.targets} role="radiogroup" aria-label="Workspace">
          {local.targets.map((t) => (
            <WorkspaceRow
              key={t.hub}
              name={t.name}
              address={t.address}
              facts={workspaceFacts(t, now)}
              tag={t === recent ? "Last used" : undefined}
              off={t.takes === "yes" ? undefined : OFF[t.takes]}
              checked={local.chosen === t.hub}
              onPick={() => pick(t.hub)}
            />
          ))}
          <WorkspaceRow name="A new workspace" facts={`Made now for this move, named ${hub.label.trim() || "Moved workspace"}`} checked={local.chosen === NEW} onPick={() => pick(NEW)} />
        </div>
        {move !== undefined ? <Machines move={move} /> : null}
      </div>
    );
    const into = local.targets.find((t) => t.hub === local.chosen);
    footer = (
      <>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" disabled={local.chosen === undefined} onClick={() => (local.chosen === NEW ? void goNew(local.targets) : into !== undefined && void go(into))}>
          Move
        </Button>
      </>
    );
  } else {
    body =
      local.at === "refused" ? (
        <p role="alert" className={m.line}>
          <Text tone="danger">{local.message}</Text>
        </p>
      ) : local.at === "signin" ? (
        <Text>
          {local.why === "expired"
            ? "This app's sign-in to fleetd cloud has ended. Sign in again to choose the workspace this one moves into."
            : "Sign in to fleetd cloud to choose the workspace this one moves into."}
        </Text>
      ) : local.at === "signing" ? (
        <Text tone="quiet">Finish signing in in your browser…</Text>
      ) : local.at === "handing" ? (
        <Text tone="quiet">Starting…</Text>
      ) : (
        <Text tone="quiet">Looking for your fleetd cloud workspaces…</Text>
      );
    footer =
      local.at === "signing" ? (
        <Button variant="ghost" onClick={() => void window.fleetd.cloud.cancel()}>
          Cancel
        </Button>
      ) : (
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          {local.at === "signin" ? (
            <Button variant="primary" onClick={() => void signIn()}>
              Sign in to fleetd cloud
            </Button>
          ) : local.at === "refused" ? (
            <Button variant="primary" onClick={() => void find()}>
              Try again
            </Button>
          ) : null}
        </>
      );
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Move to the cloud"
      description={shown ? undefined : "Moves this workspace's bots, chats, memory, orders and vault into a workspace on fleetd cloud, and its machines join that one. This copy pauses."}
      footer={footer}
    >
      <div data-screen="settings.hub.move">{body}</div>
    </Dialog>
  );
}

/**
 * Over every screen of a hub that moved (or is moving): its bots are paused here; Undo runs them here again. Moved,
 * it says the cloud workspace is the live one and this copy only keeps Undo (and the recordings the move left), and
 * Remove takes this copy out of the app once the person is sure: Undo goes with it.
 */
export function MovedBanner() {
  const hub = useHub();
  const hubs = useHubs();
  const administers = useAdministers();
  const call = useHubCall();
  const { move, refetch } = useMove(false, hub.cloud !== true);
  const team = useTeamHub(move?.paused?.team);
  const [error, setError] = useState<string>();
  const [removing, setRemoving] = useState(false);
  if (move?.paused === undefined) return null;
  const done = move.phase === "done" || move.phase === "failed";
  const recordings = (move.skipped ?? []).some((s) => /recording/i.test(s));
  const kept = recordings ? "Undo and its screen recordings" : "Undo";
  // Failed while the pause stays: this hub lost track of the move, so whether the team has its bots is for the person to see.
  const text =
    move.phase === "done"
      ? `This workspace moved to fleetd cloud: ${move.paused.team} is the live one now. This copy is paused and only keeps ${kept}.`
      : move.phase === "failed"
        ? `This workspace's move to fleetd cloud (${move.paused.team}) may not have finished. Its bots are paused here until you check the workspace.`
        : `Moving this workspace to fleetd cloud (${move.paused.team})… Its bots are paused until it's done.`;
  return (
    <div className={b.banner} data-tone="warning" role="status" data-banner="moved">
      <div className={b.bannerLine}>
        <Text>{error ?? text}</Text>
        <span className={b.bannerAction}>
          {team !== undefined && done ? (
            <Button variant="secondary" onClick={() => switchHub(team.id)}>
              {`Open ${team.label}`}
            </Button>
          ) : null}
          {administers && done ? (
            <Button variant="ghost" onClick={() => void call("hub_move_resume", noInput).then(refetch, (e: unknown) => setError(errorText(e)))}>
              Undo
            </Button>
          ) : null}
          {move.phase === "done" && team !== undefined && hubs.length > 1 ? (
            <Button variant="ghost" onClick={() => setRemoving(true)}>
              Remove…
            </Button>
          ) : null}
        </span>
      </div>
      <Dialog
        open={removing}
        onOpenChange={setRemoving}
        title="Remove this copy from the app?"
        description={`Your bots run in ${team?.label ?? move.paused.team} now, and nothing there changes. This app stops showing this paused copy, and Undo goes with it: to undo the move later, pair this app with it again.${recordings ? " Its screen recordings stay on its machine." : ""}`}
        footer={
          <>
            <Button onClick={() => setRemoving(false)}>Cancel</Button>
            <Button
              variant="danger"
              onClick={() => {
                setRemoving(false);
                if (team !== undefined) switchHub(team.id);
                void window.fleetd.hub.forget(hub.id);
              }}
            >
              Remove
            </Button>
          </>
        }
      />
    </div>
  );
}
