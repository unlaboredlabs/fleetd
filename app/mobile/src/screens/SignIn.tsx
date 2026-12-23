// A sign-in form in a chat (request_sign_in): a card naming the site, and the native sheet it opens with the email or
// username, the password with a show toggle (or the code the site sent), "Securely save to Vault" on by default, and
// Submit, and an optional authenticator secret (the site's setup key or otpauth:// link): saved with the login, fleetd
// makes the site's codes itself; in a code's form it stands in for the code. What is typed is sealed on the phone to the workspace's own key and goes with secret_submit; the workspace
// fills it into the agent's page and, saved, keeps the login in the team vault for that site. It never enters the chat.
// Dismiss ends it for good with nothing filled (sign_in_dismiss), and the agent that asked carries on without it.
import { getRandomBytes } from "expo-crypto";
import { type ComponentRef, useRef, useState } from "react";
import { Alert, Keyboard, Linking, Modal, Platform, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View, type TextInputProps } from "react-native";
import { boxesOf, sealEach } from "../claude";
import { CONNECT_NOTE, PICK_NOTE, SERVICE_ACCOUNTS, loginPicker, type PickedSignIn, type SecretRequestItem, type SignInField, type SignInPicker } from "../desktop";
import { shallowEqual, useHubSelect, useSession } from "../hubContext";
import { shape, space, type, useTheme } from "../theme";
import { Button } from "../ui/Button";
import { haptics } from "../ui/haptics";
import { Icon } from "../ui/Icon";
import { PRESSED_OPACITY } from "../ui/motion";
import { ListRow, ListSection } from "../ui/List";
import { SheetRoom } from "../ui/StripRoom";
import { errorWords } from "./manage/parts";
import { codeOnly, SIGN_IN_NOT_TAKEN, type SignInDraft, signInAsks, signInOutcome, signInReady, signInSend, withdrawnOutcome } from "./signInModel";
import { totpKeyProblem } from "./vault/totp";
import { sealToHub } from "./vault/api";

/** How long the emptied fields stay before the sheet closes, so iOS sees them empty. */
const CLEAR_MS = 150;

const WORDS: Record<SignInField, string> = { username: "Email or username", password: "Password", otp: "Code" };

