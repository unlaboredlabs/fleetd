// A person's own plan on Settings › AI, signed in on its company's own page: Claude's (claude_signin), Google's or
// ChatGPT's (model_signin). Sign in waits for the page's link, says open it, and takes the code it ends on. Claude's
// fallback, when its sign-in fails, is the same sign-in through Claude Code: `claude setup-token` prints the code.
// The sign-in stays on the workspace's machines; only the code the page shows (or the address ChatGPT's page ends on)
// passes through the hub, once. Each is a form under its company's row (Ai.tsx).
import { Check, Copy, ExternalLink } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { claudeTokenProblem } from "../../../shared/claudeToken";
import { CLAUDE_SIGNIN_NEEDS_CREDITS, type KnownModelProvider } from "../../../shared/contracts";
import type { SignInPlace } from "../../../shared/signInWait";
import { RUNNER_ID } from "../../../shared/providers";
import { useData, useHub } from "../../src/data/react";
import { CallError } from "../../src/data/queries";
import { Button, copyText, Input, InlineCode, SecretInput, Text, Tooltip } from "../../ui";
import { MACHINE_WAIT_MS } from "../admin/machines";
import { HubText } from "../projects/HubText";
import { openExternal } from "../prs/PrDetail";
import { SETUP_TOKEN, TOKEN_PLACEHOLDER } from "./claudeModel";
import { Problem, useMachines, useSave, type Tried } from "./claudeParts";
import { CLAUDE_SIGN_IN_WAIT_MS, SIGN_IN_WAIT_MS, signInFailed } from "./GoogleSignIn";
import { errorText, useHubCall, useRefetch } from "./hub";
import { savedHere, worksHere } from "./ownConnect";
import { Notice } from "./parts";
import { SignInWaitBar, useSignInWait } from "./SignInWait";
import a from "./ai.module.css";
import s from "./settings.module.css";

/** What a plan's sign-in reads after it, beside the workspace's keys. */
// A company connected or signed out changes which models Settings › AI lists and the menus offer: those read again too.
export const PLAN_READS = ["model_accounts_get", "antigravity_status", "openai_status", "claude_accounts_get", "setup_list", "ai_models_get", "ai_picks_get", "ai_chip_catalog", "ai_setups_get"] as const;

/** A plan signed in on its company's page: Claude's, Google's or ChatGPT's. */
export type PlanProvider = KnownModelProvider | "claude";

/** Whose sign-in page it is, and what the person pastes back from it. */
const PAGES: Record<PlanProvider, { company: string; page: string; say: string; code?: { label: string; placeholder: string } }> = {
  xai: { company: "Grok Build", page: "Open Grok Build sign-in", say: "Sign in on Cursor’s page for Grok Build. This window updates automatically when you approve." },
  claude: { company: "Claude", page: "Open Claude's page", say: "Sign in on Claude's page, then paste the code it shows.", code: { label: "Code", placeholder: "Paste the code" } },
  google: { company: "Google", page: "Open Google's page", say: "Sign in on Google's page, then paste the code it shows.", code: { label: "Code", placeholder: "Paste the code" } },
  // ChatGPT's page sends the browser on to an address on the machine that started the sign-in, which doesn't load here:
  // that address, pasted, finishes it.
  openai: {
    company: "OpenAI",
    page: "Open ChatGPT's page",
    say: "Sign in on ChatGPT's page. Your browser then ends on a page that won't load: paste its address here.",
    code: { label: "Address", placeholder: "http://localhost:1455/auth/callback?code=…" },
  },
};

type Step =
  | { readonly step: "starting" }
  | { readonly step: "url" | "finishing"; readonly url: string }
  | { readonly step: "failed"; readonly reason: string; readonly detail?: string; readonly needsCredits?: boolean };

/**
 * A person's own Claude, Google or ChatGPT sign-in, started as it mounts (on `machineId`, else where the hub sends it),
 * under the company's row: the wait while a machine starts it, then the page to open and the code to paste. `onDone`
 * once it is signed in. Any error from starting or submitting a code ends the attempt and shows why with Try again (and
 * `onToken`, Claude's sign-in through Claude Code instead, when provided).
 */
