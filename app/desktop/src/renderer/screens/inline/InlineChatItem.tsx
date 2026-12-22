// The only two things in a lead chat that aren't messages, because a message can't carry them safely: a secret the
// person types (it never enters the transcript) and a risky command the person approves or denies. F3's chat list
// renders this for a message with an `item`. The item comes from E1's layer, which re-reads it when the hub
// re-emits its chat.message; the only state here is what the person just did, until the hub's next read of it.
// Once answered, an item folds to one line that opens back up to the whole card.
import { ChevronDown, ChevronRight, KeyRound } from "lucide-react";
import { createContext, Fragment, Suspense, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import type { ChatItem, CloneProgressData, CommandApprovalItem, Machine, SecretRequestItem, SecureInput, SignInForm, ToolPreview } from "../../../shared/contracts";
import type { HubError } from "../../../shared/hub";
import type { PickedSignIn } from "../../../shared/signInPicker";
import { Button, Code, cx, InlineCode, Input, preloadable, preloadWhenIdle, Text } from "../../ui";
import { useData, useDataLayer, useReadOf, useToolQuery } from "../../src/data/react";
import { Exact, HiddenWarning, marks } from "./Exact";
import { patchLocal, useLocal, type Failed } from "./local";
import { prose } from "./prose";
import { Media } from "../chat/blocks/Media";
import { actionPlace, actionWarning, actionWords, answerWords, blockedWords, confirmStep, confirmWords } from "./toolPreview";
import { botStage, clonePercent, proposal, type Proposal } from "../../../shared/proposal";
import { navigate } from "../shell/navigation";
import { BotCard, type BotNote } from "./BotCard";
import {
  approvalOffline,
  approvalOutcome,
  approvalTitle,
  siteWords,
  classWords,
  codeOnly,
  failureLine,
  needsConfirm,
  OFFLINE_LINE,
  secretEnvLines,
  secretOutcome,
  secretTarget,
  secretTitle,
  shellLine,
  shellWord,
  signInAsks,
  type SignInDraft,
  withRequest,
  type Action,
  type Outcome,
} from "./request";
import s from "./InlineChatItem.module.css";
import v from "../chat/view.module.css";

/** The form a sign-in card opens, a dialog: loaded once the chat has shown, or when it first opens. */
const SignInForm = preloadable(() => import("./SignInForm").then((m) => m.SignInForm));
preloadWhenIdle(SignInForm);

/** Machines with the live feed's status, which is newer than the snapshot's. */
const useMachines = (): Readonly<Record<string, Machine>> => {
  const machines = useData((d) => d.machines);
  const live = useData((d) => d.live.machines);
  return useMemo(
    () =>
      Object.fromEntries(
        Object.entries(machines).map(([id, m]) => {
          const status = live[id]?.status;
          return [id, status === undefined ? m : { ...m, status }];
        }),
      ),
    [machines, live],
  );
};

const useLive = (): boolean => useData((d) => d.fresh && d.hub.phase === "live");

/**
 * Main gives up on a hub call after 30 s (DEFAULT_CALL_TIMEOUT_MS); this only ends a wait whose answer never comes
 * back at all, such as a rejected IPC, so nothing says "Saving…" for ever.
 */
const ANSWER_TIMEOUT_MS = 35_000;

type Answer<T> = { ok: true; sent: Partial<T> } | { ok: false; error: Pick<HubError, "code"> };

const settled = <T,>(work: () => Promise<Answer<T>>): Promise<Answer<T>> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Answer<T>>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, error: { code: "timeout" } }), ANSWER_TIMEOUT_MS);
  });
  const answered = work().catch((): Answer<T> => ({ ok: false, error: { code: "failed" } }));
  return Promise.race([answered, late]).finally(() => clearTimeout(timer));
};

/** Where this item's local state lives: per hub, since request ids count from Q1 on every hub. */
const useKey = (requestId: string): string => useData((d) => `${d.hub.phase === "unpaired" ? "" : d.hub.hub}/${requestId}`);

/**
 * What the person did (an answer the hub accepted, a failed one, an Approve waiting for its second key) bridges the
 * gap until the hub's truth arrives: the first requests read that went out after it landed. Once that read is in,
 * an accepted answer goes whatever the read says (approved, open again, failed), and a failure or a waiting Approve
 * goes unless the item is still open. A failure is one plain line, and only while the item is open.
 *
 * The controls are disabled while an answer is on its way, which drops keyboard focus; `refocus` says it was in the
 * card, so the folded line (or Retry) takes it back once the answer lands, and `focused` clears it.
 */
