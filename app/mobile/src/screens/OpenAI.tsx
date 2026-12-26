// OpenAI, for admins, from the chats list's first run, as the phone's Anthropic screen holds Claude's (Claude.tsx): the workspace's
// OpenAI key, in a secure field, sealed here to each machine's box key before it leaves the phone, and its endpoint,
// empty for OpenAI's own. Save tests it at once; Test and Remove once it is set. A person's own ChatGPT sign-in is
// theirs to make on the desktop or the web, as their Claude subscription is.
import { ActivityIndicator, RefreshControl, ScrollView } from "react-native";
import type { OpenaiStatusOutput } from "../../../desktop/src/shared/contracts";
import { keyFooter } from "../claude";
import { useSession } from "../hubContext";
import { space, useTheme } from "../theme";
import { ListSection } from "../ui/List";
import { TEST_MS, useKeyForm } from "./keyForm";
import { errorWords, Problem, useRead } from "./manage/parts";

export function OpenAI() {
  const t = useTheme();
  const session = useSession();
  const status = useRead(() => session.call("openai_status", {}), [session]);
  const key = status.value?.ok === true ? (status.value.output as OpenaiStatusOutput).teamKey : undefined;
  const form = useKeyForm({
    company: "openai",
    saved: key,
    endpoint: key?.endpoint,
    set: (input) => session.call("openai_key_set", input),
    test: () => session.call("openai_key_test", {}, TEST_MS),
    remove: () => session.call("openai_key_remove", {}),
    reload: status.reload,
    words: {
      paste: "Paste the API key from platform.openai.com.",
      noMachine: "No machine takes secrets yet: add a machine or connect a provider first.",
      testFailed: "OpenAI gave no reason",
      removeTitle: "Remove the workspace's OpenAI key?",
    },
  });

  if (status.value === undefined) return <ActivityIndicator style={{ marginTop: 64 }} color={t.secondary} />;
  if (!status.value.ok) return <Problem text={`Couldn't read the workspace's OpenAI: ${errorWords(status.value.error)}`} />;

  return (
    <ScrollView
      style={{ backgroundColor: t.grouped }}
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
      contentContainerStyle={{ paddingBottom: space.xxl }}
      refreshControl={<RefreshControl refreshing={false} onRefresh={status.reload} tintColor={t.secondary} />}
    >
      <ListSection header="Workspace API Key" footer={keyFooter(key, form.ours)}>
        {form.endpointField("Endpoint", "Endpoint (OpenAI's own)")}
        {form.keyField("API key")}
        {form.saveRow}
      </ListSection>
      {key === undefined ? null : (
        <ListSection>
          {form.testRow}
          {form.removeRow}
        </ListSection>
      )}
      <Problem text={form.problem} />
    </ScrollView>
  );
}
