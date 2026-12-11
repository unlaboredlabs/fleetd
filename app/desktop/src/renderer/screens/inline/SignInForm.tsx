// The form a sign-in card opens (InlineChatItem.tsx's SignInItem): a chunk of its own, since the first chat draws it
// only once a card is opened.
import { Eye, EyeOff } from "lucide-react";
import { useState } from "react";
import type { SignInField } from "../../../shared/contracts";
import { Button, Checkbox, cx, Dialog, Field, InlineCode, Input, SecretInput, Text } from "../../ui";
import { Exact, marks } from "./Exact";
import { authenticatorProblem, signInReady, signInSend, type SignInDraft } from "./request";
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