const useSent = <T extends { readonly state: string }>(key: string, item: T, read: number | undefined, machine: string, section: RefObject<HTMLElement | null>) => {
  const { readsStarted } = useDataLayer();
  const local = useLocal(key);
  const reread = read !== undefined && local.after !== null && read > local.after;
  const open = item.state === "open";
  const stale = reread && (local.sent !== null || (!open && (local.failed !== null || local.confirming)));
  useEffect(() => {
    if (stale) patchLocal(key, open ? { sent: null } : { sent: null, failed: null, confirming: false });
  }, [stale, open, key]);
  const shown: T = local.sent !== null && !reread ? { ...item, ...(local.sent as Partial<T>) } : item;
  const run = (action: Action, work: () => Promise<Answer<T>>): void => {
    patchLocal(key, { refocus: section.current?.contains(document.activeElement) ?? false, busy: true, acting: action, failed: null, sent: null });
    void settled(work).then((out) => {
      const after = readsStarted();
      patchLocal(key, out.ok ? { busy: false, acting: null, after, sent: out.sent } : { busy: false, acting: null, after, failed: { action, code: out.error.code, failure: failureLine(action, out.error, machine) } });
    });
  };
  const setConfirming = (on: boolean): void => patchLocal(key, on ? { confirming: true, after: readsStarted() } : { confirming: false });
  const focused = (): void => patchLocal(key, { refocus: false });
  // Focus belongs to this row only while it is on screen: a row scrolled back into view never takes it.
  useEffect(() => () => patchLocal(key, { refocus: false }), [key]);
  return {
    local,
    shown,
    busy: local.busy,
    failed: shown.state === "open" ? local.failed : null,
    confirming: shown.state === "open" && local.confirming,
    setConfirming,
    run,
    refocus: local.refocus && !local.busy,
    focused,
  };
};

/**
 * Opened from a label already (a run's line of labels, screens/chat/SystemLine.tsx): an answered item shows its card
 * at once, with no label of its own to press a second time.
 */
export const OpenedFromLabel = createContext(false);

/** Every request the hub holds, newest first; one read shared by all the items, refetched on request.* events. */
const REQUESTS = { limit: 100 } as const;

/** `asker`: the project's name, for an integration's card ("Ada wants to send an email"). */
export function InlineChatItem({ item: posted, asker }: { item: ChatItem; asker?: string | undefined }) {
  const requests = useToolQuery("requests_list", REQUESTS);
  const listed = requests.data?.requests.find((r) => r.requestId === posted.requestId);
  const item = withRequest(posted, listed);
  // A read says something about this request only if it lists it (it holds the hub's newest 100).
  const read = useReadOf("requests_list", REQUESTS);
  if (item.kind === "secret_request" && item.secureInput?.signIn !== undefined) {
    return <SignInItem item={item} input={item.secureInput} signIn={item.secureInput.signIn} read={listed === undefined ? undefined : read} />;
  }
  const made = item.kind === "command_approval" && item.permission?.preview !== undefined ? proposal(item.permission.preview) : undefined;
  if (item.kind === "command_approval" && made !== undefined) return <BotItem item={item} made={made} read={listed === undefined ? undefined : read} />;
  return item.kind === "secret_request" ? <SecretItem item={item} read={listed === undefined ? undefined : read} asker={asker} /> : <ApprovalItem item={item} read={listed === undefined ? undefined : read} asker={asker} />;
}

/** An open item while there is no fresh connection: what is shown may be stale, and nothing can be answered. */
function OfflineLine({ text }: { text: string }) {
  return (
    <p className={s.outcome}>
      <Text size="sm" tone="quiet">
        {text}
      </Text>
    </p>
  );
}

/**
 * An answered item, folded: a centred label saying how it went ("Secret saved", "Request withdrawn"), with nothing of
 * what it was about and no chevron; a click opens the whole card under it.
 */
function Folded({ outcome, open, onToggle, focus, onFocused }: { outcome: Outcome; open: boolean; onToggle: () => void; focus: boolean; onFocused: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!focus) return;
    button.current?.focus();
    onFocused();
  }, [focus, onFocused]);
  return (
    <button ref={button} type="button" className={cx(v.sysLabel, outcome.tone === "danger" && v.sysDanger, outcome.tone === "warning" && v.sysWarning)} aria-expanded={open} onClick={onToggle}>
      <span className={v.sysWords}>{outcome.text}</span>
    </button>
  );
}

