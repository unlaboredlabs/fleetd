// What a chat asks the person to type. A secret or one field of a site (SecretCard): typed on the card, masked, sealed on
// the phone and gone from it once sent. A sign-in form (request_sign_in): a card naming the site, and the native sheet it opens with the email or
// username, the password with a show toggle (or the code the site sent), "Securely save to Vault" on by default, and
// Submit, and an optional authenticator secret (the site's setup key or otpauth:// link): saved with the login, fleetd
// makes the site's codes itself; in a code's form it stands in for the code. What is typed is sealed on the phone to the workspace's own key and goes with secret_submit; the workspace
// fills it into the agent's page and, saved, keeps the login in the team vault for that site. It never enters the chat.
// Dismiss ends it for good with nothing filled (sign_in_dismiss), and the agent that asked carries on without it.
import { getRandomBytes } from "expo-crypto";
import { type ComponentRef, useEffect, useRef, useState } from "react";
import { Alert, Keyboard, Linking, Modal, Platform, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View, type TextInputProps } from "react-native";
import { boxesOf, sealEach, sealKey } from "../claude";
import { codeOnly, CONNECT_NOTE, PICK_NOTE, SERVICE_ACCOUNTS, loginPicker, type PickedSignIn, type SecretRequestItem, type SignInDraft, type SignInField, type SignInPicker, signInAsks, signInReady, signInSend, unquoted } from "../desktop";
import { shallowEqual, useHubSelect, useSession } from "../hubContext";
import { shape, space, type, useTheme } from "../theme";
import { Button } from "../ui/Button";
import type { Pictured } from "../ui/Avatar";
import { Exact } from "../ui/Exact";
import { haptics } from "../ui/haptics";
import { Address, Answers, AskHead, AskSheet, Fact, Name, Quote, Said, styles as ask } from "./AskSheet";
import { Icon } from "../ui/Icon";
import { PRESSED_OPACITY } from "../ui/motion";
import { ListRow, ListSection } from "../ui/List";
import { SheetRoom } from "../ui/StripRoom";
import { useTypedCard } from "../ui/typing";
import { errorWords } from "./manage/parts";
import { halfTyped, SIGN_IN_NOT_TAKEN, signInOutcome, skipShown, withdrawnOutcome } from "./signInModel";
import { totpKeyProblem } from "./vault/totp";
import { sealToHub } from "./vault/api";

/** How long the emptied fields stay before the sheet closes, so iOS sees them empty. */
const CLEAR_MS = 150;

const WORDS: Record<SignInField, string> = { username: "Email or username", password: "Password", otp: "Code" };

/** Who asks, for the card's first line. */
interface Asker {
  readonly who: string;
  readonly picture?: Pictured | undefined;
  readonly at: string;
}

/** Dots for a value that was given, always as many. */
const GIVEN = "••••••••••••";

