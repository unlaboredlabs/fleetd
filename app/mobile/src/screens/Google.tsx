// Google, which the chats list's first run offers beside Anthropic and OpenAI (the desktop's Settings › Providers ›
// Google): each machine's sign-in, the team's Gemini API key, and the bots whose Vault holds a key of their own, which
// wins there.
import { ActivityIndicator, RefreshControl, ScrollView } from "react-native";
import type { AntigravityStatusOutput, GeminiKey } from "../../../desktop/src/shared/contracts";
import { keyFooter } from "../claude";
import { shallowEqual, useHubMeta, useHubSelect, useSession } from "../hubContext";
import { keyOf } from "../store";
import { space, useTheme } from "../theme";
import { ListRow, ListSection } from "../ui/List";
import { GoogleSignIn } from "./GoogleSignIn";
import { useKeyForm } from "./keyForm";
import { useModelSetup } from "./useModelSetup";
import { machineName } from "./manage/model";
import { Problem, useRead } from "./manage/parts";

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
  if (google.reading) return <ActivityIndicator style={{ marginTop: 64 }} color={t.secondary} />;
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
  const session = useSession();
  const form = useKeyForm({
    company: "google",
    saved: teamKey,
    endpoint: teamKey?.endpoint,
    set: ({ sealed, endpoint }) => session.call("gemini_key_set", { sealed, ...(endpoint === undefined ? {} : { endpoint: endpoint.replace(/\/+$/u, "") }) }),
    remove: () => session.call("gemini_key_remove", {}),
    reload: onSaved,
    words: {
      paste: "Paste the key from Google AI Studio.",
      noMachine: "No machine can keep the key yet: add a machine first.",
      removeTitle: "Remove the workspace's Gemini key?",
    },
  });
  return (
    <>
      <ListSection header="Gemini API Key" footer={keyFooter(teamKey, form.ours)}>
        {form.keyField("Gemini API key")}
        {form.endpointField("Gemini endpoint", "Endpoint (Google's own)")}
        {form.saveRow}
        {form.removeRow}
      </ListSection>
      <Problem text={form.problem} />
    </>
  );
}
