// New Bot, a sheet from the Chats list's +, as the desktop's New bot: what to call it, and its repos, none, one or
// several: Add Repo opens a field (owner/repo, a GitHub URL, or a folder on a machine) with what the hub
// found under it (project_discover: checkouts and the person's repos on GitHub, GitCafe and Origin); a repo comes out with
// its ✕ before creating. Create runs the desktop's own flow (create.ts):
// the bot first, then each repo, a clone's progress, ✓, or why it failed with Retry. A bot with no repo opens its chat
// at once. At its end, who merges its PRs: the Let fleetd merge switch, off by default (You), flipped there (set on
// the bot once it is made, as its Who merges screen sets it); a member sees the line without the switch.
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, Pressable, ScrollView, StyleSheet, Switch, Text, View } from "react-native";
import { botAtFolder, botHolding, botName, createBusy, createStep, failedWords, typedRepo, type ProjectRef, type ProjectSummary, initialCreate, NAME_MAX, newBotHost, NO_FOLDERS, pickLabel, repoText, newBotMerges, NEW_BOT_MERGES_SWITCH, newBotMergesWhat, nameProblem, needsUpdate, otherHost, projectHome, refusedRepo, repoKey, repoSearch, target, tilde, type CopyChoice, type CreateMsg, type CreateState, type RepoDraft, type RepoJob, type RepoPick } from "../../desktop";
import { shallowEqual, useHubMeta, useHubSelect, useSession, type RootParams } from "../../hubContext";
import { oursOnly } from "../../machines";
import { keyOf } from "../../store";
import { space, type, useTheme } from "../../theme";
import { Button } from "../../ui/Button";
import { haptics } from "../../ui/haptics";
import { Icon } from "../../ui/Icon";
import { ListRow, ListSection } from "../../ui/List";
import { useBeside } from "../../ui/pane";
import { createCall, discover, setWhoMerges } from "./api";
import { closeThenOpen } from "./arrival";
import { createRefusal, machineName, mergesRefused, NOT_CONNECTED, onlineNow, refusalNow } from "./model";
import { errorWords, FieldRow, Note, Problem, sheetOptions, Symbol, useBotLocked, useRead } from "./parts";

type Props = NativeStackScreenProps<RootParams, "NewProject">;

/** How many of what the hub found show under the add field. */
const SUGGESTIONS_SHOWN = 8;
const NOT_ADDING: Pick<ReturnType<typeof repoSearch>, "list" | "refused"> = { list: [], refused: undefined };

const EMPTY_MACHINES: readonly [] = [];

