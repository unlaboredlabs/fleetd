// Google, which the chats list's first run offers beside Anthropic and OpenAI (the desktop's Settings › Providers ›
// Google): each machine's sign-in, the team's Gemini API key, and the bots whose Vault holds a key of their own, which
// wins there.
import { getRandomBytes } from "expo-crypto";
import { useState } from "react";
import { ActivityIndicator, RefreshControl, ScrollView, StyleSheet, TextInput, View } from "react-native";
import type { AntigravityStatusOutput, GeminiKey } from "../../../desktop/src/shared/contracts";
import { keyRemoved } from "../../../desktop/src/shared/team";
import { boxesOf, endpointOk, geminiKeyWords, KEY_LATER, keyFailed, keyOf as keyOfTyped, sealEach } from "../claude";
import { shallowEqual, useHubMeta, useHubSelect, useSession } from "../hubContext";
import { oursOnly } from "../machines";
import { keyOf } from "../store";
import { shape, space, type, useTheme } from "../theme";
import { haptics } from "../ui/haptics";
import { ListRow, ListSection } from "../ui/List";
import { GoogleSignIn } from "./GoogleSignIn";
import { useModelSetup } from "./useModelSetup";
import { machineName } from "./manage/model";
import { confirmDestructive, errorWords, Problem, useRead } from "./manage/parts";

const EMPTY_MACHINES: readonly [] = [];

/** Where Google is connected: undefined on a hub that doesn't say (it offers the sign-in on each machine that takes it). */
const useGoogle = () => {
  const session = useSession();
  const read = useRead(() => session.call("antigravity_status", {}), [session]);
  const status = read.value?.ok === true ? (read.value.output as AntigravityStatusOutput) : undefined;
  // Current hubs return machines directly in antigravity_status; only fall back to machine_roles when absent.
  const needRoles = read.value !== undefined && status?.machines === undefined;
  const roles = useRead(() => (needRoles ? session.call("machine_roles", {}) : Promise.resolve(undefined)), [session, needRoles]);
  const machines: { machineId: string; signedIn?: string | undefined }[] =
    status?.machines ?? (roles.value?.ok === true ? roles.value.output.machines.filter((m) => m.antigravityLogin === true).map((m) => ({ machineId: m.machineId })) : []);
  return { status, machines, reading: read.value === undefined, reload: () => (read.reload(), needRoles ? roles.reload() : undefined) };
};

/** Google: each machine's sign-in, then the bots whose Vault holds a Gemini key. */
export function Google() {
  const t = useTheme();
  const { paired } = useHubMeta();
  const slice = useHubSelect((s) => ({ machines: s.machines, projects: s.projects }), shallowEqual);
  const machines = slice?.machines ?? EMPTY_MACHINES;
  const projects = slice?.projects;
  const google = useGoogle();
  const { connected } = useModelSetup();
  const signedIn = () => {
    google.reload();
    connected();
  };
  if (google.reading) return <ActivityIndicator style={styles.loading} color={t.secondary} />;
  const keyIn = google.status?.keyIn ?? [];
  return (
    <ScrollView
      style={{ backgroundColor: t.grouped }}
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ paddingBottom: space.xxl }}
      refreshControl={<RefreshControl refreshing={false} onRefresh={google.reload} tintColor={t.secondary} />}
    >
      {google.machines.map((m) => (
        <GoogleSignIn key={m.machineId} machineId={m.machineId} name={machineName(machines, m.machineId, paired.cloud === true)} signedIn={m.signedIn} onSigned={signedIn} />
      ))}
      <GeminiKeySection teamKey={google.status?.teamKey} onSaved={google.reload} />
      {keyIn.length === 0 ? null : (
        <ListSection header="Bots with Their Own Key" footer="Their agents on Google run on the GEMINI_API_KEY in the bot's Vault instead of the workspace's.">
          {keyIn.map((r) => (
            <ListRow key={`${r.machineId}/${r.projectId}`} title={projects?.[keyOf(r)]?.title ?? r.projectId} />
          ))}
        </ListSection>
      )}
    </ScrollView>
  );
}

