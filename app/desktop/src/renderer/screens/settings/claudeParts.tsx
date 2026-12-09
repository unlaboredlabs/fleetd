// What Settings › Accounts › Claude and Settings › Hub › Providers › Anthropic share: saving a key or token through main (which seals it to
// every machine; the page never gets it back), the Test button (one tiny claude call on a machine holding it), its
// verdict, a confirm before removing one, and Runs on, which every provider's row of Settings › Accounts shows alike.
import { useState } from "react";
import type { ClaudeChoice, ClaudeTest, ClaudeTestTarget, PersonClaude } from "../../../shared/contracts";
import type { ClaudeAccountRequest } from "../../../shared/ipc";
import { CallError } from "../../src/data/queries";
import { useData, useDataLayer, useHub } from "../../src/data/react";
import { Button, Dialog, Segmented, Text } from "../../ui";
import { useAdministers } from "../admin/role";
import { HubText } from "../projects/HubText";
import { navigate } from "../shell/navigation";
import { boxesOf, shownChoice, testLine, waitsForKey } from "./claudeModel";
import { errorText, useHubCall, useRefetch } from "./hub";
import { Notice } from "./parts";
import { revealNext } from "./reveal";
import s from "./settings.module.css";

/** A claude -p call takes up to 90 s on the node, plus the way there and back. */
const TEST_MS = 120_000;

export type Tried = { readonly test: ClaudeTest } | { readonly error: string };

/** Every machine's box key, and the machines agents run on. */
export function useMachines(): { boxes: ClaudeAccountRequest["boxes"]; ids: string[] } {
  const machines = useData((d) => d.machines);
  return { boxes: boxesOf(machines), ids: Object.keys(machines).sort() };
}

/** The team has no machine of its own (hosted sandboxes' runner is none): a machine's own Claude login is nothing. */
export const useNoMachine = (): boolean => useData((d) => d.fresh && Object.values(d.machines).every((m) => m.runner === true));

/** Tests an account; the verdict, or why it couldn't be tried. The hub records it as the account's last Test. */
export function useTest() {
  const hubCall = useHubCall();
  const refetch = useRefetch();
  return async (account: ClaudeTestTarget): Promise<Tried> => {
    const tried = await hubCall("claude_account_test", { account }, { timeoutMs: TEST_MS }).then(
      (out): Tried => ({ test: out.test }),
      (e: unknown): Tried => ({ error: errorText(e) }),
    );
    refetch(["claude_accounts_get", "setup_list"]);
    return tried;
  };
}

/**
 * Saves through main, which seals the value to each machine, then tests it at once. The machines that didn't take it
 * (offline) come back to say so; the value itself never does.
 */
/** A fleetd cloud team with nothing yet that takes a key (its computers not ready): said plainly, not as machines. */
export const CLOUD_NOT_READY = "This workspace can't take a key yet: its computers aren't ready. Try again in a few minutes.";

export function useSave() {
  const { hub } = useDataLayer();
  const cloud = useHub().cloud === true;
  const refetch = useRefetch();
  const test = useTest();
  return async (request: Exclude<ClaudeAccountRequest, { account: "gemini" | "openai" }>): Promise<{ ok: true; missing: string[]; tried: Tried | null } | { ok: false; problem: string }> => {
    if (cloud && request.boxes.length === 0 && (request.account === "mine" || request.key !== undefined)) return { ok: false, problem: CLOUD_NOT_READY };
    const out = await window.fleetd.secret.claudeAccount(hub, request).catch((e: unknown) => ({ ok: false as const, problem: errorText(e) }));
    if (!out.ok) return { ok: false, problem: "problem" in out ? out.problem : errorText(new CallError(out.error)) };
    refetch(["claude_accounts_get", "setup_list"]);
    const missing = (out.output as { missingOn?: string[] } | null)?.missingOn ?? [];
    // An endpoint change alone keeps a key already tried; anything new is tried now.
    const fresh = request.account === "mine" || request.key !== undefined || request.endpoint !== undefined;
    return { ok: true, missing, tried: fresh ? await test(request.account) : null };
  };
}

