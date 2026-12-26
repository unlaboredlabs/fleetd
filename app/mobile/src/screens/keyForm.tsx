// The workspace's key for one provider (Claude.tsx, OpenAI.tsx, Google.tsx), as the desktop's Settings has it: the key in
// a secure field, sealed here to each machine's box key before it leaves the phone, and its endpoint. Save tests it at
// once where the screen has a test; Test and Remove once it is set.
import { useNavigation, type NavigationProp } from "@react-navigation/native";
import { getRandomBytes } from "expo-crypto";
import { useState } from "react";
import { StyleSheet, TextInput, View } from "react-native";
import type { HubError } from "../desktop";
import { keyRemoved } from "../../../desktop/src/shared/team";
import { boxesOf, endpointOk, KEY_LATER, keyFailed, keyOf, sealEach } from "../claude";
import { useHubSelect, type SettingsParams } from "../hubContext";
import { oursOnly } from "../machines";
import { metrics } from "../metricsDevice";
import { shape, space, type, useTheme } from "../theme";
import { haptics } from "../ui/haptics";
import { ListRow } from "../ui/List";
import { confirmDestructive, errorWords } from "./manage/parts";

/** A Test is one tiny request to the provider from a machine; the hub waits for it. */
export const TEST_MS = 120_000;

const EMPTY_MACHINES: readonly [] = [];

type Answer<T = unknown> = Promise<{ readonly ok: true; readonly output: T } | { readonly ok: false; readonly error: HubError }>;
type SavedKey = { readonly endpoint?: string } & NonNullable<Parameters<typeof keyFailed>[0]>;

const trimmed = (shown: string): string | undefined => shown.trim() || undefined;

export function useModelSetup() {
  const navigation = useNavigation<NavigationProp<SettingsParams>>();
  const fromSettings = navigation.getState().routes[0]?.name === "Settings";
  const connected = () => {
    metrics.did("account_connected");
    if (!fromSettings && navigation.isFocused()) navigation.getParent()?.goBack();
  };
  return { fromSettings, connected };
}

