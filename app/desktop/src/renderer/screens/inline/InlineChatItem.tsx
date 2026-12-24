// The only two things in a lead chat that aren't messages, because a message can't carry them safely: a secret the
// person types (it never enters the transcript) and a risky command the person approves or denies. F3's chat list
// renders this for a message with an `item`. The item comes from E1's layer, which re-reads it when the hub
// re-emits its chat.message; the only state here is what the person just did, until the hub's next read of it.
// Once answered, an item folds to one line that opens back up to the whole card.
import { ChevronRight, Lock } from "lucide-react";
import { Fragment, Suspense, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type InputHTMLAttributes, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import type { ChatItem, CommandApprovalItem, Machine, SecretRequestItem, SecureInput, SignInField, SignInForm, ToolPreview } from "../../../shared/contracts";
import type { HubError } from "../../../shared/hub";
import type { PickedSignIn } from "../../../shared/signInPicker";
import { Button, Code, cx, InlineCode, preloadable, preloadWhenIdle } from "../../ui";
import { useActable, useCloudTeam, useData, useDataLayer, useReadOf, useToolQuery } from "../../src/data/react";
import { Exact, HiddenWarning, marks } from "./Exact";
import { OpenedFromLabel, patchLocal, useLocal, type Failed } from "./local";
import { prose } from "./prose";
import { Media } from "../chat/blocks/Media";
import { answerWords, blockedWords, confirmStep, confirmWords } from "./toolPreview";
import { googleAsk, textStart } from "../../../shared/googleAsk";
import { unquoted } from "../../../shared/hidden";
import { proposal } from "../../../shared/proposal";
import { machineLabel } from "../../../shared/providers";
import { useOther, WaitsOn } from "./waitsOn";
import { GoogleAskDetail, GoogleAskHead } from "./GoogleAskDetail";
import { Ask, Decide, Quote, Said, Title, Toggle, type Sign } from "./Ask";
import { readCall, type CallView } from "../../../shared/toolCall";
import a from "./Ask.module.css";
import g from "./GoogleAsk.module.css";
import {
  approvalOffline,
  approvalOutcome,
  approvalTitle,
  siteWords,
  codeOnly,
  failureLine,
  needsConfirm,
  offlineLine,
  secretOutcome,
  secretSource,
  secretTarget,
  secretTitle,
  shellLine,
  shellWord,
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

/** The form a sign-in card opens, a dialog: loaded once the chat has shown, or when it first opens. */
const SignInForm = preloadable(() => import("./SignInForm").then((m) => m.SignInForm));
/** A proposed bot's card: few chats have one, so its code comes after the first chat, and an empty card holds its place. */
const BotItem = preloadable(() => import("./BotItem").then((m) => m.BotItem));
/** A sign-in's "Save to Vault": the box's code comes after the first chat too. */
const Checkbox = preloadable(() => import("../../ui/primitives/Choice").then((m) => m.Checkbox));
preloadWhenIdle(SignInForm, BotItem, Checkbox);
export const preloadBotItem = (): Promise<unknown> => BotItem.preload();

/** Machines with the live feed's status, which is newer than the snapshot's. */
export const useMachines = (): Readonly<Record<string, Machine>> => {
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

/** Every request the hub holds, newest first; one read shared by all the items, refetched on request.* events. */
const REQUESTS = { limit: 100 } as const;

export const useLive = (): boolean => useData((d) => d.fresh && d.hub.phase === "live");

/**
 * Whether an item can be answered now: connected, and after a reconnect only once the requests are read again, since
 * another device may have answered it meanwhile. Its buttons wait for that; only a lost link says offline.
 */
export const useAnswerable = (): boolean => useActable("requests_list", REQUESTS);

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
export const useKey = (requestId: string): string => useData((d) => `${d.hub.phase === "unpaired" ? "" : d.hub.hub}/${requestId}`);

/**
 * What the person did (an answer the hub accepted, a failed one, an Approve waiting for its second key) bridges the
 * gap until the hub's truth arrives: the first requests read that went out after it landed. Once that read is in,
 * an accepted answer goes whatever the read says (approved, open again, failed), and a failure or a waiting Approve
 * goes unless the item is still open. A failure is one plain line, and only while the item is open.
 *
 * The controls are disabled while an answer is on its way, which drops keyboard focus; `refocus` says it was in the
 * card, so the folded line (or Retry) takes it back once the answer lands, and `focused` clears it.
 */
export const useSent = <T extends { readonly state: string }>(key: string, item: T, read: number | undefined, machine: string, section: RefObject<HTMLElement | null>) => {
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
      // Gone on elsewhere while it was on its way (the composer, another card): focus stays there.
      const at = document.activeElement;
      if (at !== null && at !== document.body && section.current?.contains(at) !== true) patchLocal(key, { refocus: false });
      patchLocal(key, out.ok ? { busy: false, acting: null, after, sent: out.sent } : { busy: false, acting: null, after, failed: { action, code: out.error.code, failure: failureLine(action, out.error, machine) } });
    });
  };
  // Open as this window shows it: it stays a card here once it is answered.
  useEffect(() => {
    if (open && !local.stay) patchLocal(key, { stay: true });
  }, [open, local.stay, key]);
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
    stay: local.stay,
  };
};