function FailureLine({ failed, disabled, focus, onFocused, onRetry }: { failed: Failed | null; disabled: boolean; focus: boolean; onFocused: () => void; onRetry: () => void }) {
  const retry = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!focus || failed === null) return;
    retry.current?.focus();
    onFocused();
  }, [focus, failed, onFocused]);
  return failed === null ? null : (
    <div role="alert" className={s.failure}>
      <Text size="sm" tone="danger">
        {failed.failure.text}
      </Text>
      {failed.failure.retry ? (
        <Button ref={retry} variant="secondary" disabled={disabled} onClick={onRetry}>
          Retry
        </Button>
      ) : null}
    </div>
  );
}

/** The card, or once answered the folded line with the card under it when opened. */
function Shell({
  ref,
  label,
  requestId,
  outcome,
  about,
  site,
  refocus,
  onFocused,
  open,
  onToggle,
  onKeyDown,
  children,
}: {
  ref: RefObject<HTMLElement | null>;
  label: string;
  requestId: string;
  outcome: Outcome | undefined;
  about: string;
  site?: string | undefined;
  refocus: boolean;
  onFocused: () => void;
  open: boolean;
  onToggle: () => void;
  onKeyDown?: (e: KeyboardEvent<HTMLElement>) => void;
  children: ReactNode;
}) {
  const opened = useContext(OpenedFromLabel);
  if (outcome === undefined) {
    return (
      // Focusable from script (a jump to what the lead waits on), not a tab stop of its own: Tab reaches its controls.
      <section ref={ref} tabIndex={-1} className={s.item} data-request={requestId} aria-label={label} onKeyDown={onKeyDown}>
        {children}
      </section>
    );
  }
  if (opened)
    return (
      <section ref={ref} className={cx(s.item, v.sysCard)} data-request={requestId} aria-label={`${label}: ${about}${site === undefined ? "" : ` (${site})`}`}>
        {children}
      </section>
    );
  return (
    <section ref={ref} className={cx(s.answered, v.sys, open && v.sysOpen)} data-request={requestId} data-system-line="" aria-label={`${label}: ${about}${site === undefined ? "" : ` (${site})`}`}>
      <Folded outcome={outcome} open={open} onToggle={onToggle} focus={refocus} onFocused={onFocused} />
      {open ? <div className={cx(s.item, v.sysCard)}>{children}</div> : null}
    </section>
  );
}

function SecretItem({ item, read, asker }: { item: SecretRequestItem; read: number | undefined; asker: string | undefined }) {
  const input = item.secureInput;
  const layer = useDataLayer();
  const machines = useMachines();
  const live = useLive();
  const target = secretTarget(machines, item, live);
  const section = useRef<HTMLElement>(null);
  const key = useKey(item.requestId);
  const { local, shown, busy, failed, run, refocus, focused } = useSent(key, item, read, target.ok ? target.machine : "the machine", section);
  const outcome = secretOutcome(shown);
  const draft = local.draft;
  // Answered here or elsewhere, or withdrawn: what was typed for it goes.
  useEffect(() => {
    if (outcome !== undefined && draft !== "") patchLocal(key, { draft: "" });
  }, [outcome, draft, key]);

  // The value goes from the field to main, which seals it, and is dropped here once the save succeeds; a failed save
  // keeps it, so Retry sends it again without pasting. Sealed to the workspace's key when the request names it, so the
  // vault keeps it and delivers it wherever its agents run (an order's in each repo checkout); else to the machine's.
  const save = (): void => {
    if (!target.ok || !live || busy || draft === "") return;
    run("save", async () => {
      const out = await window.fleetd.secret.submit(layer.hub, { requestId: item.requestId, boxPubKey: item.sealTo ?? target.boxPubKey, value: draft });
      if (!out.ok) return out;
      patchLocal(key, { draft: "" });
      return { ok: true, sent: { state: "stored", fingerprint: out.fingerprint } };
    });
  };

  return (
    <Shell ref={section} label={input === undefined ? "Secret for the lead" : "Secure input"} requestId={item.requestId} outcome={outcome} about={secretTitle(item)} site={input?.site.domain} refocus={refocus} onFocused={focused} open={local.open} onToggle={() => patchLocal(key, { open: !local.open })}>
      <div className={s.head}>
        <Text size="xs" tone="quiet" strong>
          {input === undefined ? "Secret" : "Secure input"}
        </Text>
        <InlineCode>
          <Exact text={input === undefined ? item.name : input.site.domain} ltr />
        </InlineCode>
      </div>
      <Text as="p" strong className={cx(s.title)}>
        {input === undefined ? prose(item.text) : marks(`${asker ?? "The lead"} needs ${input.label} for ${input.site.name}`)}
      </Text>
      {input === undefined ? null : (
        <Text as="p" size="sm" className={cx(s.line)}>
          {marks(input.why)}
        </Text>
      )}
      <HiddenWarning fields={[item.name, target.ok ? target.where : undefined, input?.site.name, input?.site.domain, input?.label]} lines={[item.text, item.note, input?.why]} />
      {item.note === undefined || item.note.trim() === "" ? null : (
        <Text as="p" size="sm" tone="quiet" className={cx(s.line)}>
          {prose(item.note)}
        </Text>
      )}
      {outcome !== undefined ? null : "offline" in target ? (
        <OfflineLine text={OFFLINE_LINE.secret} />
      ) : !target.ok ? (
        <p role="alert" className={s.outcome}>
          <Text size="sm" tone="warning">{`${target.message} ${target.fix}`}</Text>
        </p>
      ) : (
        <>
          <Text as="p" size="sm" className={cx(s.line)}>
            {marks(`It is ${input === undefined ? "saved" : "typed"} ${target.where}.`)}
          </Text>
          <div className={s.row}>
            <Input
              type="password"
              aria-label={input === undefined ? "Secret value" : input.label}
              placeholder={input === undefined ? "Paste or type the value" : `Type the ${input.label.toLowerCase()}`}
              autoComplete="off"
              className={cx(s.field)}
              disabled={!live || busy}
              value={draft}
              onChange={(e) => patchLocal(key, { draft: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  e.stopPropagation();
                  save();
                }
              }}
            />
            <Button variant="primary" disabled={draft === "" || !live || busy} onClick={save}>
              {busy ? (input === undefined ? "Saving…" : "Filling…") : input === undefined ? "Save secret" : "Fill it in"}
            </Button>
          </div>
          <FailureLine failed={failed} disabled={!live || busy} focus={refocus} onFocused={focused} onRetry={save} />
          <Text as="p" size="xs" tone="quiet" className={cx(s.line)}>
            {input === undefined
              ? `Encrypted on this computer with ${target.machine}'s key, so only ${target.machine} can read it. fleetd never shows it again. To skip it, say so in the chat.`
              : `Encrypted on this computer with ${target.machine}'s key. fleetd types it into the field once, and it never goes in the chat. To skip it, say so in the chat.`}
          </Text>
        </>
      )}
    </Shell>
  );
}

