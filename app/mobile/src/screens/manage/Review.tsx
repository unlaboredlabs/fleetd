// Review, pushed from a bot's screen, as the desktop's Settings › Bot › Review: Standard, Auto or Thorough, one checked,
// what it means and its rough cost under them. While Auto or Thorough, Second opinion: Automatic (the hub's pick) or a
// profile on another provider, profiles alone, under it the hub's own line; with none, an admin's Connect Google (or
// Add Profile… once Google is connected) right there. Reads the bot's summary (`review`) and project_settings_get
// (`secondOpinion`, `secondOpinionChoices`); writes project_settings_set.
import { useState } from "react";
import { RefreshControl, ScrollView } from "react-native";
import {
  autoLabel,
  BOT_ADMIN_ONLY,
  googleConnected,
  REVIEW_GATE,
  REVIEW_LEVELS,
  REVIEW_WORDS,
  reviewOf,
  SECOND_AUTO,
  secondOpinionOf,
  type AntigravityStatusOutput,
  type HubError,
  type ReviewLevel,
} from "../../desktop";
import { useHub, type ChatInfoProps } from "../../hubContext";
import { refOf } from "../../store";
import { space, useTheme } from "../../theme";
import { haptics } from "../../ui/haptics";
import { ListRow, ListSection } from "../../ui/List";
import { readSecondOpinion, setReview, setSecondOpinion } from "./api";
import { CheckRow, errorWords, Note, Problem, useBotLocked, useRead } from "./parts";

export function Review({ navigation, route }: ChatInfoProps<"Review">) {
  const t = useTheme();
  const { state, session } = useHub();
  const key = route.params.key;
  const ref = refOf(key);
  const saved = reviewOf(state.projects?.[key]);
  const read = useRead(() => readSecondOpinion(session, ref), [session, key, saved]);
  const google = useRead(() => session.call("antigravity_status", {}), [session]);
  const status = google.value?.ok === true ? (google.value.output as AntigravityStatusOutput) : undefined;
  const view = secondOpinionOf(read.value?.ok === true ? read.value.value : undefined);
  // A pick shows at once, until the hub's own word on it comes back (as the desktop's).
  const [picked, setPicked] = useState<{ to: ReviewLevel; over: ReviewLevel } | null>(null);
  const [pickedSecond, setPickedSecond] = useState<{ to: string; over: string } | null>(null);
  const [error, setError] = useState<HubError | null>(null);
  const live = state.hub.phase === "live";
  const locked = useBotLocked();
  const admin = state.admin === true;
  const shown = picked !== null && picked.over === saved ? picked.to : saved;
  const second = view === undefined ? undefined : pickedSecond !== null && pickedSecond.over === view.picked ? pickedSecond.to : view.picked;

  const pick = async (to: ReviewLevel) => {
    if (to === shown) return;
    haptics.select();
    const mine = { to, over: saved };
    setPicked(mine);
    setError(null);
    const r = await setReview(session, ref, to);
    if (!r.ok) {
      setPicked((p) => (p === mine ? null : p));
      haptics.warning();
      setError(r.error);
    }
  };

  const pickSecond = async (to: string) => {
    if (view === undefined || to === second) return;
    haptics.select();
    const mine = { to, over: view.picked };
    setPickedSecond(mine);
    setError(null);
    const r = await setSecondOpinion(session, ref, to);
    if (!r.ok) {
      setPickedSecond((p) => (p === mine ? null : p));
      haptics.warning();
      return setError(r.error);
    }
    read.reload();
  };

  const hasGoogle = googleConnected(status) === "yes";
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: space.xxl }}
      style={{ backgroundColor: t.grouped }}
      refreshControl={<RefreshControl refreshing={false} onRefresh={read.reload} tintColor={t.secondary} />}
    >
      <ListSection footer={`${REVIEW_WORDS[shown]} ${shown === "standard" ? "" : REVIEW_GATE}`.trim()}>
        {REVIEW_LEVELS.map((l) => (
          <CheckRow key={l.value} title={l.label} checked={shown === l.value} disabled={!live || locked} onPress={() => void pick(l.value)} />
        ))}
      </ListSection>
      {locked ? <Note>{BOT_ADMIN_ONLY}</Note> : null}
      {shown === "standard" || view === undefined ? null : (
        <ListSection header="Second opinion" footer={view.line}>
          {view.none ? (
            admin && !locked ? (
              <ListRow
                icon="plus"
                title={hasGoogle ? "Add Profile…" : "Connect Google"}
                chevron={false}
                {...(live ? { onPress: () => navigation.navigate("Settings", { screen: hasGoogle ? "Providers" : "Google" }) } : {})}
              />
            ) : null
          ) : (
            [{ value: SECOND_AUTO, label: autoLabel(view.auto) }, ...view.choices.map((c) => ({ value: c, label: c }))].map((o) => (
              <CheckRow key={o.value} title={o.label} checked={second === o.value} disabled={!live || locked} onPress={() => void pickSecond(o.value)} />
            ))
          )}
        </ListSection>
      )}
      <Problem text={read.value?.ok === false ? errorWords(read.value.error) : error === null ? undefined : `Not changed: ${errorWords(error)}`} />
    </ScrollView>
  );
}