/** `asker`: the project's name, for an integration's card ("Ada wants to send an email"); `face`: its picture beside that line. */
export function InlineChatItem({ item: posted, asker, face }: { item: ChatItem; asker?: string | undefined; face?: ReactNode }) {
  const requests = useToolQuery("requests_list", REQUESTS);
  const listed = requests.data?.requests.find((r) => r.requestId === posted.requestId);
  const item = withRequest(posted, listed);
  const other = useOther(listed?.for);
  // A read says something about this request only if it lists it (it holds the hub's newest 100).
  const read = useReadOf("requests_list", REQUESTS);
  const fresh = listed === undefined ? undefined : read;
  const made = item.kind === "command_approval" && item.permission?.preview !== undefined ? proposal(item.permission.preview) : undefined;
  return (
    <WaitsOn value={other}>
      {item.kind === "secret_request" ? (
        item.secureInput?.signIn !== undefined ? (
          <SignInItem item={item} asker={asker} face={face} input={item.secureInput} signIn={item.secureInput.signIn} read={fresh} />
        ) : (
          <SecretItem item={item} read={fresh} asker={asker} face={face} />
        )
      ) : made !== undefined ? (
        <Suspense fallback={<div className={s.botPlace} />}>
          <BotItem item={item} made={made} read={fresh} />
        </Suspense>
      ) : (
        <ApprovalItem item={item} read={fresh} asker={asker} face={face} />
      )}
    </WaitsOn>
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

/**
 * The card; once answered, the same card with how it went where its answers were, so nothing around it moves. One that
 * was answered before it was ever shown here is one folded line, with the card under it when opened.
 */
function Shell({
  ref,
  label,
  requestId,
  outcome,
  stay,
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
  /** It was open here: answered, it stays the card it was. */
  stay: boolean;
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
  const kept = outcome !== undefined && stay;
  // Its answers are gone: focus stays in the card, on what opens more of it.
  useLayoutEffect(() => {
    if (!kept || !refocus) return;
    (ref.current?.querySelector<HTMLElement>("[aria-expanded], summary") ?? ref.current)?.focus();
    onFocused();
  }, [kept, refocus, ref, onFocused]);
  if (outcome === undefined || kept) {
    return (
      // Focusable from script (a jump to what the lead waits on), not a tab stop of its own: Tab reaches its controls.
      <section ref={ref} tabIndex={-1} className={g.card} data-request={requestId} data-answered={kept || undefined} aria-label={label} onKeyDown={onKeyDown}>
        {children}
      </section>
    );
  }
  if (opened)
    return (
      <section ref={ref} className={cx(g.card, v.sysCard)} data-request={requestId} aria-label={`${label}: ${about}${site === undefined ? "" : ` (${site})`}`}>
        {children}
      </section>
    );
  return (
    <section ref={ref} className={cx(s.answered, v.sys, open && v.sysOpen)} data-request={requestId} data-system-line="" aria-label={`${label}: ${about}${site === undefined ? "" : ` (${site})`}`}>
      <Folded outcome={outcome} open={open} onToggle={onToggle} focus={refocus} onFocused={onFocused} />
      {open ? <div className={cx(g.card, v.sysCard)}>{children}</div> : null}
    </section>
  );
}

/** Why nothing can be answered now, a failed answer with its Retry in the answers' place, or how it went. */
const sayFailed = (failed: Failed | null): string | undefined => failed?.failure.text;

/** A line of a waiting card, kept as it was once the card is answered. */
function useWhileOpen(now: string | undefined, outcome: Outcome | undefined): string | undefined {
  const [had, setHad] = useState(now);
  if (outcome === undefined && had !== now) setHad(now);
  return outcome === undefined ? now : had;
}

/**
 * The hub's line about a request (why it is open again, why it didn't run). A card that stays where it was answered
 * keeps the line it had; one that comes with the answer is said with how it went, so the card stays as high.
 */
function useNote(item: { readonly note?: string }, outcome: Outcome | undefined, stay: boolean): { note: string | undefined; went: string | undefined } {
  const now = item.note?.trim() === "" ? undefined : item.note;
  const had = useWhileOpen(now, outcome);
  if (outcome === undefined || !stay) return { note: now, went: outcome?.text };
  return { note: had, went: now === undefined || now === had ? outcome.text : /^not (run|saved)\b/iu.test(now) ? `N${now.slice(1)}` : `${outcome.text}: ${now}` };
}

/** In the place of the answer that failed. Takes focus as it shows, when the answer that failed was the person's: Retry is where the button they pressed was. */
function Retry({ no = false, focus, onFocused, disabled, onClick }: { no?: boolean; focus: boolean; onFocused: () => void; disabled: boolean; onClick: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!focus) return;
    button.current?.focus();
    onFocused();
  }, [focus, onFocused]);
  return (
    <Button ref={button} variant={no ? "quiet" : "primary"} disabled={disabled} onClick={onClick}>
      Retry
    </Button>
  );
}

/** One field at the sheet's foot, edge to edge. `name`: what it is saved as, before it on its line. */
function Line({ name, ...input }: { name?: string | undefined } & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label className={a.line}>
      {name === undefined ? null : (
        <code>
          <Exact text={name} ltr />=
        </code>
      )}
      <input autoComplete="off" spellCheck={false} {...input} />
    </label>
  );
}

