// One approval in its chat: what the bot wants to do and to what as a sheet (AskSheet.tsx, or GoogleAsk.tsx for a call
// through Google), what a yes leads to in fleetd's words, and its two answers. The exact command, or the whole input of
// a tool, is one tap away on a page of its own, which answers nothing. A character that hides or reorders text shows as
// its mark (⟨U+202E⟩), each field isolated, under a line saying so. Answered while it is on screen it stays as it was,
// how it went in its answers' place; later one line says so (ApprovalOutcomeLine). A press taps; the success buzz waits
// for the hub's yes.
import { useNavigation, type NavigationProp } from "@react-navigation/native";
import { Fragment, type ReactNode, useEffect, useRef } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useHubSelect, type ChatInfoProps, type RootParams } from "../hubContext";
import { listTime } from "../chatView";
import { answerWords, blockedWords, type CommandApprovalItem, confirmStep, HIDDEN_WARNING, type HubError, type HumanRequest, unquoted } from "../desktop";
import { answerProblem, approvalOutcome, approvalView, fieldCopy, moreWords, type ApprovalField } from "../lists";
import { mono, shape, space, type, useTheme } from "../theme";
import { useAnnounce, useAnnounceChange } from "../ui/announce";
import type { Pictured } from "../ui/Avatar";
import { Button } from "../ui/Button";
import { Exact, useCopy } from "../ui/Exact";
import { haptics } from "../ui/haptics";
import { Icon, type IconName } from "../ui/Icon";
import { Answers, AskHead, AskSheet, CallSheet, Fact, Mono, More, Name, Quote, Said, styles as ask, Title, WithCode, type Sign } from "./AskSheet";
import { GoogleAskHead, GoogleAskSheet } from "./GoogleAsk";
import { useNow } from "./time";

const money = (t: { readonly amount: string; readonly currency: string }): string => {
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency: t.currency }).format(Number(t.amount));
  } catch {
    return `${t.amount} ${t.currency}`;
  }
};

const described = (input: unknown): string | undefined => {
  const text = typeof input === "object" && input !== null ? (input as Record<string, unknown>)["description"] : undefined;
  return typeof text === "string" && text.trim() !== "" ? text : undefined;
};

const machineOf = ({ taskGated: linked, projectRef }: HumanRequest): string =>
  linked === undefined || linked.machineName === linked.machineId ? (linked?.machineId ?? projectRef.machineId) : `${linked.machineName} (${linked.machineId})`;

/** How a command runs: where, and with which secrets under which names. */
function Runs({ request: r }: { request: HumanRequest }) {
  const cwd = (r.taskGated ?? r.gated)?.cwd;
  return (
    <>
      {cwd === undefined ? "Runs" : <>Runs in <Mono text={cwd} /></>}
      {r.gated?.secretEnv?.map((e, i) => (
        <Fragment key={e.name}>
          {i === 0 ? " with the secret " : " and "}
          <Mono text={e.secretKey === "vault.env" && e.envName !== undefined ? e.envName : e.secretKey} /> as <Mono text={e.name} />
        </Fragment>
      ))}
    </>
  );
}

