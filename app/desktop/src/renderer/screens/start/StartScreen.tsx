// #/start: Get started, on a fleetd cloud team or a self-hosted workspace (kept.ts startsHere), from the workspace's own
// state (state.ts); `?sample=<name>` shows one of its sample views instead (the QA screens). Anywhere else (a team paired with a code) it goes home,
// and so does an owner's page once nothing is left (on a self-hosted workspace, once its bot runs on a model): their
// first bot's chat is home. Opened again from Settings' Setup
// guide (`again`), it stays, every step done and Start open for another bot.
import { type Query } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { CONNECT_QUIET_MS } from "../../../shared/hub";
import { reportError } from "../../src/Boundary";
import { useData, useDataLayer, useHub } from "../../src/data/react";
import { Button, EmptyState } from "../../ui";
import { useAddUi } from "../projects/store";
import { navigate } from "../shell/navigation";
import { HOME } from "../shell/routes";
import { startsHere } from "./kept";
import { goesHome } from "./model";
import { isSample, SAMPLES } from "./samples";
import { StartPage, type StartActions } from "./StartPage";
import { useStart } from "./state";

export function StartScreen({ sample, again = false }: { sample: string | null; again?: boolean }) {
  // A sample takes the cloud's sign-in after the checkout too, so its rows read as a cloud workspace's do; it keeps nothing.
  if (sample !== null && isSample(sample)) return <StartPage view={SAMPLES[sample]} actions={{ onSkip: () => navigate(HOME), onModelLater: () => undefined }} />;
  return <Live again={again} />;
}

function Live({ again }: { again: boolean }) {
  const hub = useHub();
  const { view, actions } = useStart(true, useAddUi());
  // A self-hosted workspace's owner whose bot runs on a model now sees its bots as a teammate does: nothing is left
  // (useStartLeft), so the page goes home to the chat as an owner's does, Connect's way back included.
  const done = !again && hub.cloud !== true && view?.who === "teammate";
  const away = !startsHere(hub) || goesHome(view, again) || done;
  useEffect(() => {
    if (away) navigate({ ...HOME, at: hub.id }, { replace: true });
  }, [away, hub.id]);
  // Off the link the frame's banner says it (onboarding/ConnectionBanner).
  const linked = useData((d) => d.hub.phase === "live");
  if (away) return null;
  if (view === null) return linked ? <Waiting onSkip={actions.onSkip} /> : null;
  return <StartPage view={view} actions={actions} />;
}

/** The reads this page waits for that have no answer yet. */
const unanswered = { type: "active", predicate: (q: Query) => q.state.status === "pending" && !q.isDisabled() } as const;

/** The workspace linked but not answering what the page opens on: nothing for its first seconds, then words, a way to ask again and Skip for now. */
function Waiting({ onSkip }: { onSkip: StartActions["onSkip"] }) {
  const layer = useDataLayer();
  const { queryClient } = layer;
  const [slow, setSlow] = useState(false);
  const [asking, setAsking] = useState(true);
  useEffect(() => {
    if (!asking) return undefined;
    const timer = window.setTimeout(() => {
      const reads = queryClient.getQueryCache().findAll(unanswered);
      const names = reads.map(({ queryKey: [scope, tool] }) => String(scope === "call" ? tool : scope));
      reportError("Get started has nothing to show", new Error(`No answer after ${CONNECT_QUIET_MS / 1000} s from: ${names.join(", ") || "the workspace's snapshot"}`));
      setSlow(true);
      setAsking(false);
    }, CONNECT_QUIET_MS);
    return () => window.clearTimeout(timer);
  }, [asking, queryClient]);
  if (!slow) return null;
  const again = () => {
    setAsking(true);
    layer.resync();
    // Reset, not refetched: a read still in flight would be waited for, not asked again.
    void queryClient.resetQueries(unanswered);
  };
  return (
    <EmptyState
      title="The workspace is slow to answer"
      actions={
        <>
          <Button disabled={asking} onClick={again}>
            {asking ? "Trying…" : "Try again"}
          </Button>
          <Button variant="quiet" onClick={onSkip}>
            Skip for now
          </Button>
        </>
      }
    >
      Get started shows as soon as it does.
    </EmptyState>
  );
}
