// fleetd cloud on the phone (decision hosted.first-screen, artifact hosted-signin-design): the first screen's two ways
// in, a line each, Sign In and Use Your Own Hub; Where Agents Run, the chats list of a team with nothing to run agents on yet;
// and in Settings, the workspaces this phone keeps with a tap to switch and New Workspace, and the fleetd account with
// Sign In or Sign Out.
// Only a build given the cloud's two values (cloud/config.ts) shows any of it; any other is the self-hosted app alone.
// Back from the sign-in page, iOS's own alerts name the account ("Signed in as <email>", Sign Out or Continue), then
// ask about each invitation, Join or Not Now, before anything pairs (decision hosted.invites-need-accept). Paired into
// more than one workspace, fleetd's own picker sheet asks which to open (WorkspacePicker.tsx), the one used last checked. Under the two
// ways, a quiet Review code, last on the Terms · Privacy line, opens App Review's way in (D737): the demo address and its fixed code, sent
// in place of the page, then the same questions and pairing. Signed in, Delete Account (App Store 5.1.1(v)) says what
// goes (as the cloud reads it first: the workspaces that go and any plan that stops, those left) and asks for the
// account's email typed back in one iOS prompt, or says what holds it back, then has the cloud delete it; the phone forgets its
// workspaces and, with none of its own left, shows the first screen. Under the ways, the terms' age (18 or older), then
// Terms · Privacy, which opens fleetd.sh's.
import { getRandomBytes } from "expo-crypto";
import * as WebBrowser from "expo-web-browser";
import { useCallback, useEffect, useRef, useState, type ComponentRef } from "react";
import { Alert, AppState, KeyboardAvoidingView, Linking, Platform, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useHeaderHeight } from "@react-navigation/elements";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { blockedLine, deleteAccountLines, emailMatches, inAppPage, LEGAL_PAGES } from "../accountDelete";
import { signInAsking, type AfterSignInAsk, type HeldAccount, type SignInOutcome, type SignInPorts, type TeamOutcome } from "../cloud/account";
import { builtCloudConfig, type CloudConfig } from "../cloud/config";
import { DEVICE } from "../device";
import { invitationLine, invitationTitle, type PairFailure } from "../desktop";
import { deviceName } from "../hub/deviceName";
import { useHub } from "../hubContext";
import { COLUMN, space, TOUCH, type, useTheme } from "../theme";
import { useAnnounce } from "../ui/announce";
import { Button } from "../ui/Button";
import { haptics } from "../ui/haptics";
import { Icon } from "../ui/Icon";
import { ListRow, ListSection } from "../ui/List";
import { EmptyState } from "../ui/States";
import { pickWorkspace } from "./WorkspacePicker";

/** This bundle's cloud values, read once: null on a build without them, which shows nothing of fleetd cloud. */
export const cloud: CloudConfig | null = builtCloudConfig();

/** The two ways in, and what each means in a line: the desktop's words (onboarding/SignIn.tsx WAYS). */
export const WAYS = {
  signIn: { name: "Sign In", line: "fleetd hosts your workspace. Agents run on fleetd's computers or your own." },
  own: { name: "Use Your Own Workspace", line: "A workspace you run yourself. No fleetd account." },
} as const;

/** fleetd's terms are for adults: the first screen says so above them. */
export const AGE_LINE = "You must be 18 or older to use fleetd.";

const ports = (config: CloudConfig): SignInPorts => ({
  config,
  local: typeof __DEV__ !== "undefined" && __DEV__,
  fetch,
  // iOS's ASWebAuthenticationSession, Android's Custom Tab: the system's own sign-in sheet, never a web view of ours.
  authSession: (url, redirect) => WebBrowser.openAuthSessionAsync(url, redirect),
  random: getRandomBytes,
  deviceName: deviceName(),
});