export function SignInCard({ item }: { item: SecretRequestItem }) {
  const t = useTheme();
  const session = useSession();
  const input = item.secureInput;
  const signIn = input?.signIn;
  // Open while the hub lists it open; answered elsewhere, it is gone from that list.
  const reqState = useHubSelect(
    (s) => ({
      loaded: s.requests !== undefined,
      listed: s.requests?.some((r) => r.requestId === item.requestId) === true,
    }),
    shallowEqual,
  );
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState<string | undefined>(undefined);
  const [dismissing, setDismissing] = useState(false);
  // Filled, the card folds only once its sheet has gone: unmounted with a typed password in it, the sheet would make
  // iOS offer to save that password to the person's own keychain.
  const filled = useRef<string | undefined>(undefined);
  if (input === undefined || signIn === undefined) return null;
  const code = codeOnly(signIn.fields);
  const settled = done ?? (item.state === "stored" ? signInOutcome(signIn.fields, signIn.saved !== undefined, signIn.held !== undefined) : withdrawnOutcome(item.state, item.by) ?? (reqState?.loaded === true && !reqState.listed ? "Answered" : undefined));
  if (settled !== undefined) {
    const filledIn = item.state === "stored" || filled.current !== undefined;
    return (
      <View style={styles.outcome} accessible accessibilityLabel={`${settled}, ${input.label}`}>
        <Icon name={filledIn ? "check" : "close"} size={13} color={filledIn ? t.success : t.secondary} />
        <Text style={[type.footnote, styles.outcomeText, { color: t.secondary }]} numberOfLines={1}>
          {settled}, {input.label}
        </Text>
      </View>
    );
  }
  const sealTo = item.sealTo;
  const submit = async (values: SignInDraft | PickedSignIn, save: boolean): Promise<string | undefined> => {
    if (sealTo === undefined) return "This workspace can't take a sign-in form yet. Update fleetd on the workspace's machine.";
    const sealed = sealToHub(values, sealTo);
    if (sealed === null) return "The workspace's encryption key didn't arrive, so nothing was sent. Try again.";
    const r = await session.call("secret_submit", { requestId: item.requestId, sealed, save });
    if (!r.ok && "onePasswordItemId" in values) return "The login was imported but couldn’t fill this form. Try another login or enter it by hand.";
    if (!r.ok) return r.error.code === "invalid" ? SIGN_IN_NOT_TAKEN : errorWords(r.error);
    const next = (r.output as { next?: unknown }).next;
    // The workspace's own words (sign_in_rules.ts): saved, or kept sealed for the agent when the page wasn't ready.
    filled.current = signInOutcome(signIn.fields, typeof next === "string" && next.includes("saved to the vault as"), typeof next === "string" && next.includes("is with the agent"));
    // Android's Modal has no onDismiss: it folds as the sheet closes.
    if (Platform.OS !== "ios") setDone(filled.current);
    return undefined;
  };
  const dismiss = async () => {
    if (dismissing) return;
    haptics.tap();
    setDismissing(true);
    const r = await session.call("sign_in_dismiss", { requestId: item.requestId });
    setDismissing(false);
    if (!r.ok) {
      haptics.warning();
      Alert.alert("The sign-in wasn't dismissed", errorWords(r.error));
      return;
    }
    setDone("Dismissed");
  };
  const openForm = () => {
    haptics.tap();
    setOpen(true);
  };
  // As a screen's card beside it (ScreenCards.tsx): a tile, the title and a line, a pill; the whole card opens the form.
  return (
    <View style={styles.cards}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${input.label}. ${input.site.domain}`}
        accessibilityHint={code ? "Opens a secure form for the code" : "Opens a secure form"}
        accessibilityState={{ disabled: sealTo === undefined }}
        disabled={sealTo === undefined}
        onPress={openForm}
        style={({ pressed }) => [styles.card, { backgroundColor: t.surface }, pressed && styles.pressed]}
      >
        <View style={[styles.tile, { backgroundColor: t.accentDeep }]}>
          <Icon name="credential" size={20} color="#FFFFFF" weight="semibold" />
        </View>
        <View style={styles.grow}>
          <Text style={[type.subhead, styles.strong, { color: t.label }]} numberOfLines={1}>
            {input.label}
          </Text>
          <Text style={[type.footnote, { color: t.secondary }]} numberOfLines={2}>
            {input.site.domain}, {code ? "Asks for the code it sent you" : "Opens a secure form"}
          </Text>
          {sealTo === undefined ? <Text style={[type.footnote, { color: t.warning }]}>Update fleetd on the workspace's machine to fill this in here.</Text> : null}
        </View>
        <View style={[styles.button, { backgroundColor: t.fillQuiet }]}>
          <Text style={[type.subhead, styles.strong, { color: t.accent }]}>Open</Text>
        </View>
      </Pressable>
      {/* Beside the card, not in it: the card is one button, which would hide a second one from VoiceOver. */}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Dismiss ${input.label}`}
        accessibilityHint="Ends it with nothing filled in"
        accessibilityState={{ disabled: dismissing, busy: dismissing }}
        disabled={dismissing}
        hitSlop={8}
        onPress={() => void dismiss()}
        style={({ pressed }) => [styles.dismiss, pressed && styles.pressed]}
      >
        <Text style={[type.footnote, { color: t.secondary }]}>Dismiss</Text>
      </Pressable>
      <SignInSheet visible={open} title={input.label} domain={input.site.domain} why={input.why} asks={signInAsks(signIn.fields)} code={code} onClose={() => setOpen(false)} onDismissed={() => filled.current !== undefined && setDone(filled.current)} onSubmit={submit} />
    </View>
  );
}

