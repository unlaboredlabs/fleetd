// Anthropic, for admins, from the chats list's first run (claude.ts), as the desktop's Settings › Hub › Providers › Anthropic has it: the hub's API key,
// in a secure field, sealed here to each machine's box key before it leaves the phone, and its endpoint, Anthropic's
// own prefilled. One on the tailnet says so while Tailscale isn't connected, and Connect Tailscale is right under it
// (the hub answers with Tailscale's sign-in page, which opens). Save tests it at once; Test and Remove once it is set.
import { useEffect } from "react";
import { ActivityIndicator, AppState, Linking, RefreshControl, ScrollView } from "react-native";
import type { ClaudeAccountsGetOutput, TailnetState } from "../../../desktop/src/shared/contracts";
import { endpointShown, endpointToSave, keyFooter, tailnetLine } from "../claude";
import { useSession } from "../hubContext";
import { CONNECT_WAIT_MS, tailnetWaiting } from "../machines";
import { space, useTheme } from "../theme";
import { ListRow, ListSection } from "../ui/List";
import { TEST_MS, useKeyForm } from "./keyForm";
import { errorWords, Problem, useRead } from "./manage/parts";

export function Claude() {
  const t = useTheme();
  const session = useSession();
  const accounts = useRead(() => session.call("claude_accounts_get", {}), [session]);
  const tailnet = useRead(() => session.call("tailnet_get", {}), [session]);
  const api = accounts.value?.ok === true ? (accounts.value.output as ClaudeAccountsGetOutput).hubApi : undefined;
  const ts = tailnet.value?.ok === true ? (tailnet.value.output as TailnetState) : undefined;
  const { busy, setBusy, setProblem, ...form } = useKeyForm({
    company: "claude",
    saved: api,
    endpoint: endpointShown(api?.endpoint),
    toSave: endpointToSave,
    set: (input) => session.call("claude_hub_api_set", input),
    test: () => session.call("claude_account_test", { account: "hub_api" }, TEST_MS),
    remove: () => session.call("claude_hub_api_remove", {}),
    reload: accounts.reload,
    words: {
      paste: "Paste the API key from the Claude Console.",
      noMachine: "No machine can keep the key yet: add a machine or connect a provider first.",
      testFailed: "claude failed",
      removeTitle: "Remove the workspace's API key?",
    },
  });
  // The person signs in on Tailscale's page: its state is read again while active until it isn't waiting on them.
  const waitingOn = tailnetWaiting(ts);
  const rereadTailnet = tailnet.reload;
  useEffect(() => {
    if (!waitingOn) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const start = () => {
      timer ??= setInterval(rereadTailnet, 2_000);
    };
    const stop = () => {
      clearInterval(timer);
      timer = undefined;
    };
    if (AppState.currentState === "active") start();
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active") {
        rereadTailnet();
        start();
      } else {
        stop();
      }
    });
    return () => {
      sub.remove();
      stop();
    };
  }, [waitingOn, rereadTailnet]);

  if (accounts.value === undefined) return <ActivityIndicator style={{ marginTop: 64 }} color={t.secondary} />;
  if (!accounts.value.ok) return <Problem text={`Couldn't load the workspace's Claude settings: ${errorWords(accounts.value.error)}`} />;

  const connectTailscale = () => {
    if (ts?.status === "login" && ts.loginUrl !== undefined) return void Linking.openURL(ts.loginUrl);
    if (ts?.status === "approve") return void Linking.openURL("https://login.tailscale.com/admin/machines");
    setBusy("other");
    void session.call("tailnet_connect", {}, CONNECT_WAIT_MS).then((out) => {
      setBusy(null);
      tailnet.reload();
      if (!out.ok) return setProblem(`Tailscale not connected: ${errorWords(out.error)}`);
      const url = (out.output as TailnetState).loginUrl;
      if (url !== undefined) void Linking.openURL(url);
    });
  };

  // A hub that serves no Tailscale, or one whose OS can't run it, says nothing of it here.
  const line = ts === undefined || (ts.status === "off" && ts.problem !== undefined) ? null : tailnetLine(form.shown, ts.status === "connected");
  return (
    <ScrollView
      style={{ backgroundColor: t.grouped }}
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
      contentContainerStyle={{ paddingBottom: space.xxl }}
      refreshControl={<RefreshControl refreshing={false} onRefresh={() => (accounts.reload(), tailnet.reload())} tintColor={t.secondary} />}
    >
      <ListSection header="Workspace API Key" footer={keyFooter(api, form.ours)}>
        {form.endpointField("Endpoint", "Endpoint")}
        {form.keyField("API key")}
        {form.saveRow}
      </ListSection>
      {line === null ? null : (
        <ListSection footer={waitingOn ? `${line} Finish signing in to Tailscale.` : line}>
          <ListRow
            title={busy === "other" ? "Connecting…" : ts?.status === "login" ? "Open Tailscale Sign-In" : ts?.status === "approve" ? "Open Tailscale" : "Connect Tailscale"}
            {...(busy === null && ts?.status !== "starting" ? { onPress: connectTailscale } : {})}
            chevron={false}
          />
        </ListSection>
      )}
      {api === undefined ? null : (
        <ListSection>
          {form.testRow}
          {form.removeRow}
        </ListSection>
      )}
      <Problem text={form.problem} />
    </ScrollView>
  );
}
