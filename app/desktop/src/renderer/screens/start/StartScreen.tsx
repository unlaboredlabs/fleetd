// #/start: Get started, on a fleetd cloud team or a self-hosted workspace (kept.ts startsHere), from the workspace's own
// state (state.ts); `?sample=<name>` shows one of its sample views instead (the QA screens). Anywhere else (a team paired with a code) it goes home,
// and so does an owner's page once nothing is left (on a self-hosted workspace, once its bot runs on a model): their
// first bot's chat is home. Opened again from Settings' Setup
// guide (`again`), it stays, every step done and Start open for another bot.
import { useEffect } from "react";
import { useHub } from "../../src/data/react";
import { useAddUi } from "../projects/store";
import { navigate } from "../shell/navigation";
import { HOME } from "../shell/routes";
import { startsHere } from "./kept";
import { goesHome } from "./model";
import { isSample, SAMPLES } from "./samples";
import { StartPage } from "./StartPage";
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
  return view === null || away ? null : <StartPage view={view} actions={actions} />;
}
