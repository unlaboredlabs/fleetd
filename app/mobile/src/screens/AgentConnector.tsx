// The Agent connector on a fleetd cloud team, from Settings (connector.ts): the team's address and where each app adds
// it, Copy Setup Prompt and Make a Key for owners and admins, and a row for each app or key connected. A key or prompt
// made here shows once, in this screen's own state, gone on Done or when the screen goes. A row opens its own screen:
// its bots, Can Send Work or Read Only, its webhook and Disconnect. Members read the list and the address. A
// self-hosted hub lists no row in Settings and has none of it.
import { useFocusEffect, useNavigation, useRoute, type NavigationProp, type RouteProp } from "@react-navigation/native";
import * as Clipboard from "expo-clipboard";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { ActivityIndicator, RefreshControl, ScrollView, StyleSheet } from "react-native";
import { failureWords, type Got } from "../billing";
import {
  accessWord,
  claudeCodeCommand,
  connector,
  CONNECTOR_STEPS,
  hasBot,
  mayUntick,
  toggledBots,
  usedWord,
  webhookTrouble,
  type Connection,
  type ConnectorAccess,
  type ConnectorBot,
  type ConnectorList,
} from "../connector";
import { isArchived } from "../desktop";
import { useHubMeta, useHubSelect, type SettingsParams } from "../hubContext";
import { space, useTheme } from "../theme";
import { announce } from "../ui/announce";
import { haptics } from "../ui/haptics";
import { ListRow, ListSection } from "../ui/List";
import { CheckRow, confirmDestructive, FieldRow, Problem } from "./manage/parts";

const copy = (text: string) =>
  void Clipboard.setStringAsync(text).then(() => {
    haptics.success();
    announce("Copied");
  });

const CONNECTOR_CACHE_TTL_MS = 15_000;
const connectorCache = new Map<string, { value: ConnectorList; at: number }>();
const connectorInflight = new Map<string, Promise<Got<ConnectorList>>>();

const peekConnector = (hub: string): Got<ConnectorList> | undefined => {
  const hit = connectorCache.get(hub);
  return hit === undefined ? undefined : { ok: true, value: hit.value };
};

const putConnector = (hub: string, list: ConnectorList) => {
  connectorCache.set(hub, { value: list, at: Date.now() });
};

/** The team's list, shared between AgentConnector and ConnectorConnection with 15s SWR + in-flight dedupe. */
const useList = () => {
  const { paired } = useHubMeta();
  const [read, setRead] = useState<Got<ConnectorList> | undefined>(() => peekConnector(paired.hub));
  const setAndCache = useCallback(
    (next: Got<ConnectorList>) => {
      if (next.ok) putConnector(paired.hub, next.value);
      setRead(next);
    },
    [paired.hub],
  );
  const load = useCallback(
    async (force = false) => {
      const hit = connectorCache.get(paired.hub);
      if (!force && hit !== undefined && Date.now() - hit.at < CONNECTOR_CACHE_TTL_MS) {
        setRead({ ok: true, value: hit.value });
        return;
      }
      let p = force ? undefined : connectorInflight.get(paired.hub);
      if (p === undefined) {
        p = connector(paired, { op: "list" }).then((got): Got<ConnectorList> => {
          if (got.ok) {
            putConnector(paired.hub, got.value.list);
            return { ok: true, value: got.value.list };
          }
          return got;
        });
        connectorInflight.set(paired.hub, p);
        void p.finally(() => {
          if (connectorInflight.get(paired.hub) === p) connectorInflight.delete(paired.hub);
        });
      }
      setRead(await p);
    },
    [paired],
  );
  useFocusEffect(
    useCallback(() => {
      void load(false);
    }, [load]),
  );
  return { read, setRead: setAndCache, load };
};

/** A key or prompt just made: shown once. */
type Made = { readonly name: string; readonly key: string; readonly prompt: string; readonly as: "key" | "prompt" };