/** One short assurance beside the answers. */
export const sealed = (text: string) => (
  <span className={a.sealed}>
    <Lock aria-hidden />
    {text}
  </span>
);

/** Ends a secret request for good, nothing given (`sign_in_dismiss`): who asked hears the person skipped it. */
const end = async (layer: ReturnType<typeof useDataLayer>, requestId: string) => {
  const out = await layer.call("sign_in_dismiss", { requestId });
  if (!out.ok) return out;
  const by = out.output.request.answeredBy;
  return { ok: true, sent: { state: "withdrawn", ...(by === undefined ? {} : { by }) } } as const;
};

/** Dots for a value that was given, always as many: nothing about it shows, its length either. */
const GIVEN = "••••••••••••";

function SecretItem({ item, read, asker, face }: { item: SecretRequestItem; read: number | undefined; asker: string | undefined; face?: ReactNode }) {
  const input = item.secureInput;
  const cloud = useCloudTeam();
  const layer = useDataLayer();
  const machines = useMachines();
  const live = useLive();
  const answerable = useAnswerable();
  const target = secretTarget(machines, item, live);
  const section = useRef<HTMLElement>(null);
  const key = useKey(item.requestId);
  const { local, shown, busy, failed, run, refocus, focused, stay } = useSent(key, item, read, target.ok ? target.machine : "the machine", section);
  const outcome = secretOutcome(shown);
  const { note, went } = useNote(item, outcome, stay);
  const draft = local.draft;
  // Answered here or elsewhere, or withdrawn: what was typed for it goes.
  useEffect(() => {
    if (outcome !== undefined && draft !== "") patchLocal(key, { draft: "" });
  }, [outcome, draft, key]);

  // The value goes from the field to main, which seals it, and is dropped here once the save succeeds; a failed save
  // keeps it, so Retry sends it again without pasting. Sealed to the workspace's key when the request names it, so the
  // vault keeps it and delivers it wherever its agents run (an order's in each repo checkout); else to the machine's.
  const save = (): void => {
    if (!target.ok || !answerable || busy || draft === "") return;
    run("save", async () => {
      const out = await window.fleetd.secret.submit(layer.hub, { requestId: item.requestId, boxPubKey: item.sealTo ?? target.boxPubKey, value: draft });
      if (!out.ok) return out;
      patchLocal(key, { draft: "" });
      return { ok: true, sent: { state: "stored", fingerprint: out.fingerprint } };
    });
  };

  // A workspace from before it takes none but a sign-in's: no Skip then.
  const skips = useData((d) => d.features.includes("secret_skip"));
  const skip = (): void => {
    if (answerable && !busy) run("skip", () => end(layer, item.requestId));
  };

  const [, , , path] = /^(env|file):([^:]+):(\/.*)$/u.exec(item.sink) ?? [];
  // Kept with one order's variables: its agents get it, and it goes when the order closes.
  const order = /^order:[^:]+:(W\d+)$/u.exec(item.sink)?.[1];
  const orderTitle = useData((d) => (order === undefined ? undefined : d.orders?.[order]?.title));
  const can = target.ok && answerable && !busy;
  const retry = failed?.failure.retry === true && failed.action !== "skip" && draft !== "";
  const cannot = useWhileOpen(target.ok || "offline" in target ? undefined : `${target.message} ${target.fix}`, outcome);
  return (
    <Shell ref={section} stay={stay} label={input === undefined ? "Secret for the lead" : "Secure input"} requestId={item.requestId} outcome={outcome} about={secretTitle(item)} site={input?.site.domain} refocus={refocus} onFocused={focused} open={local.open} onToggle={() => patchLocal(key, { open: !local.open })}>
      <Ask
        who={asker ?? "The lead"}
        face={face}
        wants={input === undefined ? <>needs a secret{target.ok ? <> on <Name text={target.machine} /></> : null}</> : <>needs your <Quote text={input.label} /> for <Quote text={input.site.name} /></>}
        notes={
          <>
            <HiddenWarning fields={[item.name, target.ok ? target.where : undefined, orderTitle, input?.site.name, input?.site.domain, input?.label]} lines={[item.text, note, input?.why]} />
            {note === undefined ? null : <p className={a.note}>{prose(note)}</p>}
            {cannot === undefined ? null : <p className={a.note} data-tone="warning">{cannot}</p>}
          </>
        }
        bar={input === undefined ? undefined : <Address domain={input.site.domain} />}
        fields={
          <div className={a.fields}>
            {input !== undefined ? null : order !== undefined ? (
              <p className={a.file}>
                <span>
                  For the agents of {orderTitle === undefined ? "one order" : <Quote text={orderTitle} />}, until it closes
                </span>
              </p>
            ) : (
              <p className={a.file}>
                <code>
                  <Exact text={path ?? item.name} ltr />
                </code>
              </p>
            )}
            <Line
              name={input !== undefined ? undefined : item.envName}
              type="password"
              aria-label={input === undefined ? "Secret value" : input.label}
              placeholder={outcome !== undefined ? (shown.state === "stored" ? GIVEN : "") : input === undefined ? "Paste it here" : "Type it here"}
              disabled={!target.ok || !live || busy || outcome !== undefined}
              value={outcome === undefined ? draft : ""}
              onChange={(e) => patchLocal(key, { draft: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  e.stopPropagation();
                  save();
                }
              }}
            />
          </div>
        }
        decide={
          outcome !== undefined ? (
            <Decide said={went} />
          ) : !live ? (
            <Decide said={offlineLine("secret", cloud)} />
          ) : (
            <Decide said={busy ? (local.acting === "skip" ? "Skipping…" : input === undefined ? "Saving…" : "Filling it in…") : sayFailed(failed)} tone={failed === null ? "quiet" : "danger"}>
              {retry ? (
                <Retry focus={refocus} onFocused={focused} disabled={!can} onClick={save} />
              ) : (
                <Button variant="primary" disabled={draft === "" || !can} onClick={save}>
                  {input === undefined ? "Save secret" : "Fill it in"}
                </Button>
              )}
              {!skips ? null : failed?.action === "skip" ? (
                <Retry no focus={refocus} onFocused={focused} disabled={busy || !answerable} onClick={skip} />
              ) : (
                <Button variant="quiet" disabled={busy || !answerable} onClick={skip}>
                  Skip
                </Button>
              )}
            </Decide>
          )
        }
        aside={target.ok ? sealed("Never shown in the chat") : undefined}
      >
        <Said text={input?.why ?? item.text} draw={input === undefined ? prose : marks} />
      </Ask>
    </Shell>
  );
}