/** The questions after the page, as iOS's alerts: neither can be dismissed without an answer. */
const alertAsk: AfterSignInAsk = {
  signedInAs: (email) =>
    new Promise((resolve) =>
      Alert.alert(`Signed in as ${email}`, "Not you? Sign out.", [
        { text: "Sign Out", style: "destructive", onPress: () => resolve(false) },
        { text: "Continue", style: "default", isPreferred: true, onPress: () => resolve(true) },
      ], { cancelable: false }),
    ),
  invitation: (invitation) =>
    new Promise((resolve) =>
      Alert.alert(invitationTitle(invitation), invitationLine(invitation), [
        { text: "Not Now", style: "cancel", onPress: () => resolve(false) },
        { text: "Join", onPress: () => resolve(true) },
      ], { cancelable: false }),
    ),
  makeTeam: (email, account) =>
    new Promise((resolve) =>
      Alert.alert("No Workspace Yet", `Make one of your own for ${email}, or ask a teammate to invite this email.`, [
        { text: "Not Now", style: "cancel", onPress: () => resolve(false) },
        { text: "Delete Account…", style: "destructive", onPress: () => void deleteHeld(email, account).then((gone) => resolve(gone ? "deleted" : false)) },
        { text: "Make a Workspace", isPreferred: true, onPress: () => resolve(true) },
      ], { cancelable: false }),
    ),
  // In more than one workspace: fleetd's own picker, a sheet (WorkspacePicker.tsx), never AuthKit's list.
  pickWorkspace,
};

/**
 * Delete Account from No Workspace Yet: what goes, read first, then the email typed back, as Settings' Delete Account
 * asks; true once the account is gone. Android has no typed prompt: it says where to delete instead.
 */
const deleteHeld = async (email: string, account: HeldAccount): Promise<boolean> => {
  if (Platform.OS !== "ios") {
    await new Promise<void>((done) => Alert.alert("Delete Account", "Delete your account in the desktop app or the web app.", [{ text: "OK", onPress: () => done() }]));
    return false;
  }
  const read = await account.preview();
  if (!read.ok) {
    haptics.warning();
    await new Promise<void>((done) => Alert.alert("Couldn't read your account", `${read.failure.message} ${read.failure.fix ?? ""}`.trim(), [{ text: "OK", onPress: () => done() }]));
    return false;
  }
  haptics.warning();
  const typed = await new Promise<string | undefined>((done) =>
    Alert.prompt(
      "Delete Your fleetd Account?",
      `${deleteAccountLines(read.value, false).join("\n\n")}\n\nThis can't be undone. Type ${email} to confirm.`,
      [
        { text: "Cancel", style: "cancel", onPress: () => done(undefined) },
        { text: "Delete", style: "destructive", onPress: (t?: string) => done(t) },
      ],
      "plain-text",
      "",
      "email-address",
    ),
  );
  if (typed === undefined || typed.trim() === "") return false;
  const failure = emailMatches(typed, email) ? await account.remove(typed) : { code: "wrong_email", message: "That isn't your account's email", fix: `Type ${email} to delete the account.` };
  if (failure !== null) {
    haptics.warning();
    await new Promise<void>((done) => Alert.alert("Your account wasn't deleted", `${failure.message} ${failure.fix ?? ""}`.trim(), [{ text: "OK", onPress: () => done() }]));
    return false;
  }
  haptics.success();
  Alert.alert("Your fleetd account is deleted");
  return true;
};

/** A signed-in account's outcome, for the app to keep its teams' keys; a failure there is the keychain's. */
export type OnSignedIn = (out: SignInOutcome & { ok: true }) => Promise<void>;

/** Teams the last sign-in couldn't connect, which the account's section says until the next one. */
let missed: ReadonlyArray<TeamOutcome & { ok: false }> = [];

/** One sign-in at a time: Sign In opens the system's sheet and waits; it ends kept, closed, or with why not. */
export function useSignIn(onSignedIn: OnSignedIn) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<PairFailure | null>(null);
  const running = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useAnnounce(note?.message);
  /** Signs in on WorkOS's page, or with `review`'s address and code (App Review's way in). */
  const start = useCallback((review?: { email: string; code: string }) => {
    if (cloud === null || running.current) return;
    running.current = true;
    haptics.tap();
    setBusy(true);
    setNote(null);
    void signInAsking(ports(cloud), alertAsk, review)
      .then(async (out): Promise<PairFailure | null> => {
        if (!out.ok) return out.cancelled === true ? null : out.failure;
        missed = out.teams.filter((t): t is TeamOutcome & { ok: false } => !t.ok);
        return onSignedIn(out).then(
          () => null,
          (): PairFailure => ({ code: "", message: `This ${DEVICE} couldn't keep your workspace's key in its keychain.`, fix: "Sign in again." }),
        );
      })
      .then((failure) => {
        running.current = false;
        if (failure === null) haptics.success();
        else haptics.warning();
        if (!mounted.current) return;
        setBusy(false);
        setNote(failure);
      });
  }, [onSignedIn]);
  return { busy, note, start };
}

