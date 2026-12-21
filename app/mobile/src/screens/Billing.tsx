// Billing on a fleetd cloud team, from the chats list's first run, for its owners and admins (billing.ts), as the desktop's Hub › Billing
// has it: one line at the top when something needs the team (a declined card, no credits, the cap reached) with the
// one row that fixes it; the plan and when it renews or ends, how long recordings are kept, Choose a Plan or Change
// Plan; the credits left and the soonest that lapse within 30 days, Add Credits; Manage Payment; the computer time used this period by size; and the
// monthly spend cap, set in a prompt, and its warnings, on or off; and the spend limits set for a person or a bot,
// read only (they are set on the desktop and the web app). Stripe's checkout and portal open in the browser sheet, and the screen reads
// again when it closes. Before fleetd's computers are on for the team there is no Billing (Settings lists no row), and
// a screen opened just as they went off goes back. The iPhone app sells nothing (D733, App Review 3.1.1): there it reads
// the plan without its price and the credits left, with no Choose a Plan, Change Plan, Add Credits or Manage Payment,
// and a top line that says what's wrong without a call to buy; the cap still sets, as it buys nothing.
import { useFocusEffect, useNavigation } from "@react-navigation/native";
import * as WebBrowser from "expo-web-browser";
import { useCallback, useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Alert, AppState, Platform, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import {
  billingOn,
  billingPage,
  buys,
  capFromInput,
  capLine,
  capToInput,
  dayWord,
  expiringSoon,
  failureWords,
  freeSpent,
  FIX_TITLE,
  hours,
  limitLine,
  limitsSet,
  money,
  noBuyWhy,
  planChoice,
  portalShown,
  readTeamBilling,
  sells,
  setTeamCap,
  shownTopLine,
  sizeWord,
  recordingsKept,
  usageRows,
  periodWord,
  percentsWord,
  warningsWhen,
  type BillingBuy,
  type BillingState,
  type Got,
} from "../billing";
import { useHubMeta } from "../hubContext";
import { space, type, useTheme } from "../theme";
import { haptics } from "../ui/haptics";
import { ListRow, ListSection } from "../ui/List";
import { pick, Problem } from "./manage/parts";

const billingCache = new Map<string, BillingState>();

export function Billing() {
  const t = useTheme();
  const { paired } = useHubMeta();
  const navigation = useNavigation();
  const [read, setRead] = useState<Got<BillingState> | undefined>(() => {
    const cached = billingCache.get(paired.hub);
    return cached === undefined ? undefined : { ok: true, value: cached };
  });
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const load = useCallback(async () => {
    const got = await readTeamBilling(paired);
    if (got.ok) billingCache.set(paired.hub, got.value);
    setRead(got);
  }, [paired]);
  // Read on each visit: a checkout finished in the browser shows when the person comes back.
  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );
  const refresh = () => {
    setRefreshing(true);
    void load().finally(() => setRefreshing(false));
  };

  // Stripe's page is away from the app: iOS's browser sheet returns once it closes, Android's Custom Tab as it opens
  // ("opened"), so there the app coming back to the front is the return, and the screen reads again then (as
  // manage/Named.tsx does for a sign-in page).
  const away = useRef(false);
  const back = useCallback(async () => {
    away.current = false;
    await load();
  }, [load]);
  const returned = useEffectEvent(() => {
    if (away.current) void back();
  });
  useEffect(() => {
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active") returned();
    });
    return () => sub.remove();
  }, []);

  /** Stripe's page for `what` in the browser; the screen reads again once the person is back from it. */
  const open = (what: "portal" | BillingBuy, label: string) => {
    setBusy(label);
    setProblem(undefined);
    void billingPage(paired, what)
      .then(async (page) => {
        if (!page.ok) return setProblem(failureWords(page.failure));
        haptics.select();
        away.current = true;
        const shown = await WebBrowser.openBrowserAsync(page.value);
        if (shown.type !== "opened") await back();
      })
      .finally(() => setBusy(null));
  };

  // Nothing to show until fleetd's computers are on for the team: back to Settings, never a screen that only says so.
  const off = read?.ok === true && !billingOn(read.value);
  useEffect(() => {
    if (off && navigation.canGoBack()) navigation.goBack();
  }, [off, navigation]);

  if (read === undefined || off) return <ActivityIndicator style={styles.loading} />;
  const scroll = (children: ReactNode) => (
    <ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerStyle={{ paddingBottom: space.xxl }} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}>
      {children}
    </ScrollView>
  );
  if (!read.ok) {
    return scroll(
      <>
        <ListSection>
          <ListRow title="Try Again" onPress={refresh} chevron={false} />
        </ListSection>
        <Problem text={`Couldn't read billing: ${failureWords(read.failure)}`} />
      </>,
    );
  }
  const state = read.value;
  const nowMs = Date.now();
  const selling = sells(Platform.OS);
  const top = shownTopLine(state, selling);
  const can = selling && buys(state);
  const why = selling ? noBuyWhy(state) : null;
  const label = (l: string) => (busy === l ? "Opening…" : l);
  const tap = (go: () => void) => (busy === null ? { onPress: go } : {});
  // Subscribe once the free $1 is spent; Choose a Plan otherwise.
  const planLabel = freeSpent(state) ? "Subscribe" : "Choose a Plan";
  const choosePlan = () =>
    pick(
      planLabel,
      state.plans.map((p) => `${p.name}, ${planChoice(p, state.currency).replace(/ · /gu, ", ")}`),
      (i) => {
        const p = state.plans[i];
        if (p !== undefined) open({ plan: p.key }, planLabel);
      },
    );
  const addCredits = () =>
    pick(
      "Add Credits",
      state.topUps.map((u) => money(u.creditsCents, state.currency)),
      (i) => {
        const u = state.topUps[i];
        if (u !== undefined) open({ topUp: u.key }, "Add Credits");
      },
    );
  const capPrompt = () => {
    const save = (typed: string | undefined) => {
      const cents = capFromInput(typed ?? "");
      if (cents === undefined) return setProblem("The cap is a dollar amount, like 50 or 12.50.");
      setBusy("cap");
      setProblem(undefined);
      void setTeamCap(paired, cents)
        .then(async (out) => {
          if (!out.ok) return setProblem(failureWords(out.failure));
          haptics.success();
          await load();
        })
        .finally(() => setBusy(null));
    };
    if (Platform.OS === "ios") {
      Alert.prompt(
        "Monthly Cap",
        "Bots on fleetd's computers stop when this month's spend reaches it.",
        [
          { text: "Cancel", style: "cancel" },
          ...(state.credits.capCents === null ? [] : [{ text: "No Cap", style: "destructive" as const, onPress: () => save("") }]),
          { text: "Save", onPress: save },
        ],
        "plain-text",
        capToInput(state.credits.capCents),
        "decimal-pad",
      );
    } else {
      Alert.alert("Monthly Cap", "Set the cap on the desktop app or the web app.");
    }
  };
  const fixRow =
    top === null || top.fix === null || !buys(state) ? null : (
      <ListRow
        title={label(FIX_TITLE[top.fix])}
        {...tap(top.fix === "portal" ? () => open("portal", FIX_TITLE.portal) : top.fix === "buy" ? addCredits : capPrompt)}
        chevron={false}
      />
    );
  const soon = expiringSoon(state, nowMs);
  const rows = usageRows(state);
  const paidBefore = portalShown(state);
  const plan = state.plan;
  const ends = plan === null ? null : (plan.periodEnd ?? plan.paidThrough);
  const kept = recordingsKept(state);
  return scroll(
    <>
      {top === null ? null : (
        <ListSection>
          <Line text={top.message} color={top.tone === "danger" ? t.danger : t.secondary} />
          {fixRow}
        </ListSection>
      )}
      <ListSection header="Plan" {...(why === null ? {} : { footer: why })}>
        <ListRow title={state.plan?.name ?? "No Plan"} value={state.plan === null || !selling ? undefined : `${money(state.plan.priceCents, state.currency)} a month`} />
        {plan === null || ends === null ? null : <ListRow title={plan.renews ? "Renews" : "Ends"} value={dayWord(ends, nowMs)} />}
        {kept === null ? null : <ListRow title="Recordings" value={kept} />}
        {!can ? null : state.plan === null ? (
          <ListRow title={label(planLabel)} {...tap(choosePlan)} chevron={false} />
        ) : (
          <ListRow title={label("Change Plan")} {...tap(() => open("portal", "Change Plan"))} chevron={false} />
        )}
      </ListSection>
      <ListSection header="Credits">
        <ListRow title={state.free == null ? "Left" : `Left of Your Free ${money(state.free.grantCents, state.currency)}`} value={money(state.credits.leftCents, state.currency)} {...(state.credits.leftCents <= 0 ? { issue: "danger" } : {})} />
        {soon === null ? null : <ListRow title={`Expire ${dayWord(soon.at, nowMs)}`} value={money(soon.cents, state.currency)} />}
        {!can ? null : <ListRow title={label("Add Credits")} {...tap(addCredits)} chevron={false} />}
        {!can || !paidBefore ? null : <ListRow title={label("Manage Payment")} {...tap(() => open("portal", "Manage Payment"))} chevron={false} />}
      </ListSection>
      <ListSection header={`Computer Time, ${periodWord(state, nowMs)}`}>
        {rows.length === 0 ? <ListRow title="None used yet" /> : null}
        {rows.map((r) => (
          <ListRow key={`${String(r.cpu)}/${String(r.memGb)}`} title={sizeWord(r).replace(" · ", ", ")} value={`${hours(r.seconds)}, ${money(r.cents, state.currency)}`} />
        ))}
        {rows.length > 1 ? <ListRow title="All" value={`${hours(state.usage.seconds)}, ${money(state.usage.cents, state.currency)}`} /> : null}
      </ListSection>
      <ListSection header="Spend Cap">
        <ListRow
          title={busy === "cap" ? "Saving…" : "Monthly Cap"}
          {...(capLine(state) === null ? {} : { detail: capLine(state) ?? undefined })}
          value={state.credits.capCents === null ? "None" : money(state.credits.capCents, state.currency)}
          {...(state.canBuy && busy === null ? { onPress: capPrompt } : {})}
        />
        {state.warnings === null ? null : (
          <ListRow title="Spend Warnings" value={state.warnings.on ? "On" : "Off"} {...(state.warnings.on ? { detail: warningsDetail(state) } : {})} />
        )}
      </ListSection>
      <Limits state={state} />
      <Problem text={problem} />
    </>,
  );
}