/**
 * A sign-in form (request_sign_in): a card naming the site, and a form it opens. What is typed goes from the form to
 * main, which seals it to the workspace's key, and is dropped once it is sent; it never enters the chat or this item.
 * "Securely save to Vault" is on by default: the workspace keeps the login for that site, and the next sign-in fills
 * by itself. The person may add the login's authenticator secret: saved with it, fleetd fills the site's codes itself;
 * in a code's form it stands in for the code, and is saved to the site's login.
 */
function SignInItem({ item, input, signIn, read }: { item: SecretRequestItem; input: SecureInput; signIn: SignInForm; read: number | undefined }) {
  const layer = useDataLayer();
  const live = useLive();
  const section = useRef<HTMLElement>(null);
  const key = useKey(item.requestId);
  const { local, shown, busy, failed, run, refocus, focused } = useSent(key, item, read, "the agent's machine", section);
  const outcome = secretOutcome(shown);
  const [opened, setOpen] = useState(false);
  // Answered here or elsewhere: the form closes.
  const open = opened && outcome === undefined;
  const code = codeOnly(signIn.fields);
  const sealTo = item.sealTo;

  const submit = (values: SignInDraft | PickedSignIn, save: boolean): void => {
    if (sealTo === undefined || !live || busy) return;
    run("fill", async () => {
      const out = await window.fleetd.secret.submit(layer.hub, { requestId: item.requestId, boxPubKey: sealTo, value: JSON.stringify(values), save });
      if (!out.ok) return out;
      setOpen(false);
      return { ok: true, sent: { state: "stored", fingerprint: out.fingerprint } };
    });
  };
  // Ends it for good, nothing filled: the agent that asked hears it was dismissed.
  const dismiss = (): void => {
    if (!live || busy) return;
    run("dismiss", async () => {
      const out = await layer.call("sign_in_dismiss", { requestId: item.requestId });
      if (!out.ok) return out;
      setOpen(false);
      const by = out.output.request.answeredBy;
      return { ok: true, sent: { state: "withdrawn", ...(by === undefined ? {} : { by }) } };
    });
  };

  return (
    <Shell ref={section} label={input.label} requestId={item.requestId} outcome={outcome} about={secretTitle(item)} site={input.site.domain} refocus={refocus} onFocused={focused} open={local.open} onToggle={() => patchLocal(key, { open: !local.open })}>
      <div className={s.signIn}>
        <span className={s.signInMark} aria-hidden>
          <KeyRound />
        </span>
        <div className={s.signInText}>
          <Text as="p" strong className={cx(s.title)}>
            {marks(input.label)}
          </Text>
          <Text as="p" size="sm" tone="quiet" className={cx(s.line)}>
            <InlineCode>
              <Exact text={input.site.domain} ltr />
            </InlineCode>{" "}
            · {code ? "Asks for the code it sent you" : "Opens a secure form"}
          </Text>
        </div>
        {outcome !== undefined ? null : (
          <span className={s.signInActions}>
            <Button variant="quiet" disabled={!live || busy} onClick={dismiss}>
              Dismiss
            </Button>
            <Button variant="secondary" disabled={!live || busy || sealTo === undefined} onClick={() => setOpen(true)}>
              Open
            </Button>
          </span>
        )}
      </div>
      <HiddenWarning fields={[input.site.name, input.site.domain, input.label]} lines={[input.why, item.note]} />
      {item.note === undefined || item.note.trim() === "" ? null : (
        <Text as="p" size="sm" tone="quiet" className={cx(s.line)}>
          {prose(item.note)}
        </Text>
      )}
      {outcome !== undefined ? null : !live ? (
        <OfflineLine text={OFFLINE_LINE.secret} />
      ) : sealTo === undefined ? (
        <p role="alert" className={s.outcome}>
          <Text size="sm" tone="warning">
            This workspace can't take a sign-in form yet. Update fleetd on the workspace's machine.
          </Text>
        </p>
      ) : (
        <FailureLine failed={failed} disabled={busy} focus={refocus && !open} onFocused={focused} onRetry={() => (failed?.action === "dismiss" ? dismiss() : setOpen(true))} />
      )}
      {open ? (
        <Suspense fallback={null}>
          <SignInForm
            title={input.label}
            domain={input.site.domain}
            why={input.why}
            asks={signInAsks(signIn.fields)}
            code={code}
            busy={busy}
            failed={failed?.failure.text}
            onClose={() => setOpen(false)}
            onSubmit={submit}
          />
        </Suspense>
      ) : null}
    </Shell>
  );
}