/** What a request is about, for its card: its sentence after the bot's name, what a yes leads to, and its sheet. */
const about = (r: HumanRequest): { readonly wants: ReactNode; readonly sign?: Sign; readonly sheet: ReactNode; readonly yes?: string; readonly no?: string } => {
  const gated = r.taskGated ?? r.gated;
  const on = <> on <Name text={machineOf(r)} /></>;
  if (gated !== undefined) {
    return {
      wants: <>wants to run a command{on}</>,
      sign: gated.class === "irreversible" ? "undo" : gated.class === "money" ? "money" : "secret",
      sheet: (
        <>
          <Said text={gated.reason} />
          {gated.cwd === undefined && r.gated?.secretEnv === undefined ? null : <Fact><Runs request={r} /></Fact>}
        </>
      ),
    };
  }
  const { permission, purchase } = r;
  const preview = permission?.preview;
  if (preview?.action === "confirm") {
    const step = confirmStep(preview);
    return {
      wants: <>wants to click a button on <Quote text={step.site} /></>,
      sign: "click",
      sheet: (
        <>
          <Title>“<Exact text={unquoted(step.button)} />”</Title>
          {step.does.trim() === "" ? null : <Fact>“<WithCode text={unquoted(step.does.trim())} />”</Fact>}
        </>
      ),
      ...answerWords(preview.action),
    };
  }
  if (preview !== undefined) {
    const signs = { send: "send", write: "write", delete: "undo", share: "access", spend: "money" } as const;
    return {
      wants: <>wants to use <Mono text={preview.tool} /> {preview.account === undefined ? "on" : "as"} <Name text={preview.account ?? preview.server} /></>,
      sign: signs[preview.action],
      sheet: <CallSheet input={preview.input} />,
      ...answerWords(preview.action),
    };
  }
  if (purchase !== undefined) {
    const total = money(purchase.total);
    return {
      wants: <>wants to pay <Quote text={purchase.shop.name} /> on <Name text={purchase.shop.domain} /></>,
      sign: "money",
      sheet: (
        <>
          <Title sum>{total}</Title>
          {purchase.items.map((one, i) => (
            <Fact key={i}>
              {one.quantity === undefined || one.quantity === 1 ? null : `${String(one.quantity)} × `}
              <Exact text={one.name} />
              {one.amount === undefined ? null : `, ${money({ amount: one.amount, currency: purchase.total.currency })}`}
            </Fact>
          ))}
          {purchase.card.label === undefined ? null : <Fact>Paid with <Exact text={purchase.card.label} /></Fact>}
        </>
      ),
      yes: `Pay ${total}`,
      no: "Don't pay",
    };
  }
  if (r.secureInput !== undefined)
    return {
      wants: <>wants to fill in your <Quote text={r.secureInput.label} /> on <Name text={r.secureInput.site.domain} /></>,
      sign: "secret",
      sheet: <><Said text={r.secureInput.why} /><Fact>Comes from 1Password and stays out of the chat</Fact></>,
    };
  if (permission === undefined) return { wants: "needs your OK", sheet: <Said text={r.text} /> };
  if (permission.site !== undefined)
    return { wants: <>wants to open a site{on}</>, sign: "site", sheet: <><Title code><Exact text={permission.site} ltr /></Title><Fact>If you allow it, it can open this site from now on</Fact></>, yes: "Allow this site", no: "Not now" };
  const command = permission.toolName === "Bash";
  const why = command ? described(permission.input) : undefined;
  return {
    wants: command ? <>wants to run a command{on}</> : <>wants to use <Mono text={permission.toolName} />{on}</>,
    sign: command ? "once" : "write",
    sheet: why !== undefined ? <Said text={why} /> : command ? <Title>It didn't say what this does</Title> : <Title code><Exact text={permission.summary} ltr /></Title>,
  };
};