/** The form, as an iOS sheet: the fields, the vault switch, Submit. Closed, what was typed goes with it. */
function SignInSheet(props: {
  visible: boolean;
  title: string;
  domain: string;
  why: string;
  asks: SignInField[];
  code: boolean;
  onClose: () => void;
  /** iOS: the sheet has gone. */
  onDismissed: () => void;
  onSubmit: (values: SignInDraft | PickedSignIn, save: boolean) => Promise<string | undefined>;
}) {
  const t = useTheme();
  const session = useSession();
  const [picker, setPicker] = useState<SignInPicker>();
  const [token, setToken] = useState("");
  const generation = useRef(0);
  const [values, setValues] = useState<SignInDraft>({});
  const [shown, setShown] = useState(false);
  const [save, setSave] = useState(true);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const ready = signInReady(props.asks, values);
  const secretProblem = totpKeyProblem(values.totp ?? "");
  const inputs = useRef(new Map<SignInField | "totp", ComponentRef<typeof TextInput>>());
  // iOS offers to save a password into the person's own keychain when a sheet goes with one typed in it: the fields
  // are emptied on the native side first, and the sheet closes a moment after, whether it was sent or cancelled.
  const close = () => {
    generation.current++;
    setToken("");
    setPicker(undefined);
    for (const input of inputs.current.values()) input.clear();
    Keyboard.dismiss();
    setValues({});
    setShown(false);
    setSave(true);
    setProblem(undefined);
    setTimeout(props.onClose, CLEAR_MS);
  };
  const send = async (picked?: PickedSignIn) => {
    if ((!picked && !ready) || busy) return;
    haptics.tap();
    setBusy(true);
    setProblem(undefined);
    const out = picked ? { values: picked, save: false } : signInSend(props.asks, values, save, props.code);
    const why = await props.onSubmit(out.values, out.save);
    setBusy(false);
    if (why !== undefined) {
      haptics.warning();
      return setProblem(why);
    }
    haptics.success();
    close();
  };
  const actions = () => {
    const current = generation.current;
    return loginPicker({
      call: (tool, input, options) => session.call(tool, input, options?.timeoutMs),
      domain: props.domain,
      asksCode: props.asks.includes("otp"),
      connect: async (value) => {
        const boxes = boxesOf(session.state.machines);
        return boxes.length > 0 && (await session.call("onepassword_set", { sealed: sealEach(value, boxes, getRandomBytes) })).ok;
      },
      update: (next) => {
        if (current !== generation.current) return;
        Keyboard.dismiss();
        setProblem(undefined);
        setToken("");
        setPicker(next);
      },
      submit: (picked) => {
        if (current === generation.current) void send(picked);
      },
    });
  };
  const field = (f: SignInField, i: number) => {
    // iOS offers a strong password, or the person's own saved one, for a username beside a secure field, and to save
    // what was typed: a one-time code's content type on both stops it, so nothing but what they type goes in and
    // nothing is kept outside fleetd's vault.
    const common: TextInputProps & { ref: (r: ComponentRef<typeof TextInput> | null) => void } = {
      ref: (r) => {
        if (r === null) inputs.current.delete(f);
        else inputs.current.set(f, r);
      },
      value: values[f] ?? "",
      onChangeText: (v) => setValues((was) => ({ ...was, [f]: v })),
      placeholder: WORDS[f],
      placeholderTextColor: t.tertiary,
      autoCapitalize: "none",
      autoCorrect: false,
      spellCheck: false,
      autoFocus: i === 0 && !busy,
      editable: !busy,
      selectionColor: t.accent,
      accessibilityLabel: WORDS[f],
      returnKeyType: i === props.asks.length - 1 ? "go" : "next",
      onSubmitEditing: i === props.asks.length - 1 ? () => void send() : undefined,
      style: [type.body, styles.input, { color: t.label }],
    };
    return (
      <View key={f} style={styles.field}>
        {f === "otp" ? (
          <TextInput {...common} keyboardType="number-pad" textContentType="oneTimeCode" autoComplete="one-time-code" />
        ) : f === "password" ? (
          <>
            <TextInput {...common} secureTextEntry={!shown} textContentType="oneTimeCode" autoComplete="off" />
            <Pressable accessibilityRole="button" accessibilityLabel={shown ? "Hide password" : "Show password"} hitSlop={10} onPress={() => setShown((s) => !s)}>
              <Icon name={shown ? "hidden" : "eye"} size={19} color={t.secondary} />
            </Pressable>
          </>
        ) : (
          <TextInput {...common} keyboardType="email-address" textContentType="oneTimeCode" autoComplete="off" />
        )}
      </View>
    );
  };
  return (
    <Modal visible={props.visible} animationType="slide" presentationStyle="formSheet" onRequestClose={close} onDismiss={props.onDismissed}>
      <SheetRoom style={{ flex: 1, backgroundColor: t.grouped }}>
        <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled" onAccessibilityEscape={close}>
          <View style={styles.head}>
            <Text style={[type.title3, { color: t.label }]}>{props.title}</Text>
            <Text style={[type.subhead, { color: t.secondary }]}>
              {props.domain}, {props.why}
            </Text>
          </View>
          {picker ? (
            <>
              {picker.step === "choose" ? (
                <ListSection header="1Password" footer={picker.items.length ? PICK_NOTE : `No logins found for ${props.domain}.`}>
                  {picker.items.map((item) => <ListRow key={item.ref} title={item.title} detail={item.vault} icon="credential" onPress={() => void actions().pick(item.ref)} />)}
                </ListSection>
              ) : picker.step === "connect" ? (
                <>
                  <ListSection header="Connect 1Password" footer={CONNECT_NOTE}>
                    <View style={styles.field}>
                      <TextInput value={token} onChangeText={setToken} placeholder="Service account token (ops_…)" accessibilityLabel="Service account token" placeholderTextColor={t.tertiary} secureTextEntry autoCapitalize="none" autoCorrect={false} autoComplete="off" textContentType="oneTimeCode" style={[type.body, styles.input, { color: t.label }]} />
                    </View>
                  </ListSection>
                  {picker.problem ? <Text style={[type.footnote, styles.problem, { color: t.danger }]}>{picker.problem}</Text> : null}
                  <View style={styles.actions}>
                    <Button label="Connect 1Password" disabled={!token.trim()} onPress={() => void actions().connect(token)} />
                    <Button label="1Password service accounts" kind="plain" onPress={() => void Linking.openURL(SERVICE_ACCOUNTS)} />
                  </View>
                </>
              ) : picker.step === "code" ? (
                <>
                  <ListSection header={picker.title}>{field("otp", 0)}</ListSection>
                  <View style={styles.actions}>
                    <Button label="Submit" disabled={!values.otp?.trim() || busy} onPress={() => void send({ onePasswordItemId: picker.itemId, otp: values.otp ?? "" })} />
                  </View>
                </>
              ) : picker.step === "failed" ? (
                <Text style={[type.body, styles.problem, { color: t.danger }]}>{picker.problem}</Text>
              ) : <Button label={picker.step === "searching" ? "Searching 1Password…" : picker.step === "connecting" ? "Connecting…" : "Importing…"} kind="plain" busy onPress={() => undefined} />}
              <Button label="Enter by hand" kind="plain" disabled={busy || picker.step === "importing" || picker.step === "connecting"} onPress={() => { generation.current++; setToken(""); setPicker(undefined); }} />
            </>
          ) : (
            <>
              {props.code ? null : <View style={styles.pick}><Button label="Pick from 1Password" icon="credential" kind="tinted" disabled={busy} onPress={() => void actions().search()} /></View>}
              <ListSection footer="The agent never sees what you type.">{props.asks.map(field)}</ListSection>
              {props.asks.includes("otp") ? <ListSection
                header="Authenticator secret (optional)"
                footer={
                  secretProblem ??
                  (props.code
                    ? "The setup key or otpauth:// link from the site's two-factor settings, instead of the code: saved to Vault with this site's login, so fleetd fills codes itself."
                    : "The setup key or otpauth:// link from the site's two-factor settings: saved with the login, so fleetd fills codes itself.")
                }
              >
                <View style={styles.field}>
                  <TextInput
                    ref={(r) => {
                      if (r === null) inputs.current.delete("totp");
                      else inputs.current.set("totp", r);
                    }}
                    value={values.totp ?? ""}
                    onChangeText={(v) => setValues((was) => ({ ...was, totp: v }))}
                    placeholder="Setup key or otpauth:// link"
                    placeholderTextColor={t.tertiary}
                    autoCapitalize="none"
                    autoCorrect={false}
                    spellCheck={false}
                    editable={!busy}
                    selectionColor={t.accent}
                    accessibilityLabel="Authenticator secret"
                    secureTextEntry
                    textContentType="oneTimeCode"
                    autoComplete="off"
                    style={[type.body, styles.input, { color: t.label }]}
                  />
                </View>
              </ListSection> : null}
              {props.code ? null : (
                <ListSection>
                  <View style={styles.field}>
                    <Text style={[type.body, styles.grow, { color: t.label }]}>Securely save to Vault</Text>
                    <Switch value={save} onValueChange={setSave} disabled={busy} accessibilityLabel="Securely save to Vault" />
                  </View>
                </ListSection>
              )}
            </>
          )}
          {problem === undefined ? null : (
            <Text style={[type.footnote, styles.problem, { color: t.danger }]} accessibilityRole="alert">
              {problem}
            </Text>
          )}
          <View style={styles.actions}>
            {picker ? null : <Button label="Submit" size="large" disabled={!ready || busy} busy={busy} onPress={() => void send()} />}
            <Button label="Cancel" kind="plain" size="large" disabled={busy} onPress={close} />
          </View>
        </ScrollView>
      </SheetRoom>
    </Modal>
  );
}