/**
 * The team's Gemini API key, as Anthropic has the hub's Claude key: a secure field, sealed here to each
 * machine's box key before it leaves the phone (gemini_key_set), and its endpoint; Remove once it is set.
 */
function GeminiKeySection({ teamKey, onSaved }: { teamKey: GeminiKey | undefined; onSaved: () => void }) {
  const { fromSettings, connected } = useModelSetup();
  const t = useTheme();
  const session = useSession();
  const machines = useHubSelect((s) => s.machines) ?? EMPTY_MACHINES;
  const ours = oursOnly(machines);
  const solo = useHubSelect((s) => s.people) === 1;
  const [key, setKey] = useState("");
  const [endpoint, setEndpoint] = useState<string | null>(null);
  const [busy, setBusy] = useState<"save" | "remove" | null>(null);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const shown = endpoint ?? teamKey?.endpoint ?? "";
  const words = geminiKeyWords(teamKey, ours);
  const save = async () => {
    const typed = key.trim() === "" ? null : keyOfTyped(key);
    if (key.trim() !== "" && typed === null) return setProblem("That isn't an API key: it has spaces or line breaks in it.");
    if (!endpointOk(shown)) return setProblem("The endpoint isn't an http:// or https:// URL.");
    if (typed === null && teamKey === undefined) return setProblem("Paste the key from Google AI Studio.");
    const boxes = boxesOf(machines);
    if (typed !== null && boxes.length === 0) return setProblem(ours ? KEY_LATER : "No machine can keep the key yet: add a machine first.");
    setBusy("save");
    setProblem(undefined);
    const ep = shown.trim().replace(/\/+$/u, "");
    const out = await session.call("gemini_key_set", { sealed: typed === null ? [] : sealEach(typed, boxes, getRandomBytes), ...(ep === "" ? {} : { endpoint: ep }) });
    setBusy(null);
    if (!out.ok) {
      haptics.warning();
      return setProblem(`Not saved: ${errorWords(out.error)}`);
    }
    haptics.success();
    setKey("");
    setEndpoint(null);
    onSaved();
    connected();
  };
  const remove = () =>
    confirmDestructive({
      title: "Remove the workspace's Gemini key?",
      message: keyRemoved("google", { noMachine: ours, solo }),
      button: "Remove",
      onConfirm: () => {
        setBusy("remove");
        void session.call("gemini_key_remove", {}).then((out) => {
          setBusy(null);
          if (!out.ok) setProblem(`Not removed: ${errorWords(out.error)}`);
          onSaved();
        });
      },
    });
  const changed = key.trim() !== "" || shown.trim() !== (teamKey?.endpoint ?? "");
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
  return (
    <>
      <ListSection header="Gemini API Key" {...(words.footer === undefined ? {} : { footer: words.footer })}>
        {field({ value: key, onChangeText: setKey, placeholder: teamKey === undefined ? "API Key" : "New API Key", label: "Gemini API key", secure: true })}
        {fromSettings || teamKey?.endpoint ? field({ value: shown, onChangeText: setEndpoint, placeholder: "Endpoint (Google's own)", label: "Gemini endpoint" }) : null}
        <ListRow title={busy === "save" ? "Saving…" : "Save"} {...(busy === null && changed ? { onPress: () => void save() } : {})} chevron={false} />
        {teamKey === undefined ? null : <ListRow title={busy === "remove" ? "Removing…" : "Remove"} destructive {...(busy === null ? { onPress: remove } : {})} chevron={false} />}
      </ListSection>
      <Problem text={problem ?? (busy !== null ? undefined : keyFailed(teamKey))} />
    </>
  );
}

const styles = StyleSheet.create({
  loading: { marginTop: 64 },
  field: { flexDirection: "row", alignItems: "center", minHeight: shape.row, paddingHorizontal: space.lg },
  input: { flex: 1, paddingVertical: 11 },
});
