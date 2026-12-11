import { Eye, EyeOff } from "lucide-react";
import { createContext, useContext, useId, useState, type ComponentProps, type ReactNode } from "react";
import { cx } from "../lib/cx";
import { Button } from "./Button";
import s from "./Field.module.css";

interface FieldIds {
  id: string;
  describedBy: string | undefined;
  invalid: boolean;
}

const FieldContext = createContext<FieldIds | null>(null);

/** A labelled control: the label, the control, then a description or an error. Wires ids and aria for the control. */
export function Field(props: {
  label: ReactNode;
  description?: ReactNode;
  error?: ReactNode;
  children: ReactNode;
  className?: string | undefined;
}) {
  const id = useId();
  const descId = props.description ? `${id}-desc` : undefined;
  const errId = props.error ? `${id}-err` : undefined;
  const describedBy = [descId, errId].filter(Boolean).join(" ") || undefined;
  return (
    <FieldContext.Provider value={{ id, describedBy, invalid: Boolean(props.error) }}>
      <div className={cx(s.field, props.className)}>
        <label htmlFor={id} className={s.label} data-text="wrap">
          {props.label}
        </label>
        {props.children}
        {props.description ? (
          <p id={descId} className={s.description} data-text="wrap">
            {props.description}
          </p>
        ) : null}
        {props.error ? (
          <p id={errId} className={s.error} data-text="wrap" role="alert">
            {props.error}
          </p>
        ) : null}
      </div>
    </FieldContext.Provider>
  );
}

function useFieldProps(props: { id?: string | undefined; "aria-invalid"?: ComponentProps<"input">["aria-invalid"] }) {
  const field = useContext(FieldContext);
  return {
    id: props.id ?? field?.id,
    "aria-describedby": field?.describedBy,
    "aria-invalid": props["aria-invalid"] ?? (field?.invalid || undefined),
  };
}

export interface InputProps extends ComponentProps<"input"> {
  /** Machine text (paths, commands, ids typed by the user). */
  mono?: boolean;
}

export function Input({ className, mono, ...rest }: InputProps) {
  return <input className={cx(s.input, mono && s.mono, className)} spellCheck={false} {...useFieldProps(rest)} {...rest} />;
}

/**
 * A secret's one line (an API key, a token, a client secret): a password field, so the page, a screen recording and
 * a browser's text of it show dots, with an eye that shows it while the person checks what they pasted. `className`
 * sizes the field and its eye together; its aria-label names the eye ("Show API key").
 */
export function SecretInput({ className, ...rest }: Omit<InputProps, "type">) {
  const [shown, setShown] = useState(false);
  const name = rest["aria-label"] ?? "value";
  return (
    <span className={cx(s.secret, className)}>
      <Input data-secret="" autoComplete="off" spellCheck={false} {...rest} type={shown ? "text" : "password"} />
      <Button variant="quiet" iconOnly aria-label={`${shown ? "Hide" : "Show"} ${name}`} aria-pressed={shown} className={s.reveal} onClick={() => setShown((v) => !v)}>
        {shown ? <EyeOff aria-hidden /> : <Eye aria-hidden />}
      </Button>
    </span>
  );
}

export interface TextareaProps extends ComponentProps<"textarea"> {
  mono?: boolean;
  /** Grows with its content from `minRows` to `maxRows`, then scrolls. */
  minRows?: number;
  maxRows?: number;
}

export function Textarea({ className, mono, minRows = 2, maxRows = 12, style, ...rest }: TextareaProps) {
  const line = mono ? 18 : 20;
  // 4 px padding top and bottom plus the 1 px border on each side.
  const chrome = 10;
  return (
    <textarea
      className={cx(s.textarea, mono && s.mono, className)}
      style={{ minHeight: minRows * line + chrome, maxHeight: maxRows * line + chrome, ...style }}
      {...useFieldProps(rest)}
      {...rest}
    />
  );
}