export function ApprovalCard({
  request,
  projectTitle,
  picture,
  answering,
  error,
  outcome,
  onAnswer,
}: {
  request: HumanRequest;
  projectTitle: string | undefined;
  picture?: Pictured | undefined;
  answering: boolean;
  error: HubError | undefined;
  /** How it went, once it was answered while its card was on screen. */
  outcome?: string | undefined;
  /** Whether the hub took it. */
  onAnswer: (decision: "approve" | "deny") => Promise<boolean>;
}) {
  const now = useNow();
  const navigation = useNavigation<NavigationProp<RootParams>>();
  const view = approvalView(request, projectTitle);
  const google = view.ask;
  const checker = request.permission?.checker;
  const blocked = checker?.verdict === "block";
  const what = google === undefined ? about(request) : undefined;
  // Why it is open again: approved before, and it didn't run, or may have.
  const again = request.state === "open" ? request.evidence?.split("\n", 1)[0] || undefined : undefined;
  const words = blocked ? blockedWords : (google ?? { yes: what?.yes ?? (again === undefined ? "Approve" : "Approve again"), no: what?.no ?? "Deny" });
  const at = listTime(request.createdAt, now);
  // What went wrong and what to do: "Not connected to the workspace. Wait for the connection to come back."
  const failed = error === undefined ? undefined : `${error.message} ${error.fix ?? ""}`.trim();
  useAnnounce(failed);
  // A purchase, and a request that says nothing more, have nothing behind them, and so no line to say it on.
  const opens = google !== undefined || request.gated !== undefined || request.taskGated !== undefined || request.permission !== undefined;
  const pressed = useRef(false);
  useEffect(() => {
    const problem = opens || !pressed.current ? undefined : answerProblem(error);
    if (problem !== undefined) Alert.alert(problem.title, problem.text);
  }, [error]);
  const answer = (decision: "approve" | "deny") => {
    pressed.current = true;
    haptics.tap();
    void onAnswer(decision).then((ok) => {
      if (!ok) haptics.warning();
      else if (decision === "approve") haptics.success();
      else haptics.firm();
    });
  };
  const checked = checker === undefined ? null : <Fact {...(blocked && outcome === undefined ? { tone: "danger" as const } : {})}>{`${blocked ? "The safety check refused it" : "The safety check asks you"}: ${checker.reason}`}</Fact>;
  const reopened = again === undefined ? null : <Fact tone="warning">{`${again.charAt(0).toUpperCase()}${again.slice(1)}`}</Fact>;
  const warning = view.hidden ? <Warning icon="hidden">{HIDDEN_WARNING}</Warning> : null;
  return (
    <View style={ask.ask}>
      {google !== undefined ? (
        <>
          <GoogleAskHead ask={google} who={view.who} picture={picture} at={at} />
          {warning}
          {checked}
          {reopened}
          <GoogleAskSheet key={request.requestId} ask={google} />
        </>
      ) : (
        <>
          <AskHead who={view.who} picture={picture} at={at}>
            {what?.wants}
          </AskHead>
          {warning}
          <AskSheet sign={blocked ? "blocked" : what?.sign} quiet={outcome !== undefined}>
            {what?.sheet}
            {checked}
            {reopened}
          </AskSheet>
        </>
      )}
      {!opens ? null : (
        <More words={moreWords(request, false)} failed={failed} onPress={() => navigation.navigate("ChatInfo", { screen: "ApprovalDetails", params: { requestId: request.requestId } })} />
      )}
      <Answers said={outcome} requestId={request.requestId}>
        <Button label={words.no} kind="tinted" size="large" grow disabled={answering} onPress={() => answer("deny")} />
        <Button label={words.yes} size="large" grow destructive={blocked} busy={answering} onPress={() => answer("approve")} />
      </Answers>
    </View>
  );
}

function Warning({ icon, children }: { icon: IconName; children: ReactNode }) {
  const t = useTheme();
  return (
    <View style={styles.risk}>
      <Icon name={icon} size={14} color={t.warning} weight="semibold" />
      <Text style={[type.footnote, styles.riskText, { color: t.warning }]}>{children}</Text>
    </View>
  );
}

/** All of it, exactly: a command as it is typed and what else its call holds, else the longest the request has. */
const wholeOf = (r: HumanRequest, fields: readonly ApprovalField[]): readonly ApprovalField[] => {
  const input = r.permission?.toolName === "Bash" && typeof r.permission.input === "object" && r.permission.input !== null ? (r.permission.input as Record<string, unknown>) : undefined;
  if (typeof input?.["command"] === "string") {
    const { command, description: _, ...rest } = input;
    const exact = { mono: true, lines: true } as const;
    return [{ label: "Command", value: command as string, ...exact }, ...(Object.keys(rest).length === 0 ? [] : [{ label: "Input", value: JSON.stringify(rest, null, 2), ...exact }])];
  }
  const whole = fields.filter((f) => f.mono === true && f.lines === true);
  return whole.length > 0 ? whole : fields.filter((f) => f.mono === true);
};

/** What is behind a card, exactly, on a page of its own: the command or all a call sends, and what fleetd knows of it. */
export function ApprovalDetails({ route }: ChatInfoProps<"ApprovalDetails">) {
  const theme = useTheme();
  const request = useHubSelect((state) => state.requests?.find((item) => item.requestId === route.params.requestId) ?? state.decided[route.params.requestId]);
  const view = request === undefined ? undefined : approvalView(request, undefined);
  const whole = request === undefined || view === undefined ? [] : wholeOf(request, view.fields);
  const command = request?.taskGated ?? request?.gated;
  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerStyle={styles.page}>
      {request === undefined || view === undefined ? <Text style={[type.body, { color: theme.secondary }]}>No longer awaiting approval</Text> : (
        <>
          {view.hidden ? <Warning icon="hidden">{HIDDEN_WARNING}</Warning> : null}
          {whole.map((field) => <Whole key={field.label} field={field} />)}
          {command === undefined ? null : <Fact><Runs request={request} />{`. Stops after ${String(Math.ceil(command.timeoutSec / 60))} min.`}</Fact>}
        </>
      )}
    </ScrollView>
  );
}

