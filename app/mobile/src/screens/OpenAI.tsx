// OpenAI, for admins, from the chats list's first run, as the phone's Anthropic screen holds Claude's (Claude.tsx): the workspace's
// OpenAI key, in a secure field, sealed here to each machine's box key before it leaves the phone, and its endpoint,
// empty for OpenAI's own. Save tests it at once; Test and Remove once it is set. A person's own ChatGPT sign-in is
// theirs to make on the desktop or the web, as their Claude subscription is.
import { getRandomBytes } from "expo-crypto";
import { useState } from "react";
import { ActivityIndicator, RefreshControl, ScrollView, StyleSheet, TextInput, View } from "react-native";
import type { OpenaiStatusOutput } from "../../../desktop/src/shared/contracts";
import { keyRemoved } from "../../../desktop/src/shared/team";
import { boxesOf, endpointOk, KEY_LATER, keyFailed, keyOf, keyWords, sealEach } from "../claude";
import { useHubSelect, useSession } from "../hubContext";
import { oursOnly } from "../machines";
import { useModelSetup } from "./useModelSetup";
import { shape, space, type, useTheme } from "../theme";
import { haptics } from "../ui/haptics";
import { ListRow, ListSection } from "../ui/List";
import { confirmDestructive, errorWords, Problem, useRead } from "./manage/parts";

/** A Test is one tiny request to OpenAI from a machine; the hub waits for it. */
const TEST_MS = 120_000;

const EMPTY_MACHINES: readonly [] = [];

export function OpenAI() {
  const { fromSettings, connected } = useModelSetup();
  const t = useTheme();
  const session = useSession();
  const machines = useHubSelect((s) => s.machines) ?? EMPTY_MACHINES;
  const ours = oursOnly(machines);
  const solo = useHubSelect((s) => s.people) === 1;
  const status = useRead(() => session.call("openai_status", {}), [session]);
  const key = status.value?.ok === true ? (status.value.output as OpenaiStatusOutput).teamKey : undefined;
  const [endpoint, setEndpoint] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState<"save" | "test" | "remove" | null>(null);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [works, setWorks] = useState(false);
  // The field holds the saved endpoint until the person types over it; empty is OpenAI's own.
  const shown = endpoint ?? key?.endpoint ?? "";

  if (status.value === undefined) return <ActivityIndicator style={styles.loading} color={t.secondary} />;
  if (!status.value.ok) return <Problem text={`Couldn't read the workspace's OpenAI: ${errorWords(status.value.error)}`} />;

  const test = async () => {
    const out = await session.call("openai_key_test", {}, TEST_MS);
    const ok = out.ok && out.output.test.ok;
    setWorks(ok);
    if (!ok) setProblem(out.ok ? `Not working: ${out.output.test.error ?? "OpenAI gave no reason"}` : `Not tested: ${errorWords(out.error)}`);
    return ok;
  };
  const save = async () => {
    const value = typed.trim() === "" ? null : keyOf(typed);
    if (typed.trim() !== "" && value === null) return setProblem("That isn't an API key: it has spaces or line breaks in it.");
    if (!endpointOk(shown)) return setProblem("The endpoint isn't an http:// or https:// URL.");
    if (value === null && key === undefined) return setProblem("Paste the API key from platform.openai.com.");
    const boxes = boxesOf(machines);
    if (value !== null && boxes.length === 0) return setProblem(ours ? KEY_LATER : "No machine takes secrets yet: add a machine or connect a provider first.");
    const saved = shown.trim() === "" ? undefined : shown.trim();
    setBusy("save");
    setProblem(undefined);
    setWorks(false);
    const out = await session.call("openai_key_set", { sealed: value === null ? [] : sealEach(value, boxes, getRandomBytes), ...(saved === undefined ? {} : { endpoint: saved }) });
    if (!out.ok) {
      setBusy(null);
      haptics.warning();
      return setProblem(`Not saved: ${errorWords(out.error)}`);
    }
    setTyped("");
    setEndpoint(null);
    status.reload();
    setBusy("test");
    if (await test()) {
      haptics.success();
      connected();
    } else haptics.warning();
    setBusy(null);
  };
  const remove = () =>
    confirmDestructive({
      title: "Remove the workspace's OpenAI key?",
      message: keyRemoved("openai", { noMachine: ours, solo }),
      button: "Remove",
      onConfirm: () => {
        setBusy("remove");
        void session.call("openai_key_remove", {}).then((out) => {
          setBusy(null);
          if (!out.ok) setProblem(`Not removed: ${errorWords(out.error)}`);
          status.reload();
        });
      },
    });

  const words = keyWords(key, ours);
  const field = (props: { value: string; onChangeText: (v: string) => void; placeholder: string; label: string; secure?: boolean }) => (
    <View style={styles.field}>
      <TextInput
        value={props.value}
        onChangeText={props.onChangeText}
        placeholder={props.placeholder}
        placeholderTextColor={t.tertiary}
        {...(props.secure === true ? { secureTextEntry: true } : { keyboardType: "url" as const })}
        textContentType="none"
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        editable={busy === null}
        accessibilityLabel={props.label}
        selectionColor={t.accent}
        style={[type.body, styles.input, { color: t.label }]}
      />
    </View>
  );
  const changed = typed.trim() !== "" || (shown.trim() || undefined) !== key?.endpoint;
  return (
    <ScrollView
      style={{ backgroundColor: t.grouped }}
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
      contentContainerStyle={{ paddingBottom: space.xxl }}
      refreshControl={<RefreshControl refreshing={false} onRefresh={status.reload} tintColor={t.secondary} />}
    >
      <ListSection header="Workspace API Key" {...(words.footer === undefined ? {} : { footer: words.footer })}>
        {fromSettings || key?.endpoint ? field({ value: shown, onChangeText: setEndpoint, placeholder: "Endpoint (OpenAI's own)", label: "Endpoint" }) : null}
        {field({ value: typed, onChangeText: setTyped, placeholder: key === undefined ? "API Key" : "New API Key", label: "API key", secure: true })}
        <ListRow
          title={busy === "save" ? "Saving…" : busy === "test" ? "Testing…" : "Save and Test"}
          {...(busy === null && changed ? { onPress: () => void save() } : {})}
          chevron={false}
        />
      </ListSection>
      {key === undefined ? null : (
        <ListSection>
          <ListRow
            title={busy === "test" ? "Testing…" : "Test"}
            value={works ? "Works" : undefined}
            {...(busy === null ? { onPress: () => void (setBusy("test"), setProblem(undefined), test().then(() => setBusy(null))) } : {})}
            chevron={false}
          />
          <ListRow title={busy === "remove" ? "Removing…" : "Remove"} destructive {...(busy === null ? { onPress: remove } : {})} chevron={false} />
        </ListSection>
      )}
      <Problem text={problem ?? (works || busy !== null ? undefined : keyFailed(key))} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  loading: { marginTop: 64 },
  field: { flexDirection: "row", alignItems: "center", minHeight: shape.row, paddingHorizontal: space.lg },
  input: { flex: 1, paddingVertical: 11 },
});
