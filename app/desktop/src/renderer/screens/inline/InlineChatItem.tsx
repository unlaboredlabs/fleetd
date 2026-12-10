// The only two things in a lead chat that aren't messages, because a message can't carry them safely: a secret the
// person types (it never enters the transcript) and a risky command the person approves or denies. F3's chat list
// renders this for a message with an `item`. The item comes from E1's layer, which re-reads it when the hub
// re-emits its chat.message; the only state here is what the person just did, until the hub's next read of it.
// Once answered, an item folds to one line that opens back up to the whole card.
import { ChevronDown, ChevronRight, Eye, EyeOff, KeyRound } from "lucide-react";
import { createContext, Fragment, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import type { ChatItem, CommandApprovalItem, Machine, SecretRequestItem, SecureInput, SignInField, SignInForm, ToolPreview } from "../../../shared/contracts";
import type { HubError } from "../../../shared/hub";
import { Button, Checkbox, Code, cx, Dialog, Field, InlineCode, Input, SecretInput, Text } from "../../ui";
import { useData, useDataLayer, useReadOf, useToolQuery } from "../../src/data/react";
import { Exact, HiddenWarning, marks } from "./Exact";
import { patchLocal, useLocal, type Failed } from "./local";
import { prose } from "./prose";
import { Media } from "../chat/blocks/Media";
import { actionPlace, actionWarning, actionWords, answerWords, blockedWords, confirmStep, confirmWords, proposal, proposalWords, type Proposal } from "./toolPreview";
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
  authenticatorProblem,
  signInAsks,
  signInReady,
  signInSend,
  type SignInDraft,
  withRequest,
  type Action,
  type Outcome,
} from "./request";
import s from "./InlineChatItem.module.css";
import v from "../chat/view.module.css";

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
    patchLocal(key, { refocus: section.current?.contains(document.activeElement) ?? false, busy: true, failed: null, sent: null });
    void settled(work).then((out) => {
      const after = readsStarted();
      patchLocal(key, out.ok ? { busy: false, after, sent: out.sent } : { busy: false, after, failed: { action, failure: failureLine(action, out.error, machine) } });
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

const FIELD_WORDS: Record<SignInField, string> = { username: "Email or username", password: "Password", otp: "Code" };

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

  const submit = (values: SignInDraft, save: boolean): void => {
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
      ) : null}
    </Shell>
  );
}

/** The form a sign-in card opens: the fields, a show toggle on the password, the authenticator secret, the vault box,
 * Submit. */