/** A text exactly as it goes, on a sheet, with Copy under it. */
function Whole({ field: f }: { field: ApprovalField }) {
  const t = useTheme();
  const { copied, copy } = useCopy(fieldCopy(f));
  return (
    <View style={styles.whole}>
      <Pressable style={[styles.sheet, { backgroundColor: t.cell }]} onLongPress={copy} delayLongPress={300}>
        <Text style={[styles.mono, { color: t.label }]}>
          <Value field={f} />
        </Text>
      </Pressable>
      <Button label={copied ? "Copied" : "Copy"} icon={copied ? "done" : "copy"} kind="plain" onPress={copy} />
    </View>
  );
}

/** An approval in its chat once its card is gone: "Approved by ada, 9:41 · Publish the new prices". VoiceOver hears it change while shown. */
export function ApprovalOutcomeLine({ item, decided }: { item: CommandApprovalItem; decided: HumanRequest | undefined }) {
  const t = useTheme();
  const now = useNow();
  const outcome = approvalOutcome(item, decided);
  const about = item.taskGated?.reason ?? item.gated?.reason ?? item.permission?.site ?? item.permission?.preview?.title;
  const text = `${outcome.text}${outcome.at === undefined ? "" : `, ${listTime(outcome.at, now)}`}${about === undefined ? "" : ` · ${about}`}`;
  useAnnounceChange(outcome.tone === "waiting" ? undefined : outcome.text, false);
  return (
    <View style={styles.outcome} accessible accessibilityLabel={text}>
      {outcome.tone === "failed" ? <Icon name="error" size={13} color={t.warning} /> : null}
      <Text style={[type.footnote, styles.outcomeText, { color: t.quiet }]} numberOfLines={1}>{text}</Text>
    </View>
  );
}

/**
 * One field: its label, then its value as drawn. The drawn text holds marks and isolates, so it isn't selectable; a
 * long press copies the exact text instead (fieldCopy), as the desktop's Copy does.
 */
export function Field({ field: f }: { field: ApprovalField }) {
  const t = useTheme();
  const { copied, copy } = useCopy(fieldCopy(f));
  return (
    <Pressable style={styles.field} onLongPress={copy} delayLongPress={300} accessibilityHint="Touch and hold to copy it exactly">
      <Text style={[type.footnote, { color: t.secondary }]}>{copied ? `${f.label}, Copied` : f.label}</Text>
      <Text style={[f.mono === true ? styles.mono : type.subhead, { color: t.label }]}>
        <Value field={f} />
      </Text>
    </Pressable>
  );
}

/**
 * A field's value, exactly: a command word by word, each its own left-to-right isolate so a right-to-left word can't
 * swap the order its neighbours read in; machine text left to right; the asker's words and a body as their own words
 * decide.
 */
function Value({ field: f }: { field: ApprovalField }) {
  if (f.words !== undefined) {
    return f.words.map((w, i) => (
      <Text key={i}>
        {i === 0 ? null : " "}
        <Exact text={w} lines={f.lines === true} ltr />
      </Text>
    ));
  }
  if (f.prose === true) return <WithCode text={f.value} />;
  return <Exact text={f.value} lines={f.lines === true} ltr={f.mono === true || f.lines !== true} />;
}

const styles = StyleSheet.create({
  risk: { flexDirection: "row", alignItems: "center", alignSelf: "flex-start", gap: 5 },
  riskText: { fontWeight: "600" },
  field: { gap: 2 },
  mono: { fontFamily: mono, fontSize: 14, lineHeight: 19 },
  page: { padding: space.lg, gap: space.lg },
  whole: { gap: space.xs, alignItems: "flex-start" },
  sheet: { alignSelf: "stretch", borderRadius: shape.card, borderCurve: "continuous", padding: space.lg },
  // Centered on one line; a longer one wraps beside its symbol, which stays on the first line.
  outcome: { flexDirection: "row", alignItems: "flex-start", justifyContent: "center", gap: 5, marginVertical: space.sm, paddingHorizontal: space.xl },
  outcomeText: { flexShrink: 1 },
});