/** A Test's verdict, or the last one the hub kept. */
export function TestResult({ tried, nowMs }: { tried: Tried | undefined; nowMs: number }) {
  if (tried === undefined) return null;
  if ("error" in tried) {
    return (
      <Notice tone="danger">
        <HubText>{tried.error}</HubText>
      </Notice>
    );
  }
  const line = testLine(tried.test, nowMs);
  if (!line.ok) {
    return (
      <Notice tone="danger">
        <HubText>{line.text}</HubText>
      </Notice>
    );
  }
  return (
    <div role="status">
      <Text size="sm" tone="quiet">
        <HubText>{line.text}</HubText>
      </Text>
    </div>
  );
}

export function TestButton(props: { testing: boolean; onTest: () => void }) {
  return (
    <Button size="sm" variant="ghost" disabled={props.testing} onClick={props.onTest}>
      {props.testing ? "Testing…" : "Test"}
    </Button>
  );
}

export function Problem({ text }: { text: string | null }) {
  if (text === null) return null;
  return (
    <Notice tone="danger">
      <HubText>{text}</HubText>
    </Notice>
  );
}

/** Asks before a key or token is removed; the hub's call, then the page's refetch. */
export function ConfirmRemove(props: { title: string; description: string; action: string; onRemove: () => Promise<unknown>; onClose: () => void }) {
  const refetch = useRefetch();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const go = () => {
    setBusy(true);
    setProblem(null);
    props.onRemove().then(
      () => {
        setBusy(false);
        refetch(["claude_accounts_get", "setup_list"]);
        props.onClose();
      },
      (e: unknown) => {
        setBusy(false);
        setProblem(errorText(e));
      },
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && !busy && props.onClose()}
      title={props.title}
      description={props.description}
      footer={
        <>
          <Button onClick={props.onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" disabled={busy} onClick={go}>
            {busy ? "Removing…" : props.action}
          </Button>
        </>
      }
    >
      <Problem text={problem} />
    </Dialog>
  );
}

/**
 * Runs on, as a line of its own under a provider's title, the same on Claude's, Google's and OpenAI's rows: the person's
 * own subscription or the workspace's API key, as one switch. `pick` saves a choice (claude_choice_set or
 * model_choice_set); `keySaved`: the workspace's key for the provider is saved; `keyAt`: the search key of its key on Settings › Hub ›
 * Providers, where an admin adds the key.
 */
export function RunsOn(props: {
  title: string;
  me: Pick<PersonClaude, "choice" | "mayUseHubApi" | "runsOn">;
  keySaved: boolean;
  keyAt: string;
  pick: (choice: ClaudeChoice) => Promise<unknown>;
}) {
  const { me, keySaved } = props;
  const admin = useAdministers();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const shown = shownChoice(me);
  const pick = (choice: ClaudeChoice) => {
    setBusy(true);
    setProblem(null);
    props.pick(choice).then(
      () => setBusy(false),
      (e: unknown) => {
        setBusy(false);
        setProblem(errorText(e));
      },
    );
  };
  const useMine = (
    <Button size="sm" variant="secondary" disabled={busy} onClick={() => pick("subscription")}>
      Use my subscription
    </Button>
  );
  const addKey = () => {
    revealNext(props.keyAt);
    navigate({ id: "settings", tab: "hub.providers" });
  };
  return (
    <>
      <div className={s.subRow} title="Your subscription: your plan's limits, and only your work runs on it. The workspace's API key: billed to the workspace. Agents started after a switch use the new one.">
        <Text size="sm" tone="quiet">
          Runs on
        </Text>
        <Segmented<ClaudeChoice>
          label="Runs on"
          value={shown ?? "subscription"}
          disabled={busy}
          onChange={pick}
          options={[
            { value: "subscription", label: "My subscription" },
            { value: "hub_api", label: "Workspace's API key" },
          ]}
        />
      </div>
      {waitsForKey(me, keySaved) ? (
        <Notice
          tone="warning"
          action={
            admin ? (
              <Button size="sm" variant="secondary" onClick={addKey}>
                Add key
              </Button>
            ) : (
              useMine
            )
          }
        >
          {`No workspace API key for ${props.title} yet.${admin ? "" : " Ask an admin to add one."}`}
        </Notice>
      ) : !me.mayUseHubApi && shown === "hub_api" ? (
        <Notice tone="warning" action={useMine}>
          The workspace&apos;s admins don&apos;t let members use its API key.
        </Notice>
      ) : null}
      <Problem text={problem} />
    </>
  );
}