/** A name fleetd knows, in its own sentence. */
function Name({ text }: { text: string }) {
  return (
    <span className={g.account} data-sent="">
      <Exact text={text} ltr />
    </span>
  );
}

/** Where it goes, as a browser shows it: the real address, never the name the site gives itself. */
function Address({ domain }: { domain: string }) {
  return (
    <p className={a.address}>
      <Lock aria-hidden />
      <code>
        <Exact text={domain} ltr />
      </code>
    </p>
  );
}

const FIELD_WORDS: Record<SignInField, string> = { username: "Email or username", password: "Password", otp: "Code" };

/**
 * A sign-in (request_sign_in): the site's own login on the card. What is typed goes from its fields to main, which
 * seals it to the workspace's key, and is dropped once it is sent; it never enters the chat or this item.
 * "Save to Vault" is on by default: the workspace keeps the login for that site, and the next sign-in fills
 * by itself. "Other ways" opens the form with 1Password and the login's authenticator secret (SignInForm.tsx).
 */
function SignInItem({ item, input, signIn, read, asker, face }: { item: SecretRequestItem; input: SecureInput; signIn: SignInForm; read: number | undefined; asker: string | undefined; face?: ReactNode }) {
  const cloud = useCloudTeam();
  const layer = useDataLayer();
  const live = useLive();
  const answerable = useAnswerable();
  const section = useRef<HTMLElement>(null);
  const key = useKey(item.requestId);
  const { local, shown, busy, failed, run, refocus, focused, stay } = useSent(key, item, read, "the agent's machine", section);
  const outcome = secretOutcome(shown);
  const { note, went } = useNote(item, outcome, stay);
  const [opened, setOpen] = useState(false);
  const [values, setValues] = useState<SignInDraft>({});
  const [keep, setKeep] = useState(true);
  // What failed was sent from the form of other ways, so the card's own fields hold nothing to send again.
  const [fromForm, setFromForm] = useState(false);
  // Answered here or elsewhere: the form closes, and what was typed goes.
  const open = opened && outcome === undefined;
  const done = outcome !== undefined;
  if (done && Object.keys(values).length > 0) setValues({});
  const code = codeOnly(signIn.fields);
  const asks = signInAsks(signIn.fields);
  const sealTo = item.sealTo;

  const submit = (values: SignInDraft | PickedSignIn, save: boolean, form = false): void => {
    if (sealTo === undefined || !answerable || busy) return;
    setFromForm(form);
    run("fill", async () => {
      const out = await window.fleetd.secret.submit(layer.hub, { requestId: item.requestId, boxPubKey: sealTo, value: JSON.stringify(values), save });
      if (!out.ok) return out;
      setOpen(false);
      setValues({});
      return { ok: true, sent: { state: "stored", fingerprint: out.fingerprint } };
    });
  };
  const ready = signInReady(asks, values);
  const send = (): void => {
    if (!ready) return;
    const out = signInSend(asks, values, keep, code);
    submit(out.values, out.save);
  };
  // Ends it for good, nothing filled: the agent that asked hears it was dismissed.
  const dismiss = (): void => {
    if (!answerable || busy) return;
    run("dismiss", async () => {
      const out = await end(layer, item.requestId);
      if (out.ok) {
        setOpen(false);
        setValues({});
      }
      return out;
    });
  };

  const can = answerable && !busy && sealTo !== undefined;
  return (
    <Shell ref={section} stay={stay} label={input.label} requestId={item.requestId} outcome={outcome} about={secretTitle(item)} site={input.site.domain} refocus={refocus} onFocused={focused} open={local.open} onToggle={() => patchLocal(key, { open: !local.open })}>
      <Ask
        who={asker ?? "The lead"}
        face={face}
        wants={code ? <>needs the code <Quote text={input.site.name} /> sent you</> : <>needs you to sign in to <Quote text={input.site.name} /></>}
        notes={
          <>
            <HiddenWarning fields={[input.site.name, input.site.domain, input.label]} lines={[input.why, note]} />
            {note === undefined ? null : <p className={a.note}>{prose(note)}</p>}
          </>
        }
        bar={<Address domain={input.site.domain} />}
        fields={
            <div className={cx(a.fields, a.login)}>
              {asks.map((f) => (
                <Line
                  key={f}
                  type={f === "password" ? "password" : "text"}
                  aria-label={FIELD_WORDS[f]}
                  placeholder={outcome === undefined ? FIELD_WORDS[f] : shown.state === "stored" ? GIVEN : ""}
                  inputMode={f === "otp" ? "numeric" : undefined}
                  autoComplete={f === "otp" ? "one-time-code" : "off"}
                  disabled={sealTo === undefined || !live || busy || outcome !== undefined}
                  value={done ? "" : values[f] ?? ""}
                  onChange={(e) => setValues((was) => ({ ...was, [f]: e.target.value }))}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
                    e.preventDefault();
                    send();
                  }}
                />
              ))}
            </div>
        }
        decide={
          outcome !== undefined ? (
            <Decide said={went} />
          ) : !live ? (
            <Decide said={offlineLine("secret", cloud)} />
          ) : sealTo === undefined ? (
            <Decide said="This workspace can't take a sign-in form yet. Update fleetd on the workspace's machine." tone="warning" />
          ) : (
            <Decide said={busy ? (local.acting === "dismiss" ? "Dismissing…" : "Signing in…") : open ? undefined : sayFailed(failed)} tone={failed === null ? "quiet" : "danger"}>
              {failed !== null && failed.action !== "dismiss" && !open && ready && !fromForm ? (
                <Retry focus={refocus} onFocused={focused} disabled={!can} onClick={send} />
              ) : (
                <Button variant="primary" disabled={!can || !ready} onClick={send}>
                  {code ? "Fill it in" : "Sign in"}
                </Button>
              )}
              {failed?.action === "dismiss" && !open ? (
                <Retry no focus={refocus} onFocused={focused} disabled={!can} onClick={dismiss} />
              ) : (
                <Button variant="quiet" disabled={!can} onClick={dismiss}>
                  Dismiss
                </Button>
              )}
            </Decide>
          )
        }
        aside={
          code || busy || outcome !== undefined ? undefined : (
            <Suspense fallback={null}>
              <Checkbox label="Save to Vault" checked={keep} disabled={!can} onCheckedChange={(c) => setKeep(c === true)} />
            </Suspense>
          )
        }
        end={
          outcome !== undefined ? undefined : (
            <button type="button" className={a.toggle} disabled={!can} onClick={() => setOpen(true)}>
              Other ways
              <ChevronRight aria-hidden />
            </button>
          )
        }
      >
        <Said text={input.why} draw={marks} />
      </Ask>
      {open ? (
        <Suspense fallback={null}>
          <SignInForm
            title={`${code ? "Code for" : "Sign in to"} “${unquoted(input.site.name)}”`}
            domain={input.site.domain}
            why={input.why}
            asks={asks}
            code={code}
            busy={busy}
            failed={failed?.failure.text}
            onClose={() => setOpen(false)}
            onSubmit={(values, save) => submit(values, save, true)}
          />
        </Suspense>
      ) : null}
    </Shell>
  );
}

