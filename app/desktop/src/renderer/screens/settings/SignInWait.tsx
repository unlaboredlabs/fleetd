// A sign-in's wait for its link, as a row shows it (shared/signInWait.ts): the stage in the row's line, and under it a
// bar that moves with the time since the press and, on fleetd's computers, why it takes a moment.
import { useEffect, useState } from "react";
import { signInWait, WHY_COMPUTER, type SignInPlace, type SignInWait } from "../../../shared/signInWait";
import { Text } from "../../ui";
import s from "./settings.module.css";

const TICK_MS = 250;

/** The wait while `waiting`, from the moment it began; undefined otherwise. */
export function useSignInWait(waiting: boolean, who: string, place: SignInPlace): SignInWait | undefined {
  // When it began and the clock's last tick: both from the timer, so the render reads no clock of its own.
  const [clock, setClock] = useState<{ since: number; now: number } | undefined>(undefined);
  useEffect(() => {
    if (!waiting) return;
    const began = Date.now();
    const timer = setInterval(() => setClock({ since: began, now: Date.now() }), TICK_MS);
    return () => {
      clearInterval(timer);
      setClock(undefined);
    };
  }, [waiting]);
  return waiting ? signInWait(clock === undefined ? 0 : clock.now - clock.since, who, place) : undefined;
}

/** The bar; `why`, why it takes a moment (where a computer starts for the sign-in); `label`, the stage above it, where
 * no row's line says it. */
export function SignInWaitBar({ wait, why, label = false }: { wait: SignInWait; why: boolean; label?: boolean }) {
  const pct = Math.round(wait.fraction * 100);
  return (
    <div className={s.signInWait}>
      {label ? (
        <span role="status">
          <Text size="sm">{wait.label}</Text>
        </span>
      ) : null}
      <div className={s.signInBar} role="progressbar" aria-label={wait.label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
        <span style={{ width: `${String(pct)}%` }} />
      </div>
      {why ? (
        <Text size="sm" tone="quiet">
          {WHY_COMPUTER}
        </Text>
      ) : null}
    </div>
  );
}