/** Why the last sign-in ended without connecting, in the pairing form's box. */
function Failure({ failure }: { failure: PairFailure }) {
  const t = useTheme();
  return (
    <View style={[styles.failure, { backgroundColor: t.dangerSoft }]} accessibilityLiveRegion="polite">
      <Icon name="error" size={20} color={t.danger} />
      <View style={styles.grow}>
        <Text style={[type.subhead, styles.strong, { color: t.label }]}>{failure.message}</Text>
        {failure.fix === undefined ? null : <Text style={[type.footnote, { color: t.secondary }]}>{failure.fix}</Text>}
      </View>
    </View>
  );
}

/** The first screen's two ways in, each a full-width button and its line: your own hub is no small link under the other. */
export function Ways({ onOwn, onReview, onSignedIn }: { onOwn: () => void; onReview: () => void; onSignedIn: OnSignedIn }) {
  const t = useTheme();
  const { busy, note, start } = useSignIn(onSignedIn);
  return (
    <View style={styles.ways}>
      {note === null ? null : <Failure failure={note} />}
      <View style={styles.way}>
        <Button label={busy ? "Signing In…" : note === null ? WAYS.signIn.name : "Sign In Again"} size="large" busy={busy} onPress={() => start()} />
        <Text style={[type.footnote, styles.center, { color: t.secondary }]}>{WAYS.signIn.line}</Text>
      </View>
      <View style={styles.way}>
        <Button label={WAYS.own.name} kind="tinted" size="large" disabled={busy} onPress={onOwn} />
        <Text style={[type.footnote, styles.center, { color: t.secondary }]}>{WAYS.own.line}</Text>
      </View>
      {/* The terms' age, said where people start (as the desktop's and the web's welcome say it). */}
      <Text style={[type.footnote, styles.center, { color: t.secondary }]}>{AGE_LINE}</Text>
      <Legal onReview={busy ? undefined : onReview} />
    </View>
  );
}

/**
 * fleetd.sh's terms and privacy policy, a quiet line of links in Safari, and last App Review's way in (ReviewSignIn),
 * in the same quiet words rather than a line of its own everyone reads.
 */
function Legal({ onReview }: { onReview: (() => void) | undefined }) {
  const t = useTheme();
  const open = (id: "terms" | "privacy", label: string) => {
    const page = LEGAL_PAGES.find((p) => p.id === id);
    return (
      <Text style={[type.footnote, { color: t.secondary }]} accessibilityRole="link" accessibilityLabel={page?.title} onPress={() => page !== undefined && void Linking.openURL(inAppPage(page.url))} suppressHighlighting={false}>
        {label}
      </Text>
    );
  };
  return (
    <View style={styles.legal}>
      {open("terms", "Terms")}
      <Text style={[type.footnote, { color: t.tertiary }]} accessibilityElementsHidden importantForAccessibility="no">
        ·
      </Text>
      {open("privacy", "Privacy")}
      <Text style={[type.footnote, { color: t.tertiary }]} accessibilityElementsHidden importantForAccessibility="no">
        ·
      </Text>
      <Text style={[type.footnote, { color: t.secondary }]} accessibilityRole="link" accessibilityLabel="Sign in with a review code" onPress={onReview} suppressHighlighting={false}>
        Review code
      </Text>
    </View>
  );
}

