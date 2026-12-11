// A checkbox, switch or radio (Radix's), drawn as Field.tsx's fields are: a module of its own, which the first chat
// doesn't import, so the screens that draw one bring it (vite.web.config.ts's LATER_PRIMITIVES).
import { Checkbox as CheckboxPrimitive, RadioGroup as RadioPrimitive, Switch as SwitchPrimitive } from "radix-ui";
import { Check, Minus } from "lucide-react";
import { useId, type ComponentProps, type ReactNode } from "react";
import { cx } from "../lib/cx";
import s from "./Field.module.css";

/** A label and an optional line under it, beside a checkbox, radio or switch. */
function CheckText(props: { label: ReactNode; description?: ReactNode | undefined; disabled?: boolean | undefined }) {
  return (
    <span className={cx(s.checkText, props.disabled && s.disabledText)} data-text="wrap">
      <span>{props.label}</span>
      {props.description ? <span className={s.description}>{props.description}</span> : null}
    </span>
  );
}

export interface CheckboxProps extends Omit<ComponentProps<typeof CheckboxPrimitive.Root>, "children"> {
  label: ReactNode;
  description?: ReactNode;
}

export function Checkbox({ label, description, className, id, ...rest }: CheckboxProps) {
  const auto = useId();
  const cid = id ?? auto;
  return (
    <label className={cx(s.check, className)} htmlFor={cid}>
      <CheckboxPrimitive.Root id={cid} className={s.checkbox} {...rest}>
        <CheckboxPrimitive.Indicator>
          {rest.checked === "indeterminate" ? <Minus strokeWidth={3} /> : <Check strokeWidth={3} />}
        </CheckboxPrimitive.Indicator>
      </CheckboxPrimitive.Root>
      <CheckText label={label} description={description} disabled={rest.disabled} />
    </label>
  );
}

export function Switch({
  label,
  description,
  className,
  id,
  ...rest
}: Omit<ComponentProps<typeof SwitchPrimitive.Root>, "children"> & { label: ReactNode; description?: ReactNode }) {
  const auto = useId();
  const cid = id ?? auto;
  return (
    <label className={cx(s.check, className)} htmlFor={cid}>
      <SwitchPrimitive.Root id={cid} className={s.switch} {...rest}>
        <SwitchPrimitive.Thumb className={s.thumb} />
      </SwitchPrimitive.Root>
      <CheckText label={label} description={description} disabled={rest.disabled} />
    </label>
  );
}

/** A switch with no words of its own: its row's title names it (pass `aria-label`, or label it with `htmlFor`). */
export function Toggle({ className, ...rest }: Omit<ComponentProps<typeof SwitchPrimitive.Root>, "children">) {
  return (
    <SwitchPrimitive.Root className={cx(s.switch, s.bare, className)} {...rest}>
      <SwitchPrimitive.Thumb className={s.thumb} />
    </SwitchPrimitive.Root>
  );
}

export function RadioGroup({ className, ...rest }: ComponentProps<typeof RadioPrimitive.Root>) {
  return <RadioPrimitive.Root className={cx(s.radioGroup, className)} {...rest} />;
}

export function Radio({
  label,
  description,
  className,
  id,
  ...rest
}: Omit<ComponentProps<typeof RadioPrimitive.Item>, "children"> & { label: ReactNode; description?: ReactNode }) {
  const auto = useId();
  const cid = id ?? auto;
  return (
    <label className={cx(s.check, className)} htmlFor={cid}>
      <RadioPrimitive.Item id={cid} className={s.radio} {...rest}>
        <RadioPrimitive.Indicator className={s.radioDot} />
      </RadioPrimitive.Item>
      <CheckText label={label} description={description} disabled={rest.disabled} />
    </label>
  );
}