export function useKeyForm(props: {
  company: Parameters<typeof keyRemoved>[0];
  /** The key as the hub keeps it; undefined while none is set. */
  saved: SavedKey | undefined;
  /** What the endpoint field holds until the person types over it. */
  endpoint: string | undefined;
  /** What a shown endpoint is saved as: undefined for the provider's own. */
  toSave?: (shown: string) => string | undefined;
  set: (input: { sealed: { machineId: string; sealed: string }[]; endpoint?: string }) => Answer;
  /** Absent: Save doesn't test it. */
  test?: () => Answer<{ test: { ok: boolean; error?: string } }>;
  remove: () => Answer;
  reload: () => void;
  /** Said when Save has no key to save, when no machine can take it, when a test failed for no given reason, and before Remove. */
  words: { paste: string; noMachine: string; testFailed?: string; removeTitle: string };
}) {
  const { saved, toSave = trimmed } = props;
  const { fromSettings, connected } = useModelSetup();
  const t = useTheme();
  const machines = useHubSelect((s) => s.machines) ?? EMPTY_MACHINES;
  const ours = oursOnly(machines);
  const solo = useHubSelect((s) => s.people) === 1;
  const [endpoint, setEndpoint] = useState<string | null>(null);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState<"save" | "test" | "remove" | "other" | null>(null);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [works, setWorks] = useState(false);
  const shown = endpoint ?? props.endpoint ?? "";

  const ask = props.test;
  const test = ask && (async () => {
    const out = await ask();
    const ok = out.ok && out.output.test.ok;
    setWorks(ok);
    if (!ok) setProblem(out.ok ? `Not working: ${out.output.test.error ?? props.words.testFailed}` : `Not tested: ${errorWords(out.error)}`);
    return ok;
  });
  const save = async () => {
    const typed = key.trim() === "" ? null : keyOf(key);
    if (key.trim() !== "" && typed === null) return setProblem("That isn't an API key: it has spaces or line breaks in it.");
    if (!endpointOk(shown)) return setProblem("The endpoint isn't an http:// or https:// URL.");
    if (typed === null && saved === undefined) return setProblem(props.words.paste);
    const boxes = boxesOf(machines);
    if (typed !== null && boxes.length === 0) return setProblem(ours ? KEY_LATER : props.words.noMachine);
    const to = toSave(shown);
    setBusy("save");
    setProblem(undefined);
    setWorks(false);
    const out = await props.set({ sealed: typed === null ? [] : sealEach(typed, boxes, getRandomBytes), ...(to === undefined ? {} : { endpoint: to }) });
    if (!out.ok) {
      setBusy(null);
      haptics.warning();
      return setProblem(`Not saved: ${errorWords(out.error)}`);
    }
    setKey("");
    setEndpoint(null);
    props.reload();
    if (test) setBusy("test");
    if (test === undefined || (await test())) {
      haptics.success();
      connected();
    } else haptics.warning();
    setBusy(null);
  };
  const remove = () =>
    confirmDestructive({
      title: props.words.removeTitle,
      message: keyRemoved(props.company, { noMachine: ours, solo }),
      button: "Remove",
      onConfirm: () => {
        setBusy("remove");
        void props.remove().then((out) => {
          setBusy(null);
          if (!out.ok) setProblem(`Not removed: ${errorWords(out.error)}`);
          props.reload();
        });
      },
    });

  const field = (at: { value: string; onChangeText: (v: string) => void; placeholder: string; label: string; secure?: boolean }) => (
    <View style={styles.field}>
      <TextInput
        value={at.value}
        onChangeText={at.onChangeText}
        placeholder={at.placeholder}
        placeholderTextColor={t.tertiary}
        {...(at.secure === true ? { secureTextEntry: true } : { keyboardType: "url" as const })}
        textContentType="none"
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        editable={busy === null}
        accessibilityLabel={at.label}
        selectionColor={t.accent}
        style={[type.body, styles.input, { color: t.label }]}
      />
    </View>
  );
  const changed = key.trim() !== "" || toSave(shown) !== saved?.endpoint;
  return {
    ours,
    shown,
    busy,
    setBusy,
    setProblem,
    /** Why the last thing done here failed, or the saved key doesn't work. */
    problem: problem ?? (works || busy !== null ? undefined : keyFailed(saved)),
    keyField: (label: string) => field({ value: key, onChangeText: setKey, placeholder: saved === undefined ? "API Key" : "New API Key", label, secure: true }),
    /** From Settings, or once one is set. */
    endpointField: (label: string, placeholder: string) => (fromSettings || saved?.endpoint ? field({ value: shown, onChangeText: setEndpoint, placeholder, label }) : null),
    saveRow: (
      <ListRow
        title={busy === "save" ? "Saving…" : busy === "test" ? "Testing…" : test ? "Save and Test" : "Save"}
        {...(busy === null && changed ? { onPress: () => void save() } : {})}
        chevron={false}
      />
    ),
    testRow: saved === undefined || test === undefined ? null : (
      <ListRow
        title={busy === "test" ? "Testing…" : "Test"}
        value={works ? "Works" : undefined}
        {...(busy === null ? { onPress: () => void (setBusy("test"), setProblem(undefined), test().then(() => setBusy(null))) } : {})}
        chevron={false}
      />
    ),
    removeRow: saved === undefined ? null : <ListRow title={busy === "remove" ? "Removing…" : "Remove"} destructive {...(busy === null ? { onPress: remove } : {})} chevron={false} />,
  };
}

const styles = StyleSheet.create({
  field: { flexDirection: "row", alignItems: "center", minHeight: shape.row, paddingHorizontal: space.lg },
  input: { flex: 1, paddingVertical: 11 },
});
