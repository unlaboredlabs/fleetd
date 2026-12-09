// A person's own plan on Settings › AI, signed in on its company's own page: Claude's (claude_signin), Google's or
// ChatGPT's (model_signin). Claude's token pasted from `claude setup-token` stays as the fallback in its row's menu.
// The sign-in stays on the workspace's machines; only the code the page shows (or the address ChatGPT's page ends on)
// passes through the hub, once. Each is a form under its company's row (Ai.tsx).
import { useEffect, useRef, useState } from "react";
import type { KnownModelProvider } from "../../../shared/contracts";
import type { SignInPlace } from "../../../shared/signInWait";
import { RUNNER_ID } from "../../../shared/providers";
import { useData, useHub } from "../../src/data/react";
import { CallError } from "../../src/data/queries";
import { Button, Field, InlineCode, SecretInput, Text } from "../../ui";
import { MACHINE_WAIT_MS } from "../admin/machines";
import { SETUP_TOKEN, TOKEN_PLACEHOLDER } from "./claudeModel";
import { Problem, useMachines, useSave, type Tried } from "./claudeParts";
import { SIGN_IN_WAIT_MS, SignInForm, signInFailed } from "./GoogleSignIn";
import { errorText, useHubCall, useRefetch } from "./hub";
import { SignInWaitBar, useSignInWait } from "./SignInWait";
import a from "./ai.module.css";
import s from "./settings.module.css";

/** What a plan's sign-in reads after it, beside the workspace's keys. */
export const PLAN_READS = ["model_accounts_get", "antigravity_status", "openai_status", "claude_accounts_get", "setup_list"] as const;

/** A plan signed in on its company's page: Claude's, Google's or ChatGPT's. */
export type PlanProvider = KnownModelProvider | "claude";

/** Whose sign-in page it is, and what the person pastes back when it isn't the code the page shows. */
const PAGES: Record<PlanProvider, { company: string; account: string; code?: { label: string; placeholder: string } }> = {
  claude: { company: "Claude", account: "the Claude account you want your work to use" },
  google: { company: "Google", account: "the Google account you want your work to use" },
  // ChatGPT's page sends the browser on to an address on the machine that started the sign-in, which doesn't load here:
  // that address, pasted, finishes it.
  openai: {
    company: "OpenAI",
    account: "the ChatGPT account you want your work to use",
    code: { label: "The address your browser ends on (it won't load)", placeholder: "http://localhost:1455/auth/callback?code=…" },
  },
};

type Step =
  | { readonly step: "starting" }
  | { readonly step: "url" | "finishing"; readonly url: string }
  | { readonly step: "failed"; readonly reason: string };

/**
 * A person's own Claude, Google or ChatGPT sign-in, started as it mounts (on `machineId`, else where the hub sends it),
 * under the company's row: the wait while a machine starts it, then the page to open and the code to paste. `onDone`
 * once it is signed in, or the person closes it. Claude's keeps waiting after a code it refused, for the right one;
 * when it can't start, `onToken` offers pasting a token instead.
 */