/** A reason as one sentence: its own final stop, or one added. */
const sentence = (text: string): string => (/[.!?]$/u.test(text.trim()) ? text.trim() : `${text.trim()}.`);

/**
 * A keydown from a control inside the card does what that control does: Enter on Deny denies, on a disclosure it opens
 * it, and on a text that scrolls it does nothing.
 */
export const fromControl = (e: KeyboardEvent<HTMLElement>): boolean =>
  e.target !== e.currentTarget && (e.target as HTMLElement).closest("button, input, textarea, select, a, summary, pre, [role=button]") !== null;

/** The call as it goes out, whole: under the card’s own words, for who wants to check them. Opening it answers nothing. */
function Everything({ preview }: { preview: ToolPreview }) {
  return (
    <details className={g.everything}>
      <summary>
        Everything it sends
        <ChevronRight aria-hidden />
      </summary>
      <Code code={preview.input} bare>
        {marks(preview.input, true)}
      </Code>
    </details>
  );
}

/**
 * A gated command, exactly as it runs. Each word isolated, so a right-to-left word can't swap the order its
 * neighbours read in; a word's line breaks show as lines.
 */
function CommandCode({ argv }: { argv: readonly string[] }) {
  return (
    <Code code={shellLine(argv)} bare>
      {argv.map((word, i) => (
        <Fragment key={i}>
          {i === 0 ? null : " "}
          <Exact text={shellWord(word)} lines ltr />
        </Fragment>
      ))}
    </Code>
  );
}

const Mono = ({ text }: { text: string }) => (
  <InlineCode>
    <Exact text={text} ltr />
  </InlineCode>
);