export function AgentConnector() {
  const { paired } = useHubMeta();
  const navigation = useNavigation<NavigationProp<SettingsParams>>();
  const { read, setRead, load } = useList();
  const [refreshing, setRefreshing] = useState(false);
  const [naming, setNaming] = useState<"key" | "prompt" | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [made, setMade] = useState<Made | null>(null);
  // Leaving the screen drops a key shown on it: it never shows again.
  useFocusEffect(useCallback(() => () => setMade(null), []));

  if (read === undefined) return <ActivityIndicator style={styles.loading} />;
  const refresh = () => {
    setRefreshing(true);
    void load(true).finally(() => setRefreshing(false));
  };
  const scroll = (children: ReactNode) => (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ paddingBottom: space.xxl }}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
    >
      {children}
    </ScrollView>
  );
  if (!read.ok) {
    return scroll(
      <>
        <ListSection>
          <ListRow title="Try Again" onPress={refresh} chevron={false} />
        </ListSection>
        <Problem text={`Couldn't read the Agent connector: ${failureWords(read.failure)}`} />
      </>,
    );
  }
  const list = read.value;

  const make = () => {
    const as = naming;
    const n = name.trim();
    if (as === null || n === "" || busy) return;
    setBusy(true);
    setProblem(undefined);
    void connector(paired, { op: "make", name: n, access: "send", bots: null })
      .then((got) => {
        if (!got.ok) return setProblem(failureWords(got.failure));
        haptics.success();
        setMade({ name: got.value.connection.name, key: got.value.key, prompt: got.value.prompt, as });
        setNaming(null);
        setName("");
        setRead({ ok: true, value: { ...list, connections: [...list.connections.filter((c) => c.id !== got.value.connection.id), got.value.connection] } });
        if (as === "prompt" && got.value.prompt !== "") copy(got.value.prompt);
      })
      .finally(() => setBusy(false));
  };

  return scroll(
    <>
      <ListSection>
        <ListRow title="Address" detail={list.address} selectable value="Copy" onPress={() => copy(list.address)} chevron={false} />
      </ListSection>
      {made === null ? null : (
        <ListSection header={made.as === "prompt" ? `Setup prompt for ${made.name}` : `Key for ${made.name}`} footer="Shown only now: copy it. Disconnect its row to stop it.">
          {made.as === "prompt" && made.prompt !== "" ? <ListRow title="Copy Setup Prompt" onPress={() => copy(made.prompt)} chevron={false} /> : null}
          <ListRow title="Key" detail={made.key} selectable value="Copy" onPress={() => copy(made.key)} chevron={false} />
          <ListRow title="Claude Code" detail={claudeCodeCommand(list.address, made.key)} value="Copy" onPress={() => copy(claudeCodeCommand(list.address, made.key))} chevron={false} />
          <ListRow title="Done" onPress={() => setMade(null)} chevron={false} />
        </ListSection>
      )}
      {list.connections.length === 0 ? null : (
        <ListSection header="Connected">
          {list.connections.map((c) => (
            <ConnectionRow key={c.id} c={c} onPress={list.canManage ? () => navigation.navigate("ConnectorConnection", { id: c.id, name: c.name }) : undefined} />
          ))}
        </ListSection>
      )}
      <ListSection header="Add It in Your App">
        {CONNECTOR_STEPS.map((s) => (
          <ListRow key={s.app} title={s.app} detail={s.steps} />
        ))}
        <ListRow title="Claude Code" detail={claudeCodeCommand(list.address)} value="Copy" onPress={() => copy(claudeCodeCommand(list.address))} chevron={false} />
      </ListSection>
      {list.canManage ? (
        <>
          <ListSection header="Your Own Agent or Script">
            {/* Rows as a list, not a fragment: the section draws its hairlines between its children. */}
            {naming === null
              ? [
                  <ListRow key="prompt" title="Copy Setup Prompt" onPress={() => setNaming("prompt")} chevron={false} />,
                  <ListRow key="key" title="Make a Key" onPress={() => setNaming("key")} chevron={false} />,
                ]
              : [
                  <FieldRow
                    key="name"
                    accessibilityLabel="Name"
                    placeholder={naming === "prompt" ? "Name, like Hermes" : "Name, like deploy-script"}
                    value={name}
                    onChangeText={setName}
                    autoFocus
                    autoCapitalize="none"
                    autoCorrect={false}
                    returnKeyType="done"
                    onSubmitEditing={make}
                  />,
                  <ListRow key="make" title={busy ? "Making…" : naming === "prompt" ? "Make and Copy Prompt" : "Make Key"} off={name.trim() === ""} onPress={make} chevron={false} />,
                  <ListRow key="cancel" title="Cancel" onPress={() => (setNaming(null), setName(""))} chevron={false} />,
                ]}
          </ListSection>
          <Problem text={problem} />
        </>
      ) : null}
    </>,
  );
}