export function PlanSignIn({
  provider,
  machineId,
  add,
  onDone,
  onToken,
}: {
  provider: PlanProvider;
  machineId?: string | undefined;
  add?: boolean | undefined;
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
  // A computer starts for the sign-in on fleetd's computers: asked of them, or, asked of no machine, on a cloud
  // workspace, whose hub may send it there. There OpenAI's link comes from the cloud's own server instead.
  const place: SignInPlace =
    machineId !== undefined ? (machineId === RUNNER_ID || machines[machineId]?.runner === true ? "computer" : "machine") : !team ? "machine" : provider === "openai" ? "server" : "computer";
  const wait = useSignInWait(sign?.step === "starting", p.company, place);
  const on = { ...(machineId === undefined ? {} : { machineId }), ...(add ? { add: true as const } : {}) };
  const pending = useRef<string | undefined>(undefined);
  const start = () => {
    const attemptId = provider === "xai" ? crypto.randomUUID() : undefined;
    pending.current = attemptId;
    setCode("");
    setSign({ step: "starting" });
    (provider === "claude"
      ? hubCall("claude_signin", on, { timeoutMs: CLAUDE_SIGN_IN_WAIT_MS })
      : hubCall("model_signin", { provider, ...on, ...(attemptId ? { attemptId } : {}) }, { timeoutMs: SIGN_IN_WAIT_MS })
    ).then(
      (out) => {
        if (out.loginUrl !== undefined && out.signedIn === undefined) return setSign({ step: "url", url: out.loginUrl });
        savedHere();
        worksHere();
        refetch(PLAN_READS);
        onDone();
      },
      (e: unknown) => setSign(failed(`Couldn't start ${p.company}'s sign-in.`, signInFailed(p.company, e), e)),
    );
  };
  const begin = useEffectEvent(start);
  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      begin();
    });
    return () => {
      active = false;
      if (pending.current) void hubCall("model_signin", { provider, code: "cancel", attemptId: pending.current }).catch(() => {});
    };
  }, [provider, hubCall]);
  const done = useEffectEvent(onDone);
  useEffect(() => {
    const attemptId = pending.current;
    if (provider !== "xai" || sign?.step !== "url" || !attemptId) return;
    let active = true;
    const check = () => {
      void hubCall("model_signin", { provider, code: "finish", attemptId }, { timeoutMs: MACHINE_WAIT_MS }).then(
        (out) => {
          if (!active) return;
          if (out.loginUrl === sign.url && !out.signedIn) {
            timer = setTimeout(check, 2000);
          } else if (out.signedIn) {
            pending.current = undefined;
            savedHere();
            worksHere();
            refetch(PLAN_READS);
            done();
          } else {
            pending.current = undefined;
            setSign({ step: "failed", reason: "This sign-in was replaced. Start again for a new link." });
          }
        },
        (error: unknown) => {
          if (active) setSign(failed("Grok Build couldn't finish signing in. Try again for a new link.", errorText(error), error));
        },
      );
    };
    let timer = setTimeout(check, 2000);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [provider, sign, hubCall, refetch]);
  const finish = (url: string) => {
    if (code.trim() === "") return;
    setSign({ step: "finishing", url });
    (provider === "claude"
      ? hubCall("claude_signin", { code: code.trim() }, { timeoutMs: MACHINE_WAIT_MS })
      : hubCall("model_signin", { provider, code: code.trim() }, { timeoutMs: MACHINE_WAIT_MS })
    ).then(
      () => {
        savedHere();
        worksHere();
        refetch(PLAN_READS);
        onDone();
      },
      // Any code failure ends the attempt: the link and code are spent, so Try again starts a fresh sign-in.
      (e: unknown) => setSign(failed(`${p.company} didn't take the code. Sign in again for a new one.`, errorText(e), e)),
    );
  };
  return (
    <div className={a.form} data-plan-sign-in={provider}>
      {wait !== undefined ? <SignInWaitBar wait={wait} why={place === "computer"} label /> : null}
      {sign?.step === "url" || sign?.step === "finishing" ? (
        <CodeForm url={sign.url} page={p} code={code} onCode={setCode} finishing={sign.step === "finishing"} onSubmit={() => finish(sign.url)} />
      ) : null}
      {sign?.step === "failed" ? (
        <>
          <Notice
            tone={sign.needsCredits ? "warning" : "danger"}
            action={sign.needsCredits ? undefined : (
              <Button size="sm" onClick={start}>
                Try again
              </Button>
            )}
          >
            {sign.needsCredits && add
              ? "This workspace has no credits for fleetd's computers; ask an owner or admin to check Billing before adding another Claude account."
              : sign.reason}
            {sign.detail === undefined ? null : (
              <>
                {" "}
                <Tooltip content={<HubText>{sign.detail}</HubText>}>
                  <Button variant="link" className={a.details}>
                    Details
                  </Button>
                </Tooltip>
              </>
            )}
          </Notice>
          {onToken === undefined ? null : (
            <span>
              <Button size="sm" variant="link" className={a.useKey} onClick={onToken}>
                Sign in with Claude Code instead
              </Button>
            </span>
          )}
        </>
      ) : null}
    </div>
  );
}