/** When the warnings go: with no cap, only low credits warn, which the desktop says the same way. */
const warningsDetail = (state: BillingState): string => {
  const w = state.warnings;
  if (w === null) return "";
  if (state.credits.capCents !== null) return warningsWhen(w);
  return w.lowCredits ? `When credits run low. Set a cap to be warned at ${percentsWord(w)} of it too.` : `Set a cap to be warned at ${percentsWord(w)} of it.`;
};

/**
 * The spend limits set, a person's or a bot's, this month's spend against each, read only: they are set on the desktop
 * or the web app. A member's answer holds their own alone. None set: no section.
 */
function Limits({ state }: { state: BillingState }) {
  const t = useTheme();
  if (state.limits === null) return null;
  const { members, bots } = limitsSet(state.limits);
  if (members.length + bots.length === 0) return null;
  return (
    <ListSection header="Spend Limits" footer="Reaching one stops only that person's work or that bot on fleetd's computers. Set them on the desktop or web app.">
      {[
        ...members.map((m) => ({ key: `person:${m.personId}`, row: m, stopped: "Reached: their work is stopped" })),
        ...bots.map((b) => ({ key: `bot:${b.projectId}`, row: b, stopped: "Reached: its work is stopped" })),
      ].map(({ key, row, stopped }) => (
        <ListRow
          key={key}
          title={row.name}
          value={limitLine(row, state.currency).replace(/ this month$/u, "")}
          {...(row.stopped ? { detail: stopped, issue: "warning" } : {})}
        />
      ))}
    </ListSection>
  );
}

/** The top line: the words alone, in a row of their own. */
function Line({ text, color }: { text: string; color: string }) {
  return (
    <View style={styles.line} accessibilityRole="text">
      <Text style={[type.body, { color }]}>{text}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  loading: { marginTop: 64 },
  line: { paddingHorizontal: space.lg, paddingVertical: 12 },
});