export function NewProject({ navigation }: Props) {
  const t = useTheme();
  const session = useSession();
  const { paired } = useHubMeta();
  const beside = useBeside();
  const slice = useHubSelect((s) => ({ machines: s.machines, projects: s.projects, live: s.hub.phase === "live" }), shallowEqual);
  const machines = slice?.machines ?? EMPTY_MACHINES;
  const projects = slice?.projects;
  const ours = oursOnly(machines);
  const live = slice?.live ?? false;
  const names = useCallback((id: string) => machineName(machines, id, paired.cloud === true), [machines, paired.cloud]);
  // The agents' Mac is no bot's home: neither offered nor searched.
  const home = useCallback((id: string) => projectHome(machines.find((m) => m.machineId === id)), [machines]);
  const found = useRead(() => discover(session, names, home), [session]);
  const d = found.value?.ok === true ? found.value.value : null;
  const [name, setName] = useState("");
  const [repos, setRepos] = useState<readonly RepoDraft[]>([]);
  // The add field's text; null while it is closed.
  const [adding, setAdding] = useState<string | null>(null);
  const [refused, setRefused] = useState<string>();
  // Who merges its PRs, picked on the line over Create: You (people) unless the person lets fleetd merge them.
  const [merges, setMerges] = useState<"people" | "fleetd">("people");
  const mergesNow = useRef(merges);
  mergesNow.current = repos.length === 0 ? "people" : merges;

  // The bot and its repos, as the desktop makes them: messages in, its calls out.
  const flow = useRef<CreateState>({ ...initialCreate, live });
  const [s, setS] = useState(flow.current);
  const send = useCallback(
    (msg: CreateMsg) => {
      const [next, calls] = createStep(flow.current, msg);
      const made = flow.current.phase.kind !== "made" && next.phase.kind === "made" ? next.phase.bot : undefined;
      flow.current = next;
      // Made with Let fleetd merge picked: set on the bot now it exists. Refused, it stays You, and an alert says so.
      if (made !== undefined && mergesNow.current === "fleetd")
        void setWhoMerges(session, made.project, "fleetd").then((r) => {
          if (r.ok) return;
          const words = mergesRefused(made.title, r.error);
          Alert.alert(words.title, words.message);
        });
      setS(next);
      for (const call of calls) void createCall(session, call).then((outcome) => send({ t: "answer", call, outcome }));
    },
    [session],
  );
  useEffect(() => session.onEvent((event) => send({ t: "event", event })), [session, send]);
  useEffect(() => send({ t: "live", live }), [live, send]);
  // Back online: Create's "Not connected" no longer holds.
  useEffect(() => setRefused((now) => refusalNow(now, live)), [live]);
  // After a drop, the next snapshot says which repos came in meanwhile.
  useEffect(() => {
    if (projects !== undefined) send({ t: "snapshot", projects: Object.values(projects) });
  }, [projects, send]);

  const workers = onlineNow(d?.workers ?? machines.filter(projectHome).map((m) => ({ machineId: m.machineId, name: m.name, online: m.status !== "offline" })), machines);
  const to = target(d, null) ?? workers[0] ?? null;
  const nameIssue = nameProblem(name);
  const named = botName(name, repos);
  // A repo typed in the add field but not added yet names it too (create adds it).
  const nameable = named !== "" || (adding ?? "").trim() !== "";
  // A machine whose node can't make a bot's folder takes one listed, or typed in the add field.
  const toWorker = d?.workers.find((w) => w.machineId === to?.machineId);
  const block = to === null ? ours ? "fleetd's computers aren't answering. Try again in a few minutes." : "No machine is online: start fleetd on one of your computers, or connect one in the desktop app." : toWorker === undefined ? undefined : (needsUpdate(toWorker, repos, adding) ?? undefined);
  const create = () => {
    if (nameIssue !== undefined) return;
    // A repo typed but not yet added goes in with the rest, or Create says why it can't.
    const typed = adding === null ? null : typedRepo(adding, ours);
    const typedBot = typed !== null && "repo" in typed && typed.repo.kind === "folder" ? botAtFolder(projects ?? {}, to?.machineId, typed.repo.path) : undefined;
    const all = typed !== null && "repo" in typed && !repos.some((x) => repoKey(x) === repoKey(typed.repo)) ? [...repos, typed.repo] : repos;
    const mirrored = refusedRepo(all, d);
    const why = createRefusal({ live, typed, typedBot, mirrored, block, named: botName(name, all) });
    if (live && typed !== null && "repo" in typed && typedBot === undefined && mirrored === undefined) {
      setRepos(all);
      setAdding(null);
    }
    if (why !== undefined || to === null) {
      haptics.warning();
      setRefused(why);
      return;
    }
    haptics.tap();
    const own = all.find((r) => r.kind === "folder");
    const folderMachine = own?.kind === "folder" ? (own.machineId ?? to.machineId) : undefined;
    send({ t: "start", draft: { name: botName(name, all), ...(folderMachine === undefined ? {} : { machineId: folderMachine }), repos: all }, projects: Object.values(projects ?? {}) });
  };
  // The bar's ✓ is set once per phase, so it calls Create as it is now: with the field's text, the repos and the name typed since.
  const createNow = useRef(create);
  createNow.current = create;
  const openChat = (key: string) => closeThenOpen(navigation, key, beside?.open);
  const phase = s.phase;
  // Made with nothing to add, or all of it added at once: its chat opens.
  const done = phase.kind === "made" && s.jobs.every((j) => j.state.t === "added") ? keyOf(phase.bot.project) : undefined;
  useEffect(() => {
    if (done === undefined) return;
    haptics.success();
    openChat(done);
    // Once, as it is made.
  }, [done]);

  useLayoutEffect(() => {
    navigation.setOptions({
      title: phase.kind === "made" ? phase.bot.title : "New Bot",
      ...sheetOptions(
        t,
        () => navigation.goBack(),
        // Always the one ✓, only its job changing: Create, then Open Chat once the bot is made.
        phase.kind === "made"
          ? { label: "Open Chat", enabled: true, busy: false, onPress: () => openChat(keyOf(phase.bot.project)) }
          : // Grey until there is a name to make it with (typed, or a repo's), as iOS dims Done on an unfinished form;
            // never for the link being down: pressed, it says why (createRefusal), as the line under the form does.
            { label: "Create", enabled: phase.kind === "form" && nameable, busy: phase.kind === "creating", onPress: () => createNow.current() },
      ),
    });
    // `openChat` reads what these are; Create reads the newest `create` through its ref.
  }, [navigation, t, phase, nameable]);

  const { list, refused: mirror } = useMemo(() => (adding === null ? NOT_ADDING : repoSearch(adding, d, repos.map(repoKey), SUGGESTIONS_SHOWN)), [adding, d, repos]);

  if (phase.kind === "creating") {
    return (
      <View style={[styles.center, { backgroundColor: t.grouped }]}>
        <ActivityIndicator size="large" color={t.secondary} />
        <Text style={[type.title3, styles.text, { color: t.label }]}>{`Making ${phase.title}`}</Text>
      </View>
    );
  }
  if (phase.kind === "failed") {
    const words = failedWords(s, phase.title);
    return (
      <View style={[styles.center, { backgroundColor: t.grouped }]}>
        <Symbol ios="exclamationmark.triangle.fill" android="warning" size={44} color={t.warning} />
        <Text style={[type.title3, styles.text, { color: t.label }]}>{words.title}</Text>
        <Text style={[type.subhead, styles.text, { color: t.secondary }]}>{errorWords(phase)}</Text>
        <View style={styles.actions}>
          {words.adopt === undefined ? null : <Button label={words.adopt} onPress={() => send({ t: "adopt" })} />}
          <Button label="Back" {...(words.adopt === undefined ? {} : { kind: "tinted" as const })} onPress={() => send({ t: "back" })} />
        </View>
      </View>
    );
  }
  if (phase.kind === "made") {
    if (done !== undefined) return <View style={[styles.center, { backgroundColor: t.grouped }]} />;
    return (
      <ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerStyle={{ paddingBottom: space.xxl }} style={{ backgroundColor: t.grouped }}>
        <ListSection header="Repos" {...(createBusy(s) ? { footer: "It carries on if you close this." } : {})}>
          {s.jobs.map((j) => (
            <JobRow key={j.key} job={j} bot={phase.bot.project} projects={projects ?? {}} onRetry={(use) => send(use === undefined ? { t: "retry", key: j.key } : { t: "retry", key: j.key, use })} />
          ))}
        </ListSection>
      </ScrollView>
    );
  }

  const add = (r: RepoPick | undefined) => {
    if (r === undefined) return;
    if (r.kind === "folder" && ours) return setRefused(NO_FOLDERS);
    if (r.kind === "folder" && !r.path.startsWith("/")) return setRefused("Type the folder's full path, starting with /.");
    // A folder that is a bot already would take that bot's place: not added.
    const bot = r.kind === "folder" ? botAtFolder(projects ?? {}, r.machineId ?? to?.machineId, r.path) : undefined;
    if (r.kind === "folder" && bot !== undefined) return setRefused(`${tilde(r.path)} is already the bot ${bot.title}: open it from Chats.`);
    haptics.select();
    setRefused(undefined);
    setRepos((now) =>
      now.some((x) => repoKey(x) === repoKey(r))
        ? now
        : [...now, r],
    );
    setAdding(null);
  };
  const other = adding === null ? null : otherHost(adding, ours);
  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" contentContainerStyle={{ paddingBottom: space.xxl }} style={{ backgroundColor: t.grouped }}>
      <ListSection header="Name">
        <FieldRow
          value={name}
          onChangeText={(v) => {
            setName(v);
            setRefused(undefined);
          }}
          placeholder={named === "" ? "storefront" : named}
          autoFocus
          maxLength={NAME_MAX + 1}
          autoCapitalize="words"
          returnKeyType="done"
          onSubmitEditing={create}
          accessibilityLabel="Name"
          invalid={nameIssue !== undefined}
        />
      </ListSection>
      <Problem text={nameIssue} />
      <ListSection header="Repos" {...(repos.length === 0 && adding === null ? { footer: "None: it works in a folder of its own." } : {})}>
        {[
          ...repos.map((r) => (
            <ListRow
              key={repoKey(r)}
              icon={r.kind === "clone" ? "link" : "folder"}
              title={r.kind === "clone" ? repoText(r.repo) : tilde(r.path)}
              chevron={false}
              accessory={
                <Pressable accessibilityRole="button" accessibilityLabel={`Remove ${r.kind === "clone" ? repoText(r.repo) : tilde(r.path)}`} hitSlop={12} onPress={() => {
                    setRefused(undefined);
                    setRepos((now) => now.filter((x) => repoKey(x) !== repoKey(r)));
                  }}>
                  <Icon name="close" size={16} color={t.secondary} />
                </Pressable>
              }
            />
          )),
          adding === null ? (
            <ListRow key="add" icon="plus" title="Add Repo" chevron={false} onPress={() => setAdding("")} />
          ) : (
            <FieldRow
              key="field"
              value={adding}
              onChangeText={(v) => {
                setAdding(v);
                setRefused(undefined);
              }}
              placeholder={ours ? "owner/repo or a URL" : "owner/repo, a URL or a folder's path"}
              autoFocus
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              returnKeyType="done"
              onSubmitEditing={() => add(list[0])}
              accessibilityLabel="Repo to add"
            />
          ),
        ]}
      </ListSection>
      {other !== null ? <Problem text={other} /> : null}
      {list.length > 0 ? (
        <ListSection header="Found">
          {list.map((r) => (
            <ListRow
              key={repoKey(r)}
              icon={r.kind === "folder" ? "folder" : "link"}
              title={pickLabel(r)}
              detail={r.detail}
              chevron={false}
              onPress={() => add(r)}
            />
          ))}
        </ListSection>
      ) : adding !== null && found.reading ? (
        <View style={styles.reading}>
          <ActivityIndicator color={t.secondary} />
        </View>
      ) : null}
      {repos.length === 0 ? null : (
        <MergesLine
          host={newBotHost(repos)}
          merges={merges}
          onFlip={() => {
            haptics.select();
            setMerges((now) => (now === "people" ? "fleetd" : "people"));
          }}
        />
      )}
      {other === null && mirror !== undefined && mirror !== refused ? <Problem text={mirror} /> : null}
      <Problem text={refused ?? (live ? block : NOT_CONNECTED)} />
      {found.value?.ok === false && adding !== null ? <Problem text={`Nothing found to suggest: ${errorWords(found.value.error)}`} /> : null}
      {d !== null && d.problems.length > 0 && adding !== null && list.length === 0 ? <Note>{d.problems.map((p) => errorWords(p)).join(" ")}</Note> : null}
    </ScrollView>
  );
}