/** A reason as one sentence: its own final stop, or one added. */
const sentence = (text: string): string => (/[.!?]$/u.test(text.trim()) ? text.trim() : `${text.trim()}.`);

/** A keydown from a control inside the card does what that control does: Enter on Deny denies. */
const fromControl = (e: KeyboardEvent<HTMLElement>): boolean =>
  e.target !== e.currentTarget && (e.target as HTMLElement).closest("button, input, textarea, select, a, [role=button]") !== null;

/** An integration's ask, exactly as it would run: everything the tool gets, behind one disclosure. */
function PreviewDetail({ preview }: { preview: ToolPreview }) {
  return (
    <div className={s.preview} data-tool={preview.tool}>
      <details className={s.everything}>
        <summary>
          <Text size="xs" tone="quiet">
            Everything it sends
          </Text>
        </summary>
        <Code code={preview.input} bare>
          {marks(preview.input, true)}
        </Code>
      </details>
    </div>
  );
}

/**
 * A gated command, exactly as it runs, behind one quiet row: the card leads with its reason, and the command is a
 * click away, closed again on every card. Each word isolated, so a right-to-left word can't swap the order its
 * neighbours read in; a word's line breaks show as lines.
 */
function CommandDetail({ argv, always = false }: { argv: readonly string[]; always?: boolean }) {
  const [open, setOpen] = useState(false);
  const Icon = open ? ChevronDown : ChevronRight;
  return (
    <>
      {always ? null : (
        <button type="button" className={s.fold} aria-expanded={open} onClick={() => setOpen(!open)}>
          <Icon className={s.chevron} aria-hidden />
          <Text size="xs" tone="inherit">
            {open ? "Hide command" : "Show command"}
          </Text>
        </button>
      )}
      {always || open ? (
        <Code code={shellLine(argv)} bare>
          {argv.map((a, i) => (
            <Fragment key={i}>
              {i === 0 ? null : " "}
              <Exact text={shellWord(a)} lines ltr />
            </Fragment>
          ))}
        </Code>
      ) : null}
    </>
  );
}