export function PlanSignIn({
  provider,
  machineId,
  onDone,
  onToken,
}: {
  provider: PlanProvider;
  machineId?: string | undefined;
  onDone: () => void;
  onToken?: (() => void) | undefined;
}) {
  const p = PAGES[provider];
  const team = useHub().cloud === true;
  const machines = useData((d) => d.machines);
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [sign, setSign] = useState<Step | undefined>(undefined);
  const [code, setCode] = useState("");
  // A code Claude refused: its sign-in still waits, so the form stays for the right one.
  const [refused, setRefused] = useState<string | null>(null);
  // A computer starts for the sign-in on fleetd's computers: asked of them, or, asked of no machine, on a cloud
  // workspace, whose hub may send it there. There OpenAI's link comes from the cloud's own server instead.
  const place: SignInPlace =
    machineId !== undefined ? (machineId === RUNNER_ID || machines[machineId]?.runner === true ? "computer" : "machine") : !team ? "machine" : provider === "openai" ? "server" : "computer";
  const wait = useSignInWait(sign?.step === "starting", p.company, place);
  const on = machineId === undefined ? {} : { machineId };
  const start = () => {
    setCode("");
    setRefused(null);
    setSign({ step: "starting" });
    (provider === "claude"
      ? hubCall("claude_signin", on, { timeoutMs: SIGN_IN_WAIT_MS })
      : hubCall("model_signin", { provider, ...on }, { timeoutMs: SIGN_IN_WAIT_MS })
    ).then(
      (out) => {
        if (out.loginUrl !== undefined && out.signedIn === undefined) return setSign({ step: "url", url: out.loginUrl });
        refetch(PLAN_READS);
        onDone();
      },
      (e: unknown) => setSign({ step: "failed", reason: signInFailed(p.company, e) }),
    );
  };
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    start();
  });
  const finish = (url: string) => {
    if (code.trim() === "") return;
    setRefused(null);
    setSign({ step: "finishing", url });
    (provider === "claude"
      ? hubCall("claude_signin", { code: code.trim() }, { timeoutMs: MACHINE_WAIT_MS })
      : hubCall("model_signin", { provider, code: code.trim() }, { timeoutMs: MACHINE_WAIT_MS })
    ).then(
      () => {
        refetch(PLAN_READS);
        onDone();
      },
      // Google's and ChatGPT's used or wrong code is spent: the sign-in has ended, so Try again starts another. Claude's
      // waits on for the right code, unless the hub has none waiting any more (it ended, or the machine went away).
      (e: unknown) =>
        provider === "claude" && !(e instanceof CallError && (e.error.code === "machine_offline" || e.error.message.startsWith("No Claude sign-in is waiting")))
          ? (setSign({ step: "url", url }), setRefused(errorText(e)))
          : setSign({ step: "failed", reason: errorText(e) }),
    );
  };
  return (
    <div className={a.form} data-plan-sign-in={provider}>
      {wait !== undefined ? <SignInWaitBar wait={wait} why={place === "computer"} label /> : null}
      {sign?.step === "url" || sign?.step === "finishing" ? (
        <SignInForm
          url={sign.url}
          account={p.account}
          {...(p.code ? { codeLabel: p.code.label, placeholder: p.code.placeholder } : {})}
          code={code}
          onCode={setCode}
          finishing={sign.step === "finishing"}
          live
          verb={["Connect", "Connecting…"]}
          onSubmit={() => finish(sign.url)}
        />
      ) : null}
      <Problem text={refused} />
      {sign?.step === "failed" ? (
        <>
          <Problem text={sign.reason} />
          <div className={s.inline}>
            <Button size="sm" onClick={start}>
              Try again
            </Button>
            {onToken === undefined ? null : (
              <Button size="sm" variant="ghost" onClick={onToken}>
                Paste a token instead
              </Button>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}

/**
 * A person's own Claude plan by token, the fallback to Sign in with Claude (a machine too old for it, a sign-in that
 * won't finish): the long-lived token `claude setup-token` prints, sealed by main to every machine and tested at once.
 * `onDone` with the test once saved, or nothing on Cancel.
 */
export function ClaudeTokenForm({ onDone }: { onDone: (tried: Tried | null | undefined) => void }) {
  const machines = useMachines();
  const save = useSave();
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const connect = () => {
    setBusy(true);
    setProblem(null);
    void save({ account: "mine", token, boxes: machines.boxes }).then((out) => {
      setBusy(false);
      if (!out.ok) return setProblem(out.problem);
      onDone(out.tried);
    });
  };
  return (
    <form
      className={a.form}
      aria-label="Your Claude plan"
      onSubmit={(e) => {
        e.preventDefault();
        connect();
      }}
    >
      <Text size="sm">
        On any computer with Claude Code, run <InlineCode>{SETUP_TOKEN}</InlineCode>, sign in with the Claude account you want your work to use, and paste the token it prints.
      </Text>
      <Field label="Token">
        <SecretInput mono aria-label="Token" value={token} disabled={busy} placeholder={TOKEN_PLACEHOLDER} onChange={(e) => setToken(e.target.value)} />
      </Field>
      <div className={s.inline}>
        <Button type="submit" variant="primary" disabled={busy || token.trim() === ""}>
          {busy ? "Connecting…" : "Connect"}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={() => onDone(undefined)}>
          Cancel
        </Button>
      </div>
      <Problem text={problem} />
    </form>
  );
}
