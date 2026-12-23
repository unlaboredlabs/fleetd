// Google's sign-in on one machine, as the desktop's (settings/GoogleSignIn.tsx): Sign In with Google asks the machine
// (machine_antigravity_login), which says the plan it is signed in on, or starts Antigravity's own sign-in (installing
// it first where there is none) and answers the Google page, which opens; the person pastes the code it shows, and only
// that code passes through the hub, once. Used on Google's page (the first run's), for each machine, and on Lead Model while its
// lead runs on Google and Google isn't connected.
import { useEffect, useState } from "react";
import { Linking, StyleSheet, TextInput, View } from "react-native";
import { RUNNER_ID, signInWait, WHY_COMPUTER } from "../desktop";
import { useHubSelect, useSession } from "../hubContext";
import { shape, space, type, useTheme } from "../theme";
import { haptics } from "../ui/haptics";
import { ListRow, ListSection } from "../ui/List";
import { errorWords, Problem } from "./manage/parts";

/** A first sign-in may install Antigravity on a machine of the team's own first: the hub waits 10 minutes, and this a
 * little longer, so the hub's reason shows. */
export const AGY_SIGN_IN_WAIT_MS = 610_000;
/** fleetd's computers give up on a sign-in's start after 2 minutes (as the desktop's SIGN_IN_WAIT_MS). */
export const RUNNER_SIGN_IN_WAIT_MS = 130_000;
/** Finishing with the code: the hub waits 90 s for the machine (fleetd's computers type it into a computer of
 * their own first), as the desktop's MACHINE_WAIT_MS does. */
const CODE_WAIT_MS = 100_000;
/** How often the wait's words and bar move. */
const TICK_MS = 250;

/** The wait for Google's page, from when `waiting` began (desktop's shared/signInWait): its stage and bar. */
function useWait(waiting: boolean, computer: boolean) {
  // When it began and the clock's last tick: both from the timer, so the render reads no clock of its own.
  const [clock, setClock] = useState<{ since: number; now: number } | undefined>(undefined);
  useEffect(() => {
    if (!waiting) return;
    const began = Date.now();
    const timer = setInterval(() => setClock({ since: began, now: Date.now() }), TICK_MS);
    return () => {
      clearInterval(timer);
      setClock(undefined);
    };
  }, [waiting]);
  return waiting ? signInWait(clock === undefined ? 0 : clock.now - clock.since, "Google", computer ? "computer" : "machine") : undefined;
}

type Step = { step: "idle" } | { step: "starting" } | { step: "url"; url: string } | { step: "finishing"; url: string } | { step: "signed"; plan: string };

/** One machine's sign-in, under its name: Signed In with the plan once it is (`signedIn`, as antigravity_status says). */
export function GoogleSignIn({ machineId, name, signedIn, onSigned }: { machineId: string; name: string; signedIn?: string | undefined; onSigned?: () => void }) {
  const t = useTheme();
  const session = useSession();
  const isRunner = useHubSelect((s) => s.machines.some((m) => m.machineId === machineId && m.runner === true)) ?? false;
  const [now, setStep] = useState<Step>({ step: "idle" });
  const [code, setCode] = useState("");
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const step: Step = now.step === "idle" && signedIn !== undefined && problem === undefined ? { step: "signed", plan: signedIn } : now;
  // fleetd's computers start a computer for each sign-in, which takes a moment: the runner, as the desktop tells it.
  const computer = machineId === RUNNER_ID || isRunner;
  const wait = useWait(step.step === "starting", computer);

  const start = async () => {
    haptics.select();
    setProblem(undefined);
    setCode("");
    setStep({ step: "starting" });
    const out = await session.call("machine_antigravity_login", { machineId }, computer ? RUNNER_SIGN_IN_WAIT_MS : AGY_SIGN_IN_WAIT_MS);
    if (!out.ok) {
      haptics.warning();
      setStep({ step: "idle" });
      return setProblem(out.error.code === "timeout" ? "Not signed in: Google's sign-in link didn't come in time." : `Not signed in: ${errorWords(out.error)}`);
    }
    if (out.output.signedIn !== undefined) {
      setStep({ step: "signed", plan: out.output.signedIn });
      return onSigned?.();
    }
    if (out.output.loginUrl === undefined) return setStep({ step: "idle" });
    setStep({ step: "url", url: out.output.loginUrl });
    void Linking.openURL(out.output.loginUrl);
  };
  const finish = async (url: string) => {
    if (code.trim() === "") return;
    setProblem(undefined);
    setStep({ step: "finishing", url });
    const out = await session.call("machine_antigravity_login", { machineId, code: code.trim() }, CODE_WAIT_MS);
    if (!out.ok) {
      haptics.warning();
      // A used or wrong code is spent: the sign-in has ended, so it starts again.
      setStep({ step: "idle" });
      return setProblem(`Not signed in: ${errorWords(out.error)}`);
    }
    haptics.success();
    setCode("");
    setStep({ step: "signed", plan: out.output.signedIn ?? "Google" });
    onSigned?.();
  };

  return (
    <>
      <ListSection header={name}>
        {step.step === "signed" ? (
          <ListRow title="Google" value={`Signed in with ${step.plan}`} />
        ) : step.step === "url" || step.step === "finishing" ? (
          <>
            <ListRow title="Open Google Sign-In" onPress={() => void Linking.openURL(step.url)} />
            <View style={styles.field}>
              <TextInput
                value={code}
                onChangeText={setCode}
                placeholder="The code the page shows"
                placeholderTextColor={t.tertiary}
                textContentType="oneTimeCode"
                autoCapitalize="none"
                autoCorrect={false}
                spellCheck={false}
                editable={step.step === "url"}
                accessibilityLabel="The code the page shows"
                selectionColor={t.accent}
                style={[type.body, styles.input, { color: t.label }]}
              />
            </View>
            <ListRow
              title={step.step === "finishing" ? "Signing In…" : "Sign In"}
              {...(step.step === "url" && code.trim() !== "" ? { onPress: () => void finish(step.url) } : {})}
              chevron={false}
            />
          </>
        ) : (
          wait !== undefined ? (
            // Words while it starts, never a dead row: the machine may start a computer or install Antigravity first.
            <>
              <ListRow title={wait.label} {...(computer ? { detail: WHY_COMPUTER } : {})} chevron={false} />
              <View style={styles.barRow} accessibilityRole="progressbar" accessibilityLabel={wait.label} accessibilityValue={{ min: 0, max: 100, now: Math.round(wait.fraction * 100) }}>
                <View style={[styles.bar, { backgroundColor: t.fill }]}>
                  <View style={[styles.barFill, { width: `${String(Math.round(wait.fraction * 100))}%`, backgroundColor: t.label }]} />
                </View>
              </View>
            </>
          ) : (
            <ListRow title={problem === undefined ? "Sign In with Google" : "Try Again"} tint={t.accent} onPress={() => void start()} chevron={false} />
          )
        )}
      </ListSection>
      <Problem text={problem} />
    </>
  );
}

const styles = StyleSheet.create({
  field: { flexDirection: "row", alignItems: "center", minHeight: shape.row, paddingHorizontal: space.lg },
  input: { flex: 1, paddingVertical: 11 },
  barRow: { paddingHorizontal: space.lg, paddingBottom: space.md },
  bar: { height: 4, borderRadius: shape.bar, overflow: "hidden" },
  barFill: { height: "100%" },
});