/** A lead's proposal for a new bot: its card stays as it is answered, and becomes the bot. */
function BotItem({ item, made, read }: { item: CommandApprovalItem; made: Proposal; read: number | undefined }) {
  const live = useLive();
  const computer = useMachines()[made.machineId]?.name ?? made.machineId;
  const { call } = useDataLayer();
  const section = useRef<HTMLElement>(null);
  const firstAction = useRef<HTMLButtonElement>(null);
  const { local, shown, busy, failed, run, refocus, focused } = useSent(useKey(item.requestId), item, read, computer, section);
  // An answer on its way already shows as given: only its failure brings the buttons back.
  const state = !busy ? shown.state : local.acting === "approve" ? "approved" : local.acting === "deny" ? "denied" : shown.state;
  const { projectId } = made;
  const bot = useData((d) => (projectId === undefined ? undefined : Object.values(d.projects).find((p) => p.projectId === projectId)));
  const stage = botStage({ state, by: busy ? undefined : shown.by, reserved: projectId !== undefined, exists: bot !== undefined });
  const percent = useData((d) =>
    stage !== "creating" ? undefined : d.events.reduce<number | undefined>((seen, e) => {
      if (e.type !== "project.clone_progress") return seen;
      const at = e.data as CloneProgressData;
      return at.addId === projectId ? clonePercent(at, seen) : seen;
    }, undefined),
  );
  // A card from before bots' ids were reserved says why in the lead's words, paths and all.
  const why = stage === "failed" && projectId !== undefined ? item.note?.trim() : undefined;
  const forbidden = failed?.code === "forbidden";
  const problem = failed === null || forbidden ? undefined : failureLine(failed.action, failed, computer, failed.action === "approve" ? "Not created" : "Not answered");
  const note: BotNote | undefined =
    why !== undefined && why !== ""
      ? { text: why, tone: "quiet" }
      : problem !== undefined
        ? { text: problem.text, tone: "danger" }
        : stage === "waiting" && !live
          ? { text: "You're offline.", tone: "quiet" }
          : stage === "waiting" && item.note !== undefined && item.note.trim() !== ""
            ? { text: item.note, tone: "warning" }
            : undefined;
  const canAnswer = live && !busy && shown.state === "open" && !forbidden;
  const answer = (decision: "approve" | "deny"): void => {
    // The buttons go as it is answered, so the card keeps the focus they had.
    if (section.current?.contains(document.activeElement) === true) section.current.focus({ preventScroll: true });
    run(decision, async () => {
      const out = await call("approval_answer", { requestId: item.requestId, decision });
      return out.ok ? { ok: true, sent: { state: decision === "approve" ? "approved" : "denied" } } : out;
    });
  };
  const open = bot === undefined ? undefined : (): void => navigate({ id: "project", project: { machineId: bot.machineId, projectId: bot.projectId }, message: null });
  // Focus kept by the card goes to what it offers next: Open once the bot is there, or Create again after a failure.
  const opens = stage === "created" && open !== undefined;
  useLayoutEffect(() => {
    if (!refocus || stage === "creating" || (stage === "created" && !opens)) return;
    if (document.activeElement === section.current) firstAction.current?.focus({ preventScroll: true });
    focused();
  }, [refocus, stage, opens, focused]);
  const onKeyDown = (e: KeyboardEvent<HTMLElement>): void => {
    // Details floats outside the card, though its keys pass through here: Escape there only closes it.
    if (e.nativeEvent.isComposing || !canAnswer || !e.currentTarget.contains(e.target as Node)) return;
    if (e.key !== "Escape" && (e.key !== "Enter" || fromControl(e))) return;
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) answer(e.key === "Enter" ? "approve" : "deny");
  };
  return (
    <BotCard
      ref={section}
      firstAction={firstAction}
      requestId={item.requestId}
      made={made}
      stage={stage}
      percent={percent}
      note={note}
      why={why}
      computer={computer}
      forbidden={forbidden}
      again={problem?.retry === true && failed?.action === "approve"}
      canAnswer={canAnswer}
      onCreate={() => answer("approve")}
      onDecline={() => answer("deny")}
      onOpen={stage === "created" ? open : undefined}
      onKeyDown={onKeyDown}
    />
  );
}