/** App Review's way in: the demo address and its code, then the same questions and pairing as Sign In's. */
export function ReviewSignIn({ onSignedIn }: { onSignedIn: OnSignedIn }) {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const headerHeight = useHeaderHeight();
  const { busy, note, start } = useSignIn(onSignedIn);
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const codeField = useRef<ComponentRef<typeof TextInput>>(null);
  const ready = email.trim() !== "" && code.trim() !== "" && !busy;
  const submit = () => {
    if (ready) start({ email, code });
  };
  const field = [type.body, styles.input, { color: t.label }];
  const common = { selectionColor: t.accent, placeholderTextColor: t.tertiary, autoCapitalize: "none", autoCorrect: false, keyboardAppearance: t.dark ? "dark" : "light", editable: !busy } as const;
  return (
    <KeyboardAvoidingView style={styles.grow} behavior={Platform.OS === "ios" ? "padding" : undefined} keyboardVerticalOffset={headerHeight}>
      <ScrollView contentContainerStyle={[styles.form, { paddingBottom: insets.bottom + space.xl }]} keyboardShouldPersistTaps="handled" contentInsetAdjustmentBehavior="automatic">
        <ListSection header="Email">
          <View style={styles.fieldRow}>
            <TextInput
              {...common}
              style={field}
              value={email}
              onChangeText={setEmail}
              placeholder="review@example.com"
              autoFocus
              keyboardType="email-address"
              textContentType="username"
              returnKeyType="next"
              onSubmitEditing={() => codeField.current?.focus()}
              accessibilityLabel="Email"
            />
          </View>
        </ListSection>
        <ListSection header="Code">
          <View style={styles.fieldRow}>
            <TextInput
              {...common}
              ref={codeField}
              style={field}
              value={code}
              onChangeText={setCode}
              placeholder="Review code"
              // Masked, as a password is: a screenshot or a screen reader never shows it. iOS then offers to save it as a
              // password once typed (Not Now), which clearing the field before leaving doesn't stop.
              secureTextEntry
              textContentType="oneTimeCode"
              returnKeyType="go"
              onSubmitEditing={submit}
              accessibilityLabel="Code"
            />
          </View>
        </ListSection>
        {note === null ? null : (
          <View style={styles.formFailure}>
            <Failure failure={note} />
          </View>
        )}
        <View style={styles.submit}>
          <Button label={busy ? "Signing In…" : "Sign In"} size="large" busy={busy} disabled={!ready} onPress={submit} />
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

/**
 * The chats list of a team with nothing to run agents on (no computer, no hosted provider): the phone runs no join
 * line or key's sealed field, so it says where either is set up (the desktop's setup/ConnectComputer.tsx). Refresh reads the hub again, and so does coming back to the app.
 */
export function ConnectComputer() {
  const { session } = useHub();
  useEffect(() => {
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active") session.refresh();
    });
    return () => sub.remove();
  }, [session]);
  return (
    <EmptyState
      icon="desktop"
      title="Where Agents Run"
      body="On a computer of yours. Connect one from the desktop app or the web app."
      action={{
        label: "Refresh",
        onPress: () => {
          haptics.tap();
          session.refresh();
        },
      }}
    />
  );
}

/**
 * Settings' workspaces and fleetd account: every workspace this phone keeps (the account's cloud ones and any
 * self-hosted one paired), the one shown checked, a tap on another to switch (its notifications come only from the one
 * shown), and with a signed-in account New Workspace: a name in iOS's prompt, then an empty workspace of the person's
 * own, shown at once; the cloud's refusal (the most one person may make, too many new ones) in an alert with what to
 * do. Then who is signed in, with Sign Out, or Sign In. Only a build with the cloud's values shows the account, and the
 * list only when there is more than one workspace or a new one to make.
 */
