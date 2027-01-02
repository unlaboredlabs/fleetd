// A masked replay of how the app is used, for a person who said yes in this workspace (fleetd's cloud only): what runs
// it (Replays), the question that asks once, and the answer both it and Settings › General read. The answer is the
// person's own and kept by the workspace, so it holds on every device; the recorder is a chunk of its own, loaded only
// after a yes (recorder.ts).
import { useQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useState } from "react";
import { Button, Text, toast } from "../../ui";
import { useAnalytics } from "../analytics";
import type { HubView } from "../data/hubs";
import { useData } from "../data/react";
import banner from "../../screens/onboarding/onboarding.module.css";
import type { Recording, ReplayScreen } from "./recorder";

type Answer = { answer?: "no" | "yes" };

/** A no holds on this device before the workspace has it, and in every tab: the hubs whose no is still on its way. */
const stopped = (hub: string) => `fleetd.replays.stopped.${hub}`;
// Settings and the recorder read the answer separately. Stop both recording and sending in the click
// itself, before a flush can run while React is still waiting for the new answer.
const endReplay = (hub: string) => {
  window.dispatchEvent(new Event(stopped(hub)));
  window.fleetd.app.replay?.(hub, null).catch(() => undefined);
};
const isStopped = (hub: string) => {
  try {
    return localStorage.getItem(stopped(hub)) !== null;
  } catch {
    return false;
  }
};
const setStopped = (hub: string, on: boolean) => {
  try {
    if (on) localStorage.setItem(stopped(hub), "1");
    else localStorage.removeItem(stopped(hub));
  } catch {
    // Without storage the no still holds in this tab, and everywhere once the workspace has it.
  }
};

const CHECK_MS = 5 * 60_000;

export function useReplays(hub: HubView) {
  const { available, key, on: usage } = useAnalytics(hub);
  const { layer } = hub;
  const { queryKey, queryFn } = layer.toolQuery("replay_answer_get", {});
  const [saving, setSaving] = useState<"no" | "yes" | null>(null);
  const set = (answer: Answer) => {
    void layer.queryClient.cancelQueries({ queryKey, exact: true });
    layer.queryClient.setQueryData<Answer>(queryKey, answer);
  };
  const read = useQuery<Answer>({
    queryKey,
    queryFn: async () => {
      const out = (await queryFn()) as Answer;
      return isStopped(hub.id) ? { answer: "no" } : out;
    },
    enabled: usage,
    staleTime: 0,
    // Stopped on another device, it ends here at the next look.
    refetchOnWindowFocus: true,
    refetchInterval: (query) => (query.state.data?.answer === "yes" ? CHECK_MS : false),
  }, layer.queryClient);
  useEffect(() => {
    const other = (event: StorageEvent) => {
      if (event.key === stopped(hub.id) && event.newValue !== null) set({ answer: "no" });
    };
    window.addEventListener("storage", other);
    return () => window.removeEventListener("storage", other);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hub.id, layer]);
  const choose = async (answer: "no" | "yes") => {
    if (answer === "no") {
      endReplay(hub.id);
      setStopped(hub.id, true);
      set({ answer });
    }
    setSaving(answer);
    const kept = await layer.call("replay_answer_set", { answer }).catch(() => ({ ok: false }));
    if (kept.ok) {
      setStopped(hub.id, false);
      set({ answer });
    } else {
      toast(answer === "no"
        ? { title: "Replays are off on this device", description: "The workspace couldn't be told, so your other devices may still record. Turn it off there too.", tone: "warning" }
        : { title: "Couldn't turn on replays", description: "Nothing is recorded. Try again in a moment.", tone: "danger" });
    }
    setSaving(null);
  };
  const answer = usage ? read.data?.answer : undefined;
  return {
    /** The workspace takes an answer: one of fleetd's cloud, with this build's tools. */
    available: available && (!usage || read.data !== undefined),
    key, usage, choose,
    asked: usage && read.data !== undefined && answer === undefined && saving === null,
    on: (saving ?? answer) === "yes",
    /** Recording may run: a yes the workspace has. */
    records: usage && key !== null && answer === "yes",
  };
}

const BLOCKED_MS = 10 * 60_000;
let refusedAt = -Infinity;

/** Records the screen on show for a person who said yes, and asks on the first chat for one who hasn't answered. */
export function Replays({ hub, screen, chat }: { hub: HubView; screen: ReplayScreen | null; chat: string | null }) {
  const { records, asked, key, choose } = useReplays(hub);
  // A chat that waits on someone, for a card or a question in words, isn't recorded, nor is one whose state isn't known yet.
  const clear = useData((st) => chat !== null && st.fresh && st.chatStates[chat]?.needsYou === false && (st.chatStates[chat].openItems ?? []).length === 0);
  const shown = screen === "chat" && !clear ? null : screen;

  // Declared before the screen's own effect, so its end comes first and drops what isn't sent yet. Both at commit: a
  // change of the page is reported to the recorder only after it.
  useLayoutEffect(() => {
    if (!records) return;
    return () => endReplay(hub.id);
  }, [hub.id, key, records]);
  useLayoutEffect(() => {
    if (!records || key === null || shown === null || Date.now() - refusedAt < BLOCKED_MS) return;
    const gone = new AbortController();
    const over = () => gone.signal.aborted;
    let running: Recording | undefined;
    const stop = (discard: boolean) => {
      if (over()) return;
      gone.abort();
      running?.stop(discard);
    };
    window.addEventListener(stopped(hub.id), () => stop(true), { signal: gone.signal });
    const send = async (part: { key: string; session: string; window: string; events: string[] }) => {
      const sent = (await window.fleetd.app.replay?.(hub.id, part).catch(() => false)) ?? false;
      if (!sent && !over()) refusedAt = Date.now();
      return sent;
    };
    void (async () => {
      // Whether replays are on at all is asked before the recorder is loaded.
      if (!(await send({ key, session: NO_ID, window: NO_ID, events: [] })) || over()) return;
      const { recordScreen } = await import("./recorder");
      if (!over()) running = recordScreen(shown, key, send);
    })().catch(() => undefined);
    return () => stop(false);
  }, [hub.id, key, records, shown, chat]);

  return asked && shown === "chat" ? <Question onAnswer={(answer) => void choose(answer)} /> : null;
}

const NO_ID = "00000000-0000-4000-8000-000000000000";

function Question({ onAnswer }: { onAnswer: (answer: "no" | "yes") => void }) {
  return (
    <div className={banner["banner"]} data-tone="quiet" role="region" aria-label="Masked replays" data-banner="replays">
      <div className={banner["bannerLine"]}>
        <Text tone="quiet" className={banner["bannerWords"]}>
          May fleetd record how you use the app, to improve it? Every word and picture is masked on this device. Stop any time in Settings.
        </Text>
        <span className={banner["bannerAction"]} data-replay-answers="">
          <Button variant="secondary" onClick={() => onAnswer("no")}>
            No thanks
          </Button>
          <Button variant="secondary" onClick={() => onAnswer("yes")}>
            Allow
          </Button>
        </span>
      </div>
    </div>
  );
}