function ConnectionRow({ c, onPress }: { c: Connection; onPress: (() => void) | undefined }) {
  const trouble = webhookTrouble(c);
  const used = usedWord(c, Date.now());
  const tags = [c.via === "key" ? "Key" : null, c.access === "read" ? "Read only" : null].filter((x) => x !== null).join(", ");
  return (
    <ListRow
      title={c.name}
      value={trouble !== null && used === "Not used yet" ? undefined : used}
      {...(trouble !== null ? { detail: trouble.text, issue: trouble.tone } : tags === "" ? {} : { detail: tags })}
      {...(onPress === undefined ? {} : { onPress })}
    />
  );
}

/** One app's or key's own screen: its bots and access, its webhook, Disconnect. Owners and admins only. */
export function ConnectorConnection() {
  const { paired } = useHubMeta();
  const projects = useHubSelect((s) => s.projects);
  const navigation = useNavigation();
  const { params } = useRoute<RouteProp<SettingsParams, "ConnectorConnection">>();
  const { read, setRead, load } = useList();
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [url, setUrl] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [tested, setTested] = useState<{ ok: boolean; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  // A secret shown here goes with the screen.
  useFocusEffect(useCallback(() => () => setSecret(null), []));
  const bots = useMemo<ConnectorBot[]>(
    () =>
      Object.values(projects ?? {})
        .filter((p) => !isArchived(p))
        .sort((a, b) => a.title.localeCompare(b.title))
        .map((p) => ({ machineId: p.machineId, projectId: p.projectId })),
    [projects],
  );

  if (read === undefined) return <ActivityIndicator style={styles.loading} />;
  const c = read.ok ? read.value.connections.find((x) => x.id === params.id) : undefined;
  if (!read.ok || c === undefined) {
    return (
      <ScrollView contentInsetAdjustmentBehavior="automatic">
        <ListSection>
          <ListRow title="Try Again" onPress={() => void load(true)} chevron={false} />
        </ListSection>
        <Problem text={read.ok ? `${params.name} isn't connected now.` : `Couldn't read it: ${failureWords(read.failure)}`} />
      </ScrollView>
    );
  }
  const list = read.value;
  const put = (next: Connection) => setRead({ ok: true, value: { ...list, connections: list.connections.map((x) => (x.id === next.id ? next : x)) } });
  const titleOf = (b: ConnectorBot) => projects?.[`${b.machineId}/${b.projectId}`]?.title ?? b.projectId;

  const change = (patch: { access?: ConnectorAccess; bots?: ConnectorBot[] | null }) => {
    setProblem(undefined);
    haptics.select();
    put({ ...c, ...patch });
    void connector(paired, { op: "change", id: c.id, ...patch }).then((got) => {
      if (got.ok) return put(got.value.connection);
      put(c);
      setProblem(failureWords(got.failure));
    });
  };
  const hook = (next: string | null) => {
    if (busy) return;
    setBusy(true);
    setProblem(undefined);
    setTested(null);
    void connector(paired, { op: "webhook", id: c.id, url: next })
      .then((got) => {
        if (!got.ok) return setProblem(failureWords(got.failure));
        haptics.success();
        put(got.value.connection);
        setUrl(null);
        if (got.value.secret !== null) setSecret(got.value.secret);
        if (next === null) setSecret(null);
      })
      .finally(() => setBusy(false));
  };
  const test = () => {
    setBusy(true);
    setTested(null);
    void connector(paired, { op: "test", id: c.id })
      .then((got) => setTested(got.ok ? { ok: got.value.ok, message: got.value.message ?? (got.value.ok ? "Your receiver took it." : "It didn't arrive.") } : { ok: false, message: failureWords(got.failure) }))
      .finally(() => setBusy(false));
  };
  const disconnect = () =>
    confirmDestructive({
      title: `Disconnect ${c.name}?`,
      message: "It stops reaching your bots at once.",
      button: "Disconnect",
      onConfirm: () =>
        void connector(paired, { op: "disconnect", id: c.id }).then((got) => {
          if (!got.ok) return setProblem(failureWords(got.failure));
          setRead({ ok: true, value: { ...list, connections: list.connections.filter((x) => x.id !== c.id) } });
          haptics.success();
          navigation.goBack();
        }),
    });
  const editing = url !== null;
  const trouble = webhookTrouble(c);

  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: space.xxl }}>
      <ListSection header="Bots">
        {/* Ticked, it stays: a connection reaches at least one bot (the workspace refuses none), so it narrows by unticking bots below. */}
        <CheckRow title="Every bot" checked={c.bots === null} disabled={c.bots === null} onPress={() => change({ bots: null })} />
        {bots.map((b) => (
          <CheckRow key={`${b.machineId}/${b.projectId}`} title={titleOf(b)} checked={hasBot(c, b)} disabled={hasBot(c, b) && !mayUntick(c, b, bots)} onPress={() => change({ bots: toggledBots(c, b, bots) })} />
        ))}
      </ListSection>
      <ListSection>
        {(["send", "read"] as const).map((a) => (
          <CheckRow key={a} title={accessWord(a)} checked={c.access === a} onPress={() => change({ access: a })} />
        ))}
      </ListSection>
      <ListSection header="Webhook" {...(!editing && trouble !== null ? { footer: trouble.detail } : {})}>
        {editing ? (
          [
            <FieldRow
              key="url"
              accessibilityLabel="Webhook address"
              placeholder="https://"
              value={url}
              onChangeText={setUrl}
              autoFocus
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              returnKeyType="done"
              onSubmitEditing={() => hook(url.trim())}
            />,
            <ListRow key="save" title={busy ? "Saving…" : "Save"} off={url.trim() === ""} onPress={() => hook(url.trim())} chevron={false} />,
            <ListRow key="cancel" title="Cancel" onPress={() => setUrl(null)} chevron={false} />,
          ]
        ) : c.webhook === null ? (
          <ListRow title="Set Webhook" onPress={() => setUrl("")} chevron={false} />
        ) : (
          [
            <ListRow
              key="url"
              title={c.webhook.url}
              selectable
              {...(trouble === null ? {} : { detail: trouble.text, issue: trouble.tone })}
              value="Change"
              onPress={() => setUrl(c.webhook?.url ?? "")}
              chevron={false}
            />,
            c.webhook.stopped === undefined ? null : <ListRow key="again" title="Start Again" onPress={() => hook(c.webhook?.url ?? null)} chevron={false} />,
            <ListRow key="test" title={busy ? "Sending…" : "Test"} {...(tested === null ? {} : { detail: tested.message, issue: tested.ok ? undefined : "danger" })} onPress={test} chevron={false} />,
            <ListRow key="remove" title="Remove Webhook" destructive onPress={() => hook(null)} chevron={false} />,
          ]
        )}
      </ListSection>
      {secret === null ? null : (
        <ListSection header="Signing secret" footer="Shown only now: copy it. Your receiver checks each event with it (Standard Webhooks).">
          <ListRow title="Secret" detail={secret} selectable value="Copy" onPress={() => copy(secret)} chevron={false} />
        </ListSection>
      )}
      <Problem text={problem} />
      <ListSection>
        <ListRow title="Disconnect" destructive onPress={disconnect} chevron={false} />
      </ListSection>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  loading: { marginTop: space.xxl },
});