function SignInForm(props: {
  title: string;
  domain: string;
  why: string;
  asks: SignInField[];
  code: boolean;
  busy: boolean;
  failed: string | undefined;
  onClose: () => void;
  onSubmit: (values: SignInDraft, save: boolean) => void;
}) {
  const [values, setValues] = useState<SignInDraft>({});
  const [shown, setShown] = useState(false);
  const [save, setSave] = useState(true);
  const ready = signInReady(props.asks, values);
  const secretProblem = authenticatorProblem(values.totp ?? "");
  const send = (): void => {
    if (!ready || props.busy) return;
    const out = signInSend(props.asks, values, save, props.code);
    props.onSubmit(out.values, out.save);
  };
  const set = (f: SignInField | "totp") => (e: { target: { value: string } }) => setValues((v) => ({ ...v, [f]: e.target.value }));
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) props.onClose();
      }}
      title={marks(props.title)}
      description={
        <>
          <InlineCode>
            <Exact text={props.domain} ltr />
          </InlineCode>
          {" · "}
          {marks(props.why)}
        </>
      }
      footer={
        <>
          <Text size="xs" tone="quiet" className={cx(s.signInNote)}>
            The agent never sees what you type.
          </Text>
          <Button variant="primary" disabled={!ready || props.busy} onClick={send}>
            {props.busy ? "Filling in…" : "Submit"}
          </Button>
        </>
      }
    >
      <form
        className={s.signInForm}
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        {props.asks.map((f, i) => (
          <Field key={f} label={FIELD_WORDS[f]}>
            {f === "password" ? (
              <span className={s.reveal}>
                <Input
                  type={shown ? "text" : "password"}
                  autoComplete="off"
                  autoFocus={i === 0}
                  disabled={props.busy}
                  value={values[f] ?? ""}
                  onChange={set(f)}
                />
                <Button variant="quiet" iconOnly aria-label={shown ? "Hide password" : "Show password"} aria-pressed={shown} className={s.revealButton} onClick={() => setShown((v) => !v)}>
                  {shown ? <EyeOff /> : <Eye />}
                </Button>
              </span>
            ) : (
              <Input
                type="text"
                autoComplete={f === "otp" ? "one-time-code" : "off"}
                inputMode={f === "otp" ? "numeric" : undefined}
                autoFocus={i === 0}
                disabled={props.busy}
                value={values[f] ?? ""}
                onChange={set(f)}
              />
            )}
          </Field>
        ))}
        <Field
          label="Authenticator secret (optional)"
          description={
            props.code
              ? "The setup key or otpauth:// link from the site's two-factor settings, instead of the code: saved to Vault with this site's login, so fleetd fills codes itself."
              : "The setup key or otpauth:// link from the site's two-factor settings: saved with the login, so fleetd fills codes itself."
          }
          error={secretProblem}
        >
          <SecretInput aria-label="authenticator secret" disabled={props.busy} value={values.totp ?? ""} onChange={set("totp")} />
        </Field>
        {props.code ? null : <Checkbox label="Securely save to Vault" checked={save} disabled={props.busy} onCheckedChange={(c) => setSave(c === true)} />}
        {props.failed === undefined ? null : (
          <p role="alert" className={s.outcome}>
            <Text size="sm" tone="danger">
              {props.failed}
            </Text>
          </p>
        )}
        {/* Enter in a field submits. */}
        <button type="submit" hidden aria-hidden tabIndex={-1} />
      </form>
    </Dialog>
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
function CommandDetail({ argv }: { argv: readonly string[] }) {
  const [open, setOpen] = useState(false);
  const Icon = open ? ChevronDown : ChevronRight;
  return (
    <>
      <button type="button" className={s.fold} aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon className={s.chevron} aria-hidden />
        <Text size="xs" tone="inherit">
          {open ? "Hide command" : "Show command"}
        </Text>
      </button>
      {open ? (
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

/** A proposed project, as it would be made: its repo or none and its folder. The machine is the card's own line. */
function ProposalDetail({ made }: { made: Proposal }) {
  return (
    <dl className={s.facts} data-proposal="">
      <Text as="dt" size="sm" tone="quiet">
        Repo
      </Text>
      <Text as="dd" size="sm">
        {made.repo === undefined ? (
          "None"
        ) : (
          <InlineCode>
            <Exact text={made.repo} ltr />
          </InlineCode>
        )}
      </Text>
      <Text as="dt" size="sm" tone="quiet">
        Folder
      </Text>
      <Text as="dd" size="sm">
        <InlineCode>
          <Exact text={made.path} ltr />
        </InlineCode>
      </Text>
    </dl>
  );
}

function ApprovalItem({ item, read, asker }: { item: CommandApprovalItem; read: number | undefined; asker: string | undefined }) {
  const live = useLive();
  const machines = useMachines();
  const { call } = useDataLayer();
  const machine = machines[item.machineId]?.name ?? item.machineId;
  const section = useRef<HTMLElement>(null);
  const key = useKey(item.requestId);
  const { local, shown, busy, failed, confirming, setConfirming, run, refocus, focused } = useSent(key, item, read, machine, section);
  const outcome = approvalOutcome(shown);
  const offline = approvalOffline(shown.state, live);
  const { gated, permission } = item;
  const preview = permission?.preview;
  // The approval checker judged it first: why it asks, or why it refused it (the person may approve it anyway).
  const checker = permission?.checker;
  const blocked = checker?.verdict === "block";
  const warning = blocked ? { text: "Blocked by the safety check", tone: "danger" as const } : preview === undefined ? undefined : actionWarning(preview.action);
  // A lead's proposal for a new project: the card says what approving it makes.
  const made = preview === undefined ? undefined : proposal(preview);
  // A first visit to a site: approving it allows the site from then on.
  const site = gated === undefined && preview === undefined ? permission?.site : undefined;
  const words = blocked ? blockedWords : site !== undefined ? siteWords : preview === undefined ? undefined : made !== undefined ? proposalWords : answerWords(preview.action);
  const confirm = useRef<HTMLDivElement>(null);
  const approveButton = useRef<HTMLButtonElement>(null);
  const canAnswer = live && !busy && shown.state === "open";

  const answer = (decision: "approve" | "deny"): void => {
    setConfirming(false);
    run(decision, async () => {
      const out = await call("approval_answer", { requestId: item.requestId, decision });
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
          {made !== undefined ? "New bot" : preview !== undefined ? `${actionWords(preview.action)} · ${actionPlace(preview)}` : site !== undefined ? "First visit" : gated === undefined ? "Permission" : "Command"}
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
            : made !== undefined
              ? (
                  <>
                    {marks(`${who} wants to create the bot “`)}
                    <Exact text={made.title} />”
                  </>
                )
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
          gated?.cwd,
          ...(gated?.secretEnv ?? []).flatMap((e) => [e.name, e.secretKey]),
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
        {made !== undefined ? <ProposalDetail made={made} /> : null}
        {preview !== undefined ? <PreviewDetail preview={preview} /> : null}
        {gated === undefined && permission !== undefined && preview === undefined ? (
          <Code code={permission.summary} bare>
            {marks(permission.summary, true)}
          </Code>
        ) : null}
        {made === undefined ? (
          <Text size="xs" tone="quiet">
            on {machine}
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
        ) : null}
        {gated === undefined
          ? null
          : secretEnvLines(gated).map((line) => (
              <Text key={line} size="xs" tone="quiet">
                {prose(line)}
              </Text>
            ))}
        {gated === undefined ? null : <CommandDetail key={item.requestId} argv={gated.argv} />}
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
            {preview === undefined ? `Run this on ${machine}? It can't be undone.` : confirmWords(preview).question}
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