/** One text as the bot wrote it, its start alone while it is long. */
function Long({ text, lines = false }: { text: string; lines?: boolean }) {
  const [all, setAll] = useState(false);
  const start = textStart(text);
  return (
    <>
      {all || start === undefined ? marks(text, lines) : marks(start, lines)}
      {start === undefined ? null : (
        <>
          {all ? " " : "… "}
          <button type="button" className={g.more} aria-expanded={all} onClick={() => setAll(!all)}>
            {all ? "Show less" : "Show all"}
          </button>
        </>
      )}
    </>
  );
}

/** What a call to another connection's tool sends: whom it goes to, its title and text, and the rest by name. */
function CallSheet({ call: c }: { call: CallView }) {
  return (
    <>
      {c.to.length === 0 ? null : (
        <div className={g.lines}>
          {c.to.map((t) => (
            <p key={t.word}>
              <span className={g.quiet}>{t.word} </span>
              {t.values.map((one, i) => (
                <Fragment key={i}>
                  {i === 0 ? null : ", "}
                  <Exact text={one} />
                </Fragment>
              ))}
            </p>
          ))}
        </div>
      )}
      {c.title === undefined ? null : (
        <Title>
          <Long text={c.title} />
        </Title>
      )}
      {c.text === undefined ? null : (
        <div className={g.words}>
          <Long text={c.text} lines />
        </div>
      )}
      {c.rest.length === 0 && c.more === 0 ? null : (
        <p className={cx(a.rest, c.title === undefined && c.text === undefined && a.restLarge)}>
          {c.rest.map((r) => (
            <span key={r.name}>
              <span className={g.quiet}>
                <Exact text={`${r.name.charAt(0).toUpperCase()}${r.name.slice(1).replaceAll("_", " ")}`} />{" "}
              </span>
              <Exact text={r.value} />
            </span>
          ))}
          {c.more === 0 ? null : <span className={g.quiet}>{c.rest.length === 0 && c.to.length === 0 ? "Too much to show here" : `and ${String(c.more)} more`}</span>}
        </p>
      )}
    </>
  );
}

const money = (t: { readonly amount: string; readonly currency: string }): string => {
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency: t.currency }).format(Number(t.amount));
  } catch {
    return `${t.amount} ${t.currency}`;
  }
};

/** Tools that change one file: the file is what the card is about. */
const FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

const field = (input: unknown, name: string): string | undefined => {
  const value = typeof input === "object" && input !== null ? (input as Record<string, unknown>)[name] : undefined;
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
};