function ApprovalItem({ item, read, asker }: { item: CommandApprovalItem; read: number | undefined; asker: string | undefined }) {
  const live = useLive();
  const machines = useMachines();
  const { call } = useDataLayer();
  const target = item.taskGated;
  const machine = target === undefined ? machines[item.machineId]?.name ?? item.machineId : target.machineName === target.machineId ? target.machineId : `${target.machineName} (${target.machineId})`;
  const section = useRef<HTMLElement>(null);
  const key = useKey(target === undefined ? item.requestId : `${item.requestId}/${target.confirmationId}`);
  const { local, shown, busy, failed, confirming, setConfirming, run, refocus, focused } = useSent(key, item, read, machine, section);
  const outcome = approvalOutcome(shown);
  const offline = approvalOffline(shown.state, live);
  const { permission } = item;
  const gated = target ?? item.gated;
  const preview = permission?.preview;
  // The approval checker judged it first: why it asks, or why it refused it (the person may approve it anyway).
  const checker = permission?.checker;
  const blocked = checker?.verdict === "block";
  const warning = blocked ? { text: "Blocked by the safety check", tone: "danger" as const } : preview === undefined ? undefined : actionWarning(preview.action);
  // A first visit to a site: approving it allows the site from then on.
  const site = gated === undefined && preview === undefined ? permission?.site : undefined;
  const words = blocked ? blockedWords : site !== undefined ? siteWords : preview === undefined ? undefined : answerWords(preview.action);
  const confirm = useRef<HTMLDivElement>(null);
  const approveButton = useRef<HTMLButtonElement>(null);
  const canAnswer = live && !busy && shown.state === "open";

  const answer = (decision: "approve" | "deny"): void => {
    setConfirming(false);
    run(decision, async () => {
      const out = await call("approval_answer", {
        requestId: item.requestId,
        decision,
        ...(decision === "approve" && target !== undefined ? { confirmationId: target.confirmationId } : {}),
      });
      return out.ok ? { ok: true, sent: { state: decision === "approve" ? "approved" : "denied" } } : out;
    });
  };
  // A command that can't be undone asks once more, in the card, before anything runs.
  const asked = useRef(false);
  const approve = (): void => {
    if (needsConfirm(item) && !confirming) {
      asked.current = true;
      setConfirming(true);
    } else answer("approve");
  };
  const cancelled = useRef(false);
  const cancel = (): void => {
    cancelled.current = true;
    setConfirming(false);
  };

  // The question takes focus, so its Enter is the second, deliberate key (a held Enter only repeats and is ignored);
  // Cancel hands focus back to Approve. A row that comes back into view with the question open never takes focus.
  useEffect(() => {
    if (confirming && asked.current) {
      asked.current = false;
      confirm.current?.focus();
    } else if (!confirming && cancelled.current) {
      cancelled.current = false;
      approveButton.current?.focus();
    }
  }, [confirming]);

  const onKeyDown = (e: KeyboardEvent<HTMLElement>): void => {
    if (e.nativeEvent.isComposing || !canAnswer) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      if (confirming) cancel();
      else answer("deny");
    } else if (e.key === "Enter" && !fromControl(e)) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) approve();
    }
  };

  const destructive = blocked || gated?.class === "irreversible" || preview?.action === "delete" || preview?.action === "spend";
  const who = asker ?? "The lead";
  return (
    <Shell ref={section} label="Command to approve" requestId={item.requestId} outcome={outcome} about={approvalTitle(item)} refocus={refocus} onFocused={focused} open={local.open} onToggle={() => patchLocal(key, { open: !local.open })} onKeyDown={onKeyDown}>
      <div className={s.head}>
        <Text size="xs" tone="quiet" strong>
          {preview !== undefined ? `${actionWords(preview.action)} · ${actionPlace(preview)}` : site !== undefined ? "First visit" : gated === undefined ? "Permission" : "Command"}
        </Text>
        {warning === undefined ? null : (
          <Text size="xs" tone={warning.tone} strong>
            {warning.text}
          </Text>
        )}
        {gated === undefined ? null : (
          <Text size="xs" tone={gated.class === "credential" ? "warning" : "danger"} strong>
            {classWords(gated.class)}
          </Text>
        )}
      </div>
      <Text as="p" strong className={cx(s.title)}>
        {gated !== undefined
            ? prose(gated.reason)
            : preview?.action === "confirm"
              ? (
                  <>
                    {marks(`${who} wants to click “${confirmStep(preview).button}” on `)}
                    <InlineCode>
                      <Exact text={confirmStep(preview).site} ltr />
                    </InlineCode>
                  </>
                )
            : preview !== undefined
              ? (
                  <>
                    {marks(`${who} wants to use `)}
                    <InlineCode>
                      <Exact text={preview.tool} ltr />
                    </InlineCode>
                    {" on "}
                    <InlineCode>
                      <Exact text={preview.server} ltr />
                    </InlineCode>
                  </>
                )
              : site !== undefined
                ? (
                    <>
                      {marks(`${who} wants to open `)}
                      <InlineCode>
                        <Exact text={site} ltr />
                      </InlineCode>
                    </>
                  )
              : permission !== undefined
                ? (
                    <>
                      {marks(`${who} wants to use `)}
                      <Exact text={permission.toolName} ltr />
                    </>
                  )
              : `${who} needs your OK`}
      </Text>
      <HiddenWarning
        fields={[
          target?.machineName,
          gated?.cwd,
          ...(item.gated?.secretEnv ?? []).flatMap((e) => [e.name, e.secretKey]),
          permission?.toolName,
          preview?.title,
        ]}
        lines={[...(gated?.argv ?? []), gated?.reason, permission?.summary, preview?.input]}
      />
      {checker === undefined ? null : (
        <Text as="p" size="sm" tone={blocked ? "danger" : "quiet"} className={cx(s.line)} data-checker={checker.verdict}>
          {prose(blocked ? `The safety check refused it: ${sentence(checker.reason)} Approve it anyway and ${asker ?? "the lead"} runs exactly this, once.` : `The safety check asks you: ${checker.reason}`)}
        </Text>
      )}
      {permission?.screenshot === undefined ? null : <Media media={{ attachmentId: permission.screenshot, caption: "What the page shows" }} clip={false} />}
      <div className={s.detail}>
        {preview !== undefined ? <PreviewDetail preview={preview} /> : null}
        {gated === undefined && permission !== undefined && preview === undefined ? (
          <Code code={permission.summary} bare>
            {marks(permission.summary, true)}
          </Code>
        ) : null}
        <Text size="xs" tone="quiet">
          on <Exact text={machine} ltr />
          {gated?.cwd === undefined ? null : (
            <>
              {" "}
              in{" "}
              <InlineCode>
                <Exact text={gated.cwd} ltr />
              </InlineCode>
            </>
          )}
          {gated === undefined ? null : ` · stops after ${String(Math.ceil(gated.timeoutSec / 60))} min`}
        </Text>
        {gated === undefined
          ? null
          : secretEnvLines(gated).map((line) => (
              <Text key={line} size="xs" tone="quiet">
                {prose(line)}
              </Text>
            ))}
        {gated === undefined ? null : <CommandDetail key={item.requestId} argv={gated.argv} always={target !== undefined} />}
      </div>
      {/* Why it is open again (approved while the node was offline) or why it failed. */}
      {item.note === undefined || item.note.trim() === "" ? null : (
        <p className={s.outcome}>
          <Text size="sm" tone={shown.state === "open" ? "warning" : "quiet"}>
            {prose(item.note)}
          </Text>
        </p>
      )}
      {item.outputTail === undefined || item.outputTail.trim() === "" ? null : <Code code={item.outputTail} bare />}
      {offline === undefined ? null : <OfflineLine text={offline} />}
      <FailureLine failed={failed} disabled={!canAnswer} focus={refocus} onFocused={focused} onRetry={() => failed !== null && (failed.action === "approve" || failed.action === "deny") && answer(failed.action)} />
      {shown.state !== "open" ? null : confirming ? (
        <div ref={confirm} tabIndex={-1} role="group" aria-labelledby={`${item.requestId}-confirm`} className={s.confirm}>
          <Text as="p" id={`${item.requestId}-confirm`} size="sm" tone="danger" strong className={cx(s.line)}>
            {target !== undefined ? (
              <>Run this command on <Exact text={machine} ltr />?{gated?.class === "irreversible" ? " It can't be undone." : null}</>
            ) : preview === undefined ? `Run this on ${machine}? It can't be undone.` : confirmWords(preview).question}
          </Text>
          <div className={s.actions}>
            <Button variant="danger" disabled={!canAnswer} onClick={() => answer("approve")}>
              {preview === undefined ? "Yes, run it" : confirmWords(preview).yes}
            </Button>
            <Button variant="secondary" disabled={!canAnswer} onClick={cancel}>
              Cancel
            </Button>
            <Text size="xs" tone="quiet">
              Enter runs · Esc cancels
            </Text>
          </div>
        </div>
      ) : (
        <div className={s.actions}>
          <Button ref={approveButton} variant={destructive ? "danger" : "primary"} disabled={!canAnswer} onClick={approve}>
            {words !== undefined ? words.yes : item.note === undefined ? "Approve" : "Approve again"}
          </Button>
          <Button variant="secondary" disabled={!canAnswer} onClick={() => answer("deny")}>
            {words !== undefined ? words.no : "Deny"}
          </Button>
          <Text size="xs" tone="quiet" className={cx(s.whenFocused)}>
            {words === undefined ? "Enter approves · Esc denies" : `Enter: ${words.yes} · Esc: ${words.no}`}
          </Text>
        </div>
      )}
    </Shell>
  );
}
