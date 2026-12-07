// Settings › Browser Address on a fleetd cloud workspace, for its owners and admins (browserAddress.ts): where the
// browsers of its sessions on fleetd's computers go out, as the desktop's page. Off (the computers' own addresses),
// Through my computer (picked from the workspace's machines; while it's offline, browser sessions can't start) or My
// own proxy (a URL pasted in a secure field, sealed here to the workspace's key before it leaves the phone). Under it,
// the address sites see now, and why not while they can't.
import { useState } from "react";
import { ActionSheetIOS, ActivityIndicator, Alert, Platform, RefreshControl, ScrollView, StyleSheet, TextInput, View } from "react-native";
import type { BrowserEgressSetInput, BrowserEgressState } from "../../../desktop/src/shared/contracts";
import { EGRESS_CHOICES, type EgressChoice, nowLine } from "../../../desktop/src/shared/browserAddress";
import { changedWords, choiceWords, machineWords, proxyChange, proxyLine, readWords, shownChoice } from "../browserAddress";
import { useHub } from "../hubContext";
import { shape, space, type, useTheme } from "../theme";
import { haptics } from "../ui/haptics";
import { ListRow, ListSection } from "../ui/List";
import { errorWords, Problem, useRead } from "./manage/parts";
import { sealToHub } from "./vault/api";
import { useNow } from "./time";

export function BrowserAddress() {
  const t = useTheme();
  const { session } = useHub();
  const read = useRead(() => session.call("browser_egress_get", {}), [session]);
  const r = read.value;
  if (r === undefined) return <ActivityIndicator style={styles.loading} color={t.secondary} />;
  return (
    <ScrollView
      style={{ backgroundColor: t.grouped }}
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
      contentContainerStyle={{ paddingBottom: space.xxl }}
      refreshControl={<RefreshControl refreshing={false} onRefresh={read.reload} tintColor={t.secondary} />}
    >
      {r.ok ? <Body state={r.output as BrowserEgressState} reload={read.reload} /> : <Problem text={readWords(r.error)} />}
    </ScrollView>
  );
}

/** One pick from a sheet (an alert off iOS); `pick` gets its index. */
const choose = (title: string, options: string[], pick: (i: number) => void) => {
  if (Platform.OS === "ios") {
    ActionSheetIOS.showActionSheetWithOptions({ title, options: [...options, "Cancel"], cancelButtonIndex: options.length }, (i) => {
      if (i < options.length) pick(i);
    });
  } else {
    Alert.alert(title, undefined, [...options.map((text, i) => ({ text, onPress: () => pick(i) })), { text: "Cancel", style: "cancel" as const }]);
  }
};

function Body({ state, reload }: { state: BrowserEgressState; reload: () => void }) {
  const t = useTheme();
  const { session } = useHub();
  // The choice on screen: what's kept, until My own proxy is picked and its URL not yet saved.
  const [picked, setPicked] = useState<EgressChoice | null>(null);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const choice = shownChoice(state, picked);
  const now = useNow();
  const changed = changedWords(state, now.nowMs);

  const save = async (input: BrowserEgressSetInput, after?: () => void) => {
    setBusy(true);
    setProblem(undefined);
    const out = await session.call("browser_egress_set", input);
    setBusy(false);
    if (!out.ok) {
      haptics.warning();
      setProblem(`Not changed: ${errorWords(out.error)}`);
      return;
    }
    haptics.success();
    setPicked(null);
    after?.();
    reload();
  };
  const pickMachine = () => {
    if (state.machines.length === 0) return setProblem("This workspace has none of your own computers yet: add one under Machines, then choose it here.");
    choose(
      "Computer to Send Browser Traffic Through",
      state.machines.map(machineWords),
      (i) => {
        const m = state.machines[i];
        if (m !== undefined) void save({ mode: "machine", machineId: m.machineId });
      },
    );
  };
  const pickChoice = () =>
    choose(
      "Send Browser Traffic Through",
      EGRESS_CHOICES.map((c) => c.label),
      (i) => {
        const v = EGRESS_CHOICES[i]?.value;
        if (v === "off") void save({ mode: "off" });
        else if (v === "machine") pickMachine();
        else if (v === "proxy") {
          setProblem(undefined);
          setPicked("proxy");
        }
      },
    );
  const saveProxy = () => {
    const change = proxyChange(url, state.hubBoxKey, sealToHub);
    if (!change.ok) return setProblem(change.problem);
    void save(change.input, () => setUrl(""));
  };

  const machine = state.machines.find((m) => m.machineId === state.machineId);
  return (
    <>
      <ListSection
        header="Browser Traffic"
        footer="Websites see the address your agents' browsers connect from. fleetd's computers change address, so sites may ask you to sign in again or show captchas. Send browser traffic through your own computer or proxy instead, and sites always see the same address. Only browser traffic goes this way."
      >
        <ListRow title="Send Browser Traffic Through" value={busy ? "Saving…" : choiceWords(choice)} {...(busy ? {} : { onPress: pickChoice })} chevron={false} />
        {choice === "machine" ? (
          <ListRow title="Computer" value={machine === undefined ? (state.machineName ?? "Choose") : machineWords(machine)} {...(busy ? {} : { onPress: pickMachine })} chevron={false} />
        ) : null}
      </ListSection>
      {choice === "proxy" ? (
        <ListSection header="Proxy URL" footer={proxyLine(state)}>
          <View style={styles.field}>
            <TextInput
              value={url}
              onChangeText={setUrl}
              placeholder="http://user:password@proxy.example.com:8080"
              placeholderTextColor={t.tertiary}
              secureTextEntry
              textContentType="none"
              autoCapitalize="none"
              autoCorrect={false}
              spellCheck={false}
              keyboardType="url"
              editable={!busy}
              accessibilityLabel="Proxy URL"
              selectionColor={t.accent}
              style={[type.body, styles.input, { color: t.label }]}
            />
          </View>
          <ListRow title={busy ? "Saving…" : "Save"} {...(busy || url.trim() === "" ? {} : { onPress: saveProxy })} chevron={false} />
        </ListSection>
      ) : null}
      <Problem text={problem} />
      <ListSection header="Right Now" {...(state.problem === undefined ? { footer: nowLine(state) } : {})}>
        <ListRow title="Address Sites See" value={state.address ?? "—"} selectable chevron={false} />
        {changed === undefined ? null : <ListRow title="Last Changed" value={changed} chevron={false} />}
      </ListSection>
      <Problem text={state.problem} />
    </>
  );
}

const styles = StyleSheet.create({
  loading: { marginTop: 64 },
  field: { flexDirection: "row", alignItems: "center", minHeight: shape.row, paddingHorizontal: space.lg },
  input: { flex: 1, paddingVertical: 11 },
});