/**
 * Who merges its PRs, at the form's end: the Let fleetd merge row with its switch, off by default (You merge), and the
 * footnote under it saying what its state means. A member sees the footnote alone: who merges is a bot admin's (the
 * workspace refuses theirs anyway).
 */
function MergesLine({ merges, onFlip, host }: { host: string; merges: "people" | "fleetd"; onFlip: () => void }) {
  const t = useTheme();
  const locked = useBotLocked();
  const line = newBotMerges(host)[merges];
  if (locked)
    return (
      <Text style={[type.footnote, styles.merges, { color: t.secondary }]} testID="new-bot-merges">
        {line}
      </Text>
    );
  return (
    <ListSection footer={newBotMergesWhat(host)}>
      <ListRow
        title={NEW_BOT_MERGES_SWITCH}
        chevron={false}
        accessory={<Switch value={merges === "fleetd"} onValueChange={onFlip} accessibilityLabel={NEW_BOT_MERGES_SWITCH} testID="new-bot-merges" />}
      />
    </ListSection>
  );
}

/**
 * A repo coming in: its progress, ✓, or why it failed with Retry; a copy already in a clone's way is used as it is or
 * copied next to it. An older hub archives a bot whose folder it is when it is used, so only a copy is offered then.
 */
function JobRow({ job, bot, projects, onRetry }: { job: RepoJob; bot: ProjectRef; projects: Readonly<Record<string, ProjectSummary>>; onRetry: (use?: CopyChoice) => void }) {
  const t = useTheme();
  const st = job.state;
  const title = job.draft.kind === "clone" ? repoText(job.draft.repo) : tilde(job.draft.path);
  const holder = st.t === "failed" && st.existing === true && st.unused !== true && job.draft.kind === "clone" ? botHolding(projects, bot.machineId, job.draft.repo, st.at, bot.projectId) : undefined;
  const archived = st.t === "added" && st.archived !== undefined ? (projects[keyOf(st.archived)]?.title ?? st.archived.projectId) : undefined;
  const detail =
    st.t === "adding"
      ? st.detail
      : st.t === "failed"
        ? `${errorWords(st)}${holder === undefined ? "" : ` It is the bot ${holder.title}'s.`}`
        : st.t === "waiting"
          ? "Waiting for the bot"
          : archived === undefined
            ? undefined
            : `${archived} archived: its chat stays`;
  return (
    <ListRow
      icon={job.draft.kind === "clone" ? "link" : "folder"}
      title={title}
      detail={detail}
      chevron={false}
      accessory={
        st.t === "added" ? (
          <Symbol ios="checkmark.circle.fill" android="check_circle" size={20} color={t.success} />
        ) : st.t === "failed" && st.existing === true ? (
          <Button label="Add" kind="tinted" size="small" onPress={() => chooseCopy(st.at, holder === undefined, onRetry)} />
        ) : st.t === "failed" ? (
          <Button label="Retry" kind="tinted" size="small" onPress={() => onRetry()} />
        ) : (
          <ActivityIndicator color={t.secondary} />
        )
      }
    />
  );
}

/** A clone whose folder already holds the repo: use that copy, or make a separate one beside it (only that on an older
 * hub, where using a bot's folder archives that bot). */
function chooseCopy(at: string | undefined, same: boolean, onRetry: (use?: CopyChoice) => void) {
  Alert.alert("There's Already a Copy", at === undefined ? undefined : tilde(at), [
    ...(same ? [{ text: "Use the Same Copy", isPreferred: true, onPress: () => onRetry("same") }] : []),
    { text: "Make a Separate Copy", onPress: () => onRetry("copy") },
    { text: "Cancel", style: "cancel" as const },
  ]);
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: "center", justifyContent: "center", gap: space.md, paddingHorizontal: space.xxl },
  text: { textAlign: "center" },
  actions: { alignSelf: "stretch", gap: space.sm, marginTop: space.md },
  reading: { paddingVertical: space.xl },
  merges: { marginHorizontal: space.lg * 2, marginTop: space.xl },
});
