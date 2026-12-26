// The form a sign-in card opens (InlineChatItem.tsx's SignInItem): a chunk of its own, since the first chat draws it
// only once a card is opened.
import { Eye, EyeOff, KeyRound, Lock } from "lucide-react";
import { useRef, useState } from "react";
import type { SignInField } from "../../../shared/contracts";
import { CONNECT_NOTE, PICK_NOTE, SERVICE_ACCOUNTS, loginPicker, type PickedSignIn, type SignInPicker } from "../../../shared/signInPicker";
import { unquoted } from "../../../shared/hidden";
import { useData, useDataLayer } from "../../src/data/react";
import { Button, Checkbox, cx, Dialog, Field, InlineCode, Input, SecretInput, Text } from "../../ui";
import { boxesOf } from "../settings/claudeModel";
import { Exact, marks } from "./Exact";
import { authenticatorProblem } from "./request";
import { signInReady, signInSend, type SignInDraft } from "../../../shared/signInForm";
import s from "./InlineChatItem.module.css";

const FIELD_WORDS: Record<SignInField, string> = { username: "Email or username", password: "Password", otp: "Code" };

/** The form a sign-in card opens: the fields, a show toggle on the password, the authenticator secret, the vault box,
 * Submit. */
export function SignInForm(props: {
  title: string;
  domain: string;
  why: string;
  asks: SignInField[];
  code: boolean;
  busy: boolean;
  failed: string | undefined;
  onClose: () => void;
  onSubmit: (values: SignInDraft | PickedSignIn, save: boolean) => void;
}) {
  const { hub, call } = useDataLayer();
  const machines = useData((state) => state.machines);
  const [picker, setPicker] = useState<SignInPicker>();
  const [token, setToken] = useState("");
  const [imported, setImported] = useState(false);
  const generation = useRef(0);
  const [values, setValues] = useState<SignInDraft>({});
  const [shown, setShown] = useState(false);
  const [save, setSave] = useState(true);
  const secretProblem = authenticatorProblem(values.totp ?? "");
  const ready = picker?.step === "code" ? !!values.otp?.trim() : signInReady(props.asks, values, secretProblem);
  const submitPicked = (picked: PickedSignIn) => {
    setImported(true);
    props.onSubmit(picked, false);
  };
  const actions = () => {
    const current = generation.current;
    return loginPicker({
      call,
      domain: props.domain,
      asksCode: props.asks.includes("otp"),
      connect: async (value) => (await window.fleetd.secret.onePassword(hub, { token: value, boxes: boxesOf(machines) })).ok,
      update: (next) => {
        if (current !== generation.current) return;
        setToken("");
        setPicker(next);
      },
      submit: submitPicked,
    });
  };
  const send = (): void => {
    if (!ready || props.busy) return;
    if (picker?.step === "code") return submitPicked({ onePasswordItemId: picker.itemId, otp: values.otp ?? "" });
    setImported(false);
    const out = signInSend(props.asks, values, save, props.code);
    props.onSubmit(out.values, out.save);
  };
  const set = (f: SignInField | "totp") => (e: { target: { value: string } }) => setValues((v) => ({ ...v, [f]: e.target.value }));
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o && picker?.step !== "importing") {
          generation.current++;
          props.onClose();
        }
      }}
      title={marks(props.title)}
      description={
        <>
          <span className={s.signInSite}>
            <Lock aria-hidden />
            <InlineCode>
              <Exact text={props.domain} ltr />
            </InlineCode>
          </span>
          “{marks(unquoted(props.why.trim()))}”
        </>
      }
      footer={picker && picker.step !== "code" ? (
        <Button variant="ghost" disabled={picker.step === "importing" || picker.step === "connecting"} onClick={() => { generation.current++; setToken(""); setPicker(undefined); }}>Enter by hand</Button>
      ) : (
        <>
          <Text size="xs" tone="quiet" className={cx(s.signInNote)}>
            The agent never sees what you type.
          </Text>
          <Button variant="primary" disabled={!ready || props.busy} onClick={send}>
            {props.busy ? "Filling in…" : "Submit"}
          </Button>
        </>
      )}
    >
      {picker && picker.step !== "code" ? (
        <div className={s.signInForm}>
          {picker.step === "choose" ? (
            <>
              <Text size="sm" tone="quiet">{picker.items.length ? PICK_NOTE : <>No logins found for <Exact text={props.domain} ltr /> in 1Password.</>}</Text>
              {picker.items.map((item) => (
                <Button key={item.ref} size="md" icon={<KeyRound />} title={`${item.title} in ${item.vault}`} onClick={() => void actions().pick(item.ref)}>
                  <Exact text={item.title} />
                  <span className={s.srOnly}> · </span>
                  <Text size="sm" tone="quiet"><Exact text={item.vault} /></Text>
                </Button>
              ))}
            </>
          ) : picker.step === "connect" ? (
            <>
              <Field label="1Password service account token" description={CONNECT_NOTE} error={picker.problem}>
                <SecretInput autoFocus mono aria-label="Service account token" placeholder="ops_…" value={token} onChange={(event) => setToken(event.target.value)} />
              </Field>
              <Button variant="primary" size="md" disabled={!token.trim()} onClick={() => void actions().connect(token)}>Connect 1Password</Button>
              <Button variant="link" onClick={() => void window.fleetd.openExternal(SERVICE_ACCOUNTS)}>1Password service accounts</Button>
            </>
          ) : picker.step === "failed" ? (
            <Text size="sm" tone="danger">{picker.problem}</Text>
          ) : <Text size="sm" tone="quiet">{picker.step === "searching" ? "Searching 1Password…" : picker.step === "connecting" ? "Connecting…" : "Importing…"}</Text>}
        </div>
      ) : (
        <form
          className={s.signInForm}
          autoComplete="off"
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
        >
          {props.code ? null : picker ? (
            <Text size="sm">Saved <Exact text={picker.title} /> to the team vault. Enter the code to sign in.</Text>
          ) : (
            <Button size="md" icon={<KeyRound />} disabled={props.busy} onClick={() => void actions().search()}>Pick from 1Password</Button>
          )}
          {(picker ? ["otp" as const] : props.asks).map((f, i) => (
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
          {!picker && props.asks.includes("otp") ? <Field
            label="Authenticator secret (optional)"
            description={
              props.code
                ? "The site's setup key or otpauth:// link, instead of a code. fleetd then fills the codes itself."
                : "The site's setup key or otpauth:// link. fleetd then fills the codes itself."
            }
            error={secretProblem}
          >
            <SecretInput aria-label="authenticator secret" disabled={props.busy} value={values.totp ?? ""} onChange={set("totp")} />
          </Field> : null}
          {picker ? <Button variant="ghost" disabled={props.busy} onClick={() => setPicker(undefined)}>Enter by hand</Button> : props.code ? null : <Checkbox label="Securely save to Vault" checked={save} disabled={props.busy} onCheckedChange={(c) => setSave(c === true)} />}
          {props.failed === undefined ? null : (
            <p role="alert" className={s.outcome}>
              <Text size="sm" tone="danger">
                {imported ? "The login was imported but couldn’t fill this form. Try another login or enter it by hand." : props.failed}
              </Text>
            </p>
          )}
          {/* Enter in a field submits. */}
          <button type="submit" hidden aria-hidden tabIndex={-1} />
        </form>
      )}
    </Dialog>
  );
}