export function CloudSettings() {
  const t = useTheme();
  const { paired, hubs, account, switchTo, signedIn, signOutCloud, newWorkspace, previewCloudAccount, deleteCloudAccount } = useHub();
  const { busy, note, start } = useSignIn(signedIn);
  const [leaving, setLeaving] = useState(false);
  const [making, setMaking] = useState(false);
  const signOut = () => {
    setLeaving(true);
    void signOutCloud().finally(() => setLeaving(false));
  };
  const teams = hubs.filter((h) => h.cloud === true);
  // One prompt: what goes, read from the cloud first, then the email typed back, which the cloud checks too.
  const [deleting, setDeleting] = useState<"reading" | "deleting" | null>(null);
  const onDelete = (email: string) => {
    if (Platform.OS !== "ios") return Alert.alert("Delete Account", "Delete your account in the desktop app or the web app, under Settings.");
    haptics.tap();
    setDeleting("reading");
    void previewCloudAccount().then((read) => {
      setDeleting(null);
      if (!read.ok) {
        haptics.warning();
        return Alert.alert("Couldn't read your account", `${read.failure.message} ${read.failure.fix ?? ""}`.trim());
      }
      const blocked = blockedLine(read.value);
      if (blocked !== null) {
        haptics.warning();
        return Alert.alert("Your Account Can't Be Deleted Yet", blocked);
      }
      haptics.warning();
      ask(email, deleteAccountLines(read.value, false));
    });
  };
  const ask = (email: string, lines: readonly string[]) => {
    const remove = (typed?: string) => {
      if (typed === undefined || typed.trim() === "") return;
      if (!emailMatches(typed, email)) return Alert.alert("That isn't your account's email", `Type ${email} to delete the account.`);
      setDeleting("deleting");
      void deleteCloudAccount(typed)
        .then((failure) => {
          if (failure !== null) {
            haptics.warning();
            Alert.alert("Your account wasn't deleted", `${failure.message} ${failure.fix ?? ""}`.trim());
            return;
          }
          haptics.success();
          Alert.alert("Your fleetd account is deleted");
        })
        .finally(() => setDeleting(null));
    };
    Alert.prompt(
      "Delete Your fleetd Account?",
      `${lines.join("\n\n")}\n\nThis can't be undone. Type ${email} to confirm.`,
      [
        { text: "Cancel", style: "cancel" },
        { text: "Delete", style: "destructive", onPress: remove },
      ],
      "plain-text",
      "",
      "email-address",
    );
  };
  const late = account === null ? [] : missed;
  const canMake = cloud !== null && account !== null && teams.length > 0;
  const make = (name: string) => {
    setMaking(true);
    void newWorkspace(name).then((failure) => {
      // Made, this screen goes with the workspace it was on.
      if (failure === null) return;
      setMaking(false);
      haptics.warning();
      Alert.alert(failure.message, failure.fix);
    });
  };
  const askName = () => {
    haptics.tap();
    if (Platform.OS === "ios") {
      Alert.prompt(NEW_WORKSPACE.title, NEW_WORKSPACE.line, [{ text: "Cancel", style: "cancel" }, { text: "Create", isPreferred: true, onPress: (name?: string) => make(name ?? "") }], "plain-text", "");
    } else {
      Alert.alert(NEW_WORKSPACE.title, NEW_WORKSPACE.line, [{ text: "Cancel", style: "cancel" }, { text: "Create", onPress: () => make("") }]);
    }
  };
  return (
    <>
      {hubs.length < 2 && !canMake ? null : (
        <ListSection header="Workspaces" footer="Notifications come from the workspace shown.">
          {hubs.map((h) => (
            <ListRow
              key={h.hub}
              title={h.hubName}
              {...(h.hub === paired.hub ? { accessory: <Icon name="done" size={17} color={t.accent} weight="semibold" /> } : { onPress: () => switchTo(h) })}
              chevron={false}
            />
          ))}
          {canMake ? <ListRow title={making ? "Creating…" : `${NEW_WORKSPACE.title}…`} {...(making ? {} : { onPress: askName })} chevron={false} /> : null}
        </ListSection>
      )}
      {cloud === null ? null : account === null ? (
        <ListSection header="fleetd account" footer={note === null ? WAYS.signIn.line : `${note.message} ${note.fix ?? ""}`.trim()}>
          <ListRow title={busy ? "Signing In…" : "Sign In"} {...(busy ? {} : { onPress: () => start() })} chevron={false} />
        </ListSection>
      ) : (
        <ListSection
          header="fleetd account"
          footer={[teams.length === 0 ? "" : `Signs this ${DEVICE} out of fleetd and ${teams.map((h) => h.hubName).join(", ")}.`, ...late.map((m) => `${m.failure.message} ${m.failure.fix ?? ""}`.trim())].filter((l) => l !== "").join(" ")}
        >
          <ListRow title="Email" value={account.email} selectable />
          <ListRow title={leaving ? "Signing Out…" : "Sign Out"} destructive {...(leaving ? {} : { onPress: signOut })} chevron={false} />
          {/* Asked on one of the account's workspaces: with none on this phone, there is nowhere to ask. */}
          {teams.length === 0 ? null : <ListRow title={deleting === "deleting" ? "Deleting…" : deleting === "reading" ? "Loading…" : "Delete Account"} destructive {...(deleting !== null || leaving ? {} : { onPress: () => onDelete(account.email) })} chevron={false} />}
        </ListSection>
      )}
    </>
  );
}

/** New Workspace's words: the desktop's dialog's (shell/NewWorkspace.tsx). */
export const NEW_WORKSPACE = {
  title: "New Workspace",
  line: "An empty workspace of your own on fleetd cloud, with its own address, members, bots, plan and credits.",
} as const;

const styles = StyleSheet.create({
  grow: { flex: 1 },
  strong: { fontWeight: "600" },
  center: { textAlign: "center", alignSelf: "center", maxWidth: 320 },
  ways: { gap: space.lg, alignItems: "stretch", alignSelf: "center", width: "100%", maxWidth: COLUMN },
  way: { gap: space.sm },
  legal: { flexDirection: "row", justifyContent: "center", gap: space.sm, paddingVertical: space.xs },
  form: { alignSelf: "center", width: "100%", maxWidth: COLUMN },
  fieldRow: { minHeight: TOUCH, justifyContent: "center", paddingHorizontal: space.lg },
  input: { paddingVertical: 11 },
  formFailure: { marginHorizontal: space.lg, marginTop: space.lg },
  submit: { marginHorizontal: space.lg, marginTop: space.xl },
  failure: { flexDirection: "row", gap: space.md, padding: space.md + 2, borderRadius: 16, borderCurve: "continuous" },
});