export function SignInCard({ item, who, picture, at }: { item: SecretRequestItem } & Asker) {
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
  return (
    <View style={ask.ask}>
      <AskHead who={who} picture={picture} at={at}>
        {code ? <>needs the code <Quote text={input.site.name} /> sent you</> : <>needs you to sign in to <Quote text={input.site.name} /></>}
      </AskHead>
      <AskSheet quiet={settled !== undefined} bar={<Address domain={input.site.domain} />}>
        <Said text={input.why} />
        {settled === undefined && sealTo === undefined ? <Fact>Update fleetd on the workspace's machine to fill this in here.</Fact> : null}
      </AskSheet>
      <Answers said={settled} requestId={item.requestId}>
        <Button label="Dismiss" kind="tinted" size="large" grow busy={dismissing} onPress={() => void dismiss()} />
        <Button label={code ? "Enter code" : "Sign in"} size="large" grow disabled={sealTo === undefined || dismissing} onPress={openForm} />
      </Answers>
      <SignInSheet visible={open} settled={settled !== undefined} title={`${code ? "Code for" : "Sign in to"} “${unquoted(input.site.name)}”`} domain={input.site.domain} why={input.why} asks={signInAsks(signIn.fields)} code={code} onClose={() => setOpen(false)} onDismissed={() => filled.current !== undefined && setDone(filled.current)} onSubmit={submit} />
    </View>
  );
}

/**
 * A secret an agent needs, or one field of a site's (request_secure_input). What is typed is sealed here to the
 * workspace's own key (or its machine's, where the request names none) and goes with secret_submit; the field is emptied
 * once it is sent, skipped or withdrawn. Left half typed, it is there again when the chat is.
 */
export function SecretCard({ item, who, picture, at }: { item: SecretRequestItem } & Asker) {
  const t = useTheme();
  const session = useSession();
  const input = item.secureInput;
  const open = useHubSelect((s) => item.state === "open" && (s.requests === undefined || s.requests.some((r) => r.requestId === item.requestId)));
  const skips = useHubSelect((s) => skipShown(s.hub));
  const typed = useTypedCard();
  const kept = halfTyped(session);
  const [value, show] = useState(() => kept.get(item.requestId) ?? "");
  const setValue = (v: string) => {
    if (v === "") kept.delete(item.requestId);
    else kept.set(item.requestId, v);
    show(v);
  };
  const [busy, setBusy] = useState<"save" | "skip">();
  const [done, setDone] = useState<string>();
  const settled = done ?? (item.state === "stored" ? (input === undefined ? "Saved" : "Filled in") : (withdrawnOutcome(item.state, item.by, "Skipped") ?? (open === true ? undefined : "Answered")));
  // Answered here or elsewhere, or withdrawn: what was typed goes.
  const over = settled !== undefined;
  useEffect(() => {
    if (over) setValue("");
  }, [over]);
  const sealTo = useHubSelect((s) => sealKey(item, s.machines));
  const machineId = /^\w+:([^:]+):/u.exec(item.sink)?.[1];
  const machine = useHubSelect((s) => s.machines.find((m) => m.machineId === machineId)?.name);
  const send = async () => {
    const sealed = sealTo === undefined ? undefined : sealEach(value, [{ machineId: "workspace", boxPubKey: sealTo }], getRandomBytes)[0]?.sealed;
    if (sealed === undefined || value === "" || busy !== undefined) return;
    haptics.tap();
    setBusy("save");
    const r = await session.call("secret_submit", { requestId: item.requestId, sealed });
    setBusy(undefined);
    if (!r.ok) {
      haptics.warning();
      Alert.alert("It wasn't saved", errorWords(r.error));
      return;
    }
    setValue("");
    haptics.success();
    setDone(input === undefined ? "Saved" : "Filled in");
  };
  const skip = async () => {
    if (busy !== undefined) return;
    haptics.tap();
    setBusy("skip");
    const r = await session.call("sign_in_dismiss", { requestId: item.requestId });
    setBusy(undefined);
    if (!r.ok) {
      haptics.warning();
      Alert.alert("It wasn't skipped", errorWords(r.error));
      return;
    }
    setValue("");
    setDone("Skipped");
  };
  const path = /^(?:env|file):[^:]+:(\/.*)$/u.exec(item.sink)?.[1];
  return (
    <View ref={typed.card} style={ask.ask}>
      <AskHead who={who} picture={picture} at={at}>
        {input === undefined ? <>needs a secret{machine === undefined ? null : <> on <Name text={machine} /></>}</> : <>needs your <Quote text={input.label} /> for <Quote text={input.site.name} /></>}
      </AskHead>
      <AskSheet
        quiet={settled !== undefined}
        bar={input === undefined ? undefined : <Address domain={input.site.domain} />}
        foot={
          <View style={[styles.foot, { backgroundColor: t.fillQuiet }]}>
            {input !== undefined || item.sink.startsWith("order:") ? null : (
              <Text style={[ask.mono, { color: t.secondary }]}>
                <Exact text={path ?? item.name} ltr />
              </Text>
            )}
            {sealTo === undefined ? (
              <Fact>Enter it in the desktop app</Fact>
            ) : (
              <View style={styles.entry}>
                {input !== undefined || item.envName === undefined ? null : (
                  <Text style={[ask.mono, { color: t.label }]}>
                    <Exact text={`${item.envName}=`} ltr />
                  </Text>
                )}
                <TextInput
                  {...typed.input}
                  style={[type.body, styles.secret, { color: t.label }]}
                  value={over ? "" : value}
                  onChangeText={setValue}
                  editable={!over && busy === undefined}
                  placeholder={!over ? (input === undefined ? "Paste it here" : "Type it here") : item.state === "stored" || (done !== undefined && done !== "Skipped") ? GIVEN : ""}
                  placeholderTextColor={t.secondary}
                  accessibilityLabel={input === undefined ? "Secret value" : input.label}
                  secureTextEntry
                  autoCapitalize="none"
                  autoCorrect={false}
                  spellCheck={false}
                  autoComplete="off"
                  textContentType="oneTimeCode"
                  returnKeyType="done"
                  onSubmitEditing={() => void send()}
                />
              </View>
            )}
          </View>
        }
      >
        <Said text={input?.why ?? item.text} />
      </AskSheet>
      <Answers said={settled} requestId={item.requestId}>
        {skips ? <Button label="Skip" kind="tinted" size="large" grow busy={busy === "skip"} disabled={busy !== undefined} onPress={() => void skip()} /> : null}
        <Button label={input === undefined ? "Save secret" : "Fill it in"} size="large" grow busy={busy === "save"} disabled={value === "" || busy !== undefined} onPress={() => void send()} />
      </Answers>
    </View>
  );
}

/** The form, as an iOS sheet: the fields, the vault switch, Submit. Closed, what was typed goes with it. */
function SignInSheet(props: {
  visible: boolean;
  /** Answered or withdrawn elsewhere: it closes, and what was typed goes. */
  settled: boolean;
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
  const secretProblem = totpKeyProblem(values.totp ?? "");
  const ready = signInReady(props.asks, values, secretProblem);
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
  useEffect(() => {
    if (props.settled && props.visible && !busy) close();
  }, [props.settled, props.visible, busy]);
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
            <AskSheet cell bar={<Address domain={props.domain} />}>
              <Said text={props.why} />
            </AskSheet>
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
                    ? "Instead of a code. fleetd then fills the codes itself."
                    : "fleetd then fills the codes itself.")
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
                    <Switch style={styles.toggle} value={save} onValueChange={setSave} disabled={busy} accessibilityLabel="Securely save to Vault" />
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
  foot: { paddingHorizontal: space.lg, paddingVertical: 10, gap: 2 },
  entry: { flexDirection: "row", alignItems: "center", gap: 4 },
  secret: { flex: 1, height: 40, padding: 0, textAlign: "left" },
  grow: { flex: 1, gap: 2 },
  strong: { fontWeight: "600", flexShrink: 1 },
  pressed: { opacity: PRESSED_OPACITY },
  body: { paddingTop: space.xl, paddingBottom: space.xxl },
  head: { gap: space.md, paddingHorizontal: space.lg, marginBottom: space.sm },
  field: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: shape.row, paddingHorizontal: space.lg },
  input: { flex: 1, paddingVertical: 11, paddingHorizontal: 0 },
  toggle: { alignSelf: "center" },
  problem: { marginHorizontal: space.xl, marginTop: space.sm },
  actions: { gap: space.sm, marginHorizontal: space.lg, marginTop: space.xl },
  pick: { marginHorizontal: space.lg, marginTop: space.sm },
});