const styles = StyleSheet.create({
  cards: { paddingHorizontal: space.md, paddingTop: space.sm },
  card: { flexDirection: "row", alignItems: "center", gap: space.md, borderRadius: shape.card, borderCurve: "continuous", padding: space.md },
  tile: { width: 40, height: 40, borderRadius: shape.mark, borderCurve: "continuous", alignItems: "center", justifyContent: "center" },
  grow: { flex: 1, gap: 2 },
  strong: { fontWeight: "600", flexShrink: 1 },
  button: { minHeight: 34, borderRadius: 34 / 2, paddingHorizontal: 14, justifyContent: "center" },
  dismiss: { alignSelf: "flex-end", paddingHorizontal: space.md, paddingVertical: space.sm },
  pressed: { opacity: PRESSED_OPACITY },
  outcome: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 5, marginVertical: space.sm, paddingHorizontal: space.xl },
  outcomeText: { flexShrink: 1 },
  body: { paddingTop: space.xl, paddingBottom: space.xxl },
  head: { gap: space.xs, paddingHorizontal: space.xl, marginBottom: space.sm },
  field: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: shape.row, paddingHorizontal: space.lg },
  input: { flex: 1, paddingVertical: 11 },
  problem: { marginHorizontal: space.xl, marginTop: space.sm },
  actions: { gap: space.sm, marginHorizontal: space.lg, marginTop: space.xl },
  pick: { marginHorizontal: space.lg, marginTop: space.sm },
});