function ApprovalItem({ item, read, asker, face }: { item: CommandApprovalItem; read: number | undefined; asker: string | undefined; face?: ReactNode }) {
  const cloud = useCloudTeam();
  const live = useLive();
  const answerable = useAnswerable();
  const machines = useMachines();
  const { call } = useDataLayer();
  const target = item.taskGated;
  const machine = target === undefined ? machineLabel(machines, item.machineId) : target.machineName === target.machineId ? target.machineId : `${target.machineName} (${target.machineId})`;
  const section = useRef<HTMLElement>(null);
  const key = useKey(target === undefined ? item.requestId : `${item.requestId}/${target.confirmationId}`);
  const { local, shown, busy, failed, confirming, setConfirming, run, refocus, focused, stay } = useSent(key, item, read, machine, section);
  const [opened, setOpened] = useState(false);
  const outcome = approvalOutcome(shown);
  const { note, went } = useNote(item, outcome, stay);
  const offline = approvalOffline(shown.state, live, cloud);
  const { permission, purchase } = item;
  const gated = target ?? item.gated;
  const preview = permission?.preview;
  // A call through Google shows what goes out and to whom; it runs on no machine of theirs.
  const ask = useMemo(() => (preview === undefined ? undefined : googleAsk(preview)), [preview]);
  // The approval checker judged it first: why it asks, or why it refused it (the person may approve it anyway).
  const checker = permission?.checker;
  const blocked = checker?.verdict === "block";
  // A first visit to a site: approving it allows the site from then on.
  const site = gated === undefined && preview === undefined ? permission?.site : undefined;
  const words = blocked
    ? blockedWords
    : site !== undefined
      ? siteWords
      : purchase !== undefined
        ? { yes: `Pay ${money(purchase.total)}`, no: "Don't pay" }
        : ask ?? (preview === undefined ? { yes: item.note === undefined ? "Approve" : "Approve again", no: "Deny" } : answerWords(preview.action));
  const confirm = useRef<HTMLDivElement>(null);
  const approveButton = useRef<HTMLButtonElement>(null);
  const canAnswer = answerable && !busy && shown.state === "open";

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

  // What runs, whole: a prompt's summary is a command's first line, or a file whose change is in the input.
  const input = permission?.input;
  const whole = permission === undefined ? "" : permission.toolName === "Bash" ? field(input, "command") ?? permission.summary : input === undefined ? permission.summary : `${permission.summary}\n${JSON.stringify(input, null, 2)}`;
  const who = asker ?? "The lead";
  const verb = outcome === undefined ? "wants" : "asked";
  const on = (
    <>
      {" "}
      on <Name text={machine} />
    </>
  );
  // What it is about: its sentence after the bot's name, its sheet, what fleetd knows of it, and what opens behind it.
  const about = ((): { wants: ReactNode; sign?: Sign | undefined; sheet: ReactNode; facts?: ReactNode; show?: string; opened?: ReactNode } => {
    if (gated !== undefined) {
      const secrets = item.gated?.secretEnv ?? [];
      return {
        wants: <>{verb} to run a command{on}</>,
        sign: gated.class === "irreversible" ? "undo" : gated.class === "money" ? "money" : "secret",
        sheet: <Said text={gated.reason} draw={prose} />,
        facts:
          gated.cwd === undefined && secrets.length === 0 ? undefined : (
            <>
              {gated.cwd === undefined ? "Runs" : <>Runs in <Mono text={gated.cwd} /></>}
              {secrets.map((e, i) => (
                <Fragment key={e.name}>
                  {i === 0 ? " with the secret " : " and "}
                  <Mono text={secretSource(e)} /> as <Mono text={e.name} />
                </Fragment>
              ))}
            </>
          ),
        show: "command",
        opened: (
          <>
            <CommandCode argv={gated.argv} />
            <p className={a.note}>{`Stops after ${String(Math.ceil(gated.timeoutSec / 60))} min`}</p>
          </>
        ),
      };
    }
    if (preview !== undefined) {
      if (preview.action === "confirm") {
        const step = confirmStep(preview);
        return {
          wants: <>{verb} to click a button on <Quote text={step.site} /></>,
          sign: "click",
          sheet: (
            <>
              {permission?.screenshot === undefined ? null : (
                <div className={a.shot}>
                  <Media media={{ attachmentId: permission.screenshot, caption: "What the page shows" }} clip={false} />
                </div>
              )}
              <Title>“{marks(unquoted(step.button))}”</Title>
              {step.does.trim() === "" ? null : <p className={g.large}>“{prose(unquoted(step.does.trim()))}”</p>}
            </>
          ),
          show: "details",
          opened: <Code code={preview.input} bare>{marks(preview.input, true)}</Code>,
        };
      }
      const signs = { send: "send", write: "write", delete: "undo", share: "access", spend: "money" } as const;
      return {
        wants: <>{verb} to use <Mono text={preview.tool} /> {preview.account === undefined ? "on" : "as"} <Name text={preview.account ?? preview.server} /></>,
        sign: signs[preview.action],
        sheet: <CallSheet call={readCall(preview.input)} />,
        show: "everything",
        opened: <Code code={preview.input} bare>{marks(preview.input, true)}</Code>,
      };
    }
    if (purchase !== undefined)
      return {
        wants: <>{verb} to pay <Quote text={purchase.shop.name} /> on <Name text={purchase.shop.domain} /></>,
        sign: "money",
        sheet: (
          <>
            <Title sum>{money(purchase.total)}</Title>
            <div className={a.items}>
              {purchase.items.map((one, i) => (
                <p key={i}>
                  <span>
                    {one.quantity === undefined || one.quantity === 1 ? null : `${String(one.quantity)} × `}
                    <Exact text={one.name} />
                  </span>
                  {one.amount === undefined ? null : <span>{money({ amount: one.amount, currency: purchase.total.currency })}</span>}
                </p>
              ))}
            </div>
          </>
        ),
        facts: purchase.card.label === undefined ? undefined : <>Paid with <Exact text={purchase.card.label} /></>,
      };
    if (item.secureInput !== undefined)
      return {
        wants: <>{verb} to fill in your <Quote text={item.secureInput.label} /> on <Name text={item.secureInput.site.domain} /></>,
        sign: "secret",
        sheet: <Said text={item.secureInput.why} draw={marks} />,
        facts: "Comes from 1Password and stays out of the chat",
      };
    if (permission === undefined) return { wants: outcome === undefined ? "needs your OK" : "asked for your OK", sheet: <Title>It didn't say what for</Title> };
    const command = permission.toolName === "Bash";
    const detail = {
      show: command ? "command" : "details",
      opened: <Code code={whole} bare>{marks(whole, true)}</Code>,
    };
    if (site !== undefined)
      return {
        wants: <>{verb} to open a site{on}</>,
        sign: "site",
        sheet: <Title code><Exact text={site} ltr /></Title>,
        facts: "If allowed, it can open this site from now on",
        ...detail,
      };
    const file = FILE_TOOLS.has(permission.toolName) ? field(permission.input, "file_path") ?? field(permission.input, "notebook_path") : undefined;
    const why = command ? field(permission.input, "description") : undefined;
    return {
      wants: command ? <>{verb} to run a command{on}</> : <>{verb} to {file === undefined ? <>use <Mono text={permission.toolName} /></> : "change a file"}{on}</>,
      sign: command ? "once" : "write",
      sheet: why !== undefined ? <Said text={why} draw={prose} /> : command ? <Title>It didn't say what this does</Title> : <Title code>{file === undefined ? <Long text={permission.summary} /> : <Exact text={file.slice(file.lastIndexOf("/") + 1)} ltr />}</Title>,
      facts: file === undefined ? undefined : <>In <Mono text={file.slice(0, Math.max(1, file.lastIndexOf("/")))} /></>,
      ...detail,
    };
  })();

  const sign = blocked ? "blocked" : about.sign;
  const question = `${item.requestId}-confirm`;
  const failedAs = failed?.action === "approve" || failed?.action === "deny" ? failed.action : undefined;
  const retry = failedAs === undefined ? null : <Retry no={failedAs === "deny"} focus={refocus} onFocused={focused} disabled={!canAnswer} onClick={() => answer(failedAs)} />;
  const decide =
    outcome !== undefined ? (
      <Decide said={stay && preview !== undefined && shown.state === "denied" && shown.byPerson === undefined ? answerWords(preview.action).not : went} tone={outcome.tone === "danger" || outcome.tone === "warning" ? outcome.tone : "quiet"} />
    ) : offline !== undefined ? (
      <Decide said={offline} />
    ) : confirming ? (
      <Decide
        ref={confirm}
        group={question}
        tone="danger"
        said={
          target !== undefined ? (
            <>Run this command on <Exact text={machine} ltr />?{gated?.class === "irreversible" ? " It can't be undone." : null}</>
          ) : preview === undefined ? `Run this on ${machine}? It can't be undone.` : confirmWords(preview).question
        }
      >
        <Button variant="danger" disabled={!canAnswer} onClick={() => answer("approve")}>
          {preview === undefined ? "Yes, run it" : confirmWords(preview).yes}
        </Button>
        <Button variant="quiet" disabled={!canAnswer} onClick={cancel}>
          Cancel
        </Button>
      </Decide>
    ) : (
      <Decide said={busy ? "Sending…" : failed?.failure.text} tone={failed === null ? "quiet" : "danger"}>
        {failedAs === "approve" ? retry : (
          <Button ref={approveButton} variant={blocked ? "danger" : "primary"} disabled={!canAnswer} onClick={approve}>
            {words.yes}
          </Button>
        )}
        {failedAs === "deny" ? retry : (
          <Button variant="quiet" disabled={!canAnswer} onClick={() => answer("deny")}>
            {words.no}
          </Button>
        )}
      </Decide>
    );

  const notes = (
    <>
      <HiddenWarning
        fields={[
          target?.machineName,
          gated?.cwd,
          ...(item.gated?.secretEnv ?? []).flatMap((e) => [e.name, e.secretKey]),
          permission?.toolName,
          preview?.title,
          ...(ask?.fields ?? []).flatMap((f) => [...f.values, f.from]),
          ...(ask?.was?.guests ?? []),
          ask?.was?.place,
          preview?.account,
          purchase?.shop.name,
          ...(purchase?.items ?? []).map((one) => one.name),
          item.secureInput?.label,
          field(permission?.input, "file_path"),
        ]}
        lines={[...(gated?.argv ?? []), gated?.reason, permission?.summary, whole, field(permission?.input, "description"), preview?.input, ask?.text?.value, item.secureInput?.why]}
      />
      {checker === undefined ? null : (
        <p className={a.note} data-tone={blocked && outcome === undefined ? "danger" : "quiet"} data-checker={checker.verdict}>
          {prose(blocked ? `The safety check refused it: ${sentence(checker.reason)}` : `The safety check asks you: ${checker.reason}`)}
        </p>
      )}
      {/* Why it is open again (approved while the node was offline) or why it failed. */}
      {note === undefined ? null : (
        <p className={a.note} data-tone={shown.state === "open" ? "warning" : "quiet"}>
          {prose(note)}
        </p>
      )}
    </>
  );
  // Who answered stays in the chat, so its line says what they answered too.
  const folded = outcome !== undefined && preview === undefined && item.byPerson !== undefined ? { ...outcome, text: `${outcome.text}: ${approvalTitle(item)}` } : outcome;
  const output = item.outputTail === undefined || item.outputTail.trim() === "" ? null : <Code code={item.outputTail} bare />;
  return (
    <Shell ref={section} stay={stay} label="Command to approve" requestId={item.requestId} outcome={folded} about={approvalTitle(item)} refocus={refocus} onFocused={focused} open={local.open} onToggle={() => patchLocal(key, { open: !local.open })} onKeyDown={onKeyDown}>
      {ask !== undefined ? (
        <>
          <GoogleAskHead ask={ask} who={who} face={face} answered={outcome !== undefined} />
          {notes}
          <GoogleAskDetail key={item.requestId} ask={ask} />
          <div className={g.foot}>
            {decide}
            {preview === undefined ? null : <Everything preview={preview} />}
          </div>
        </>
      ) : (
        <Ask
          who={who}
          face={face}
          wants={about.wants}
          sign={sign}
          notes={notes}
          facts={about.facts === undefined ? undefined : <p className={a.facts}>{about.facts}</p>}
          decide={decide}
          end={about.show === undefined ? undefined : <Toggle open={opened} show={about.show === "everything" ? "Everything it sends" : `Show ${about.show}`} hide={about.show === "everything" ? "Everything it sends" : `Hide ${about.show}`} onClick={() => setOpened(!opened)} />}
          opened={
            // What it wrote as it ran: with the command, so a card that stays where it was answered never grows by itself.
            opened || (output !== null && !stay) ? (
              <div className={a.opened}>
                {opened ? about.opened : null}
                {output}
              </div>
            ) : undefined
          }
        >
          {about.sheet}
        </Ask>
      )}
    </Shell>
  );
}