/**
 * A sign-in that ended: one plain line, and what the machine or the company said behind Details. A wait that ran out
 * says so itself (signInFailed), with nothing behind it.
 */
const failed = (reason: string, said: string, e: unknown): Step => {
  if (e instanceof CallError) {
    if (e.error.reason === CLAUDE_SIGNIN_NEEDS_CREDITS) return { step: "failed", reason: said, needsCredits: true };
    if (e.error.code === "timeout") return { step: "failed", reason: said };
  }
  return { step: "failed", reason, detail: said };
};

/** The page to open (or its link to copy, for another device), and the code it ends on. */
function CodeForm(props: { url: string; page: (typeof PAGES)[PlanProvider]; code: string; onCode: (code: string) => void; finishing: boolean; onSubmit: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <form
      className={a.signIn}
      aria-label="Sign in"
      onSubmit={(e) => {
        e.preventDefault();
        if (props.code.trim() !== "") props.onSubmit();
      }}
    >
      <Text size="sm">{props.page.say}</Text>
      <div className={s.inline}>
        <Button size="sm" icon={<ExternalLink aria-hidden />} onClick={() => openExternal(props.url)}>
          {props.page.page}
        </Button>
        <Tooltip content={copied ? "Copied" : "Copy the link"}>
          <Button size="sm" variant="ghost" iconOnly aria-label="Copy the link" onClick={() => void copyText(props.url).then(setCopied)}>
            {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
          </Button>
        </Tooltip>
      </div>
      {props.page.code ? <div className={a.codeRow}>
        <Input
          value={props.code}
          autoComplete="off"
          spellCheck={false}
          aria-label={props.page.code.label}
          placeholder={props.page.code.placeholder}
          disabled={props.finishing}
          onChange={(e) => props.onCode(e.target.value)}
        />
        <Button type="submit" variant="primary" disabled={props.code.trim() === "" || props.finishing}>
          {props.finishing ? "Signing in…" : "Sign in"}
        </Button>
      </div> : null}
    </form>
  );
}

/**
 * Claude's sign-in through Claude Code, the fallback when Sign in fails (a machine too old for it, a sign-in that won't
 * finish): `claude setup-token` signs in and prints a long-lived code, sealed by main to every machine and tested at
 * once. `onDone` with the test once saved, or nothing on Cancel.
 */
export function ClaudeTokenForm({ onDone }: { onDone: (tried: Tried | null | undefined) => void }) {
  const machines = useMachines();
  const save = useSave();
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const connect = () => {
    const bad = claudeTokenProblem(token);
    if (bad !== null) return setProblem(`${bad.message} ${bad.fix}`);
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
      aria-label="Sign in with Claude Code"
      onSubmit={(e) => {
        e.preventDefault();
        connect();
      }}
    >
      <Text size="sm">
        Run <InlineCode>{SETUP_TOKEN}</InlineCode> in a terminal, sign in, then paste the code it prints.
      </Text>
      <div className={a.codeRow}>
        <SecretInput mono aria-label="Code" value={token} disabled={busy} placeholder={TOKEN_PLACEHOLDER} onChange={(e) => setToken(e.target.value)} />
        <Button type="submit" variant="primary" disabled={busy || token.trim() === ""}>
          {busy ? "Signing in…" : "Sign in"}
        </Button>
      </div>
      <Problem text={problem} />
    </form>
  );
}
