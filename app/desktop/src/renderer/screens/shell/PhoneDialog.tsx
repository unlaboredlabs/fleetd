// Open on your phone, from your menu (You.tsx) and Settings › Account (Devices.tsx): a QR code the phone app, or the phone's Camera, scans to be signed in
// as you here, with no email and no code to type. On a fleetd cloud workspace the code carries a one-time grant
// (main/cloud/phone.ts, fleetd cloud's handoff): good once, for two minutes; each minute a fresh one takes its place, for ten minutes
// while the dialog stays open, and after that New code. On a self-hosted one, or a cloud team paired with a code,
// it is the hub's pairing code (pair_code_create), with its address and code as text for typing. Either way the phone ends up a
// device of its own, listed in Devices and signed out there; once it shows up in people_list (its key.paired event
// refetches it), the code gives way to its name. The link is never put in the page's attributes or logged.
import { Check, Smartphone } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ANDROID_APP, IPHONE_APP } from "../../../shared/phoneLink";
import { Button, Dialog, Text } from "../../ui";
import { useData, useHub } from "../../src/data/react";
import { usePeople } from "../admin/usePeople";
import { codeLife, pairedSince, qrPath, yourDevices } from "../settings/devicesModel";
import { errorText, useHubCall } from "../settings/hub";
import p from "./phone.module.css";

/**
 * A fresh code comes this long before the shown one runs out, which still works until then (fleetd cloud's handoff
 * keeps the last one): a phone that scans just as it changes has a minute to open the app and sign in.
 */
const EARLY_MS = 60_000;
/** How many fresh codes the dialog fetches by itself: ten minutes of a cloud's two-minute codes. */
export const RENEWALS = 8;
/** A cloud code's life, as fleetd cloud mints it (GRANT_TTL_MS there). */
const CLOUD_LIFE_MS = 2 * 60_000;
/** Longer than any code lives (a hub's are 15 minutes): an end further off is a clock that's wrong. */
const LONGEST_MS = 16 * 60_000;

/**
 * How long the code shown has left, by this computer's clock. A clock a few minutes off would read a cloud code as
 * run out on arrival, or as good for hours: an end that isn't within a code's life is read as a fresh two minutes.
 */
export const lifeLeft = (expiresAt: string, now: number): number => {
  const left = Date.parse(expiresAt) - now;
  return left > 0 && left <= LONGEST_MS ? left : CLOUD_LIFE_MS;
};

type Code = { readonly link: string; readonly expiresAt: string; readonly renews: boolean; readonly typed?: { readonly hub: string; readonly code: string } };
type State =
  | { readonly phase: "making" }
  | { readonly phase: "shown"; readonly code: Code; readonly renewed: number }
  | { readonly phase: "ranOut" }
  | { readonly phase: "failed"; readonly message: string; readonly fix?: string | undefined };

export function PhoneDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()} title="Open on your phone">
      {open ? <PhoneBody onClose={onClose} /> : null}
    </Dialog>
  );
}

/** The dialog's inside, mounted while it is open: each opening makes a code of its own. */
function PhoneBody({ onClose }: { onClose: () => void }) {
  const hub = useHub();
  const call = useHubCall();
  const appUrl = useData((st) => (st.hub.phase === "unpaired" ? undefined : st.hub.hub));
  const people = usePeople();
  const devices = yourDevices(people.data);
  // The devices there were when the dialog opened, once known: the one that isn't among them is the phone.
  const [before, setBefore] = useState<ReadonlySet<string> | null>(() => (people.data === undefined ? null : new Set(devices.map((d) => d.keyId))));
  if (before === null && people.data !== undefined) setBefore(new Set(devices.map((d) => d.keyId)));
  const paired = before === null ? undefined : pairedSince(devices, before);
  const cloud = hub.cloud === true && hub.codePaired !== true;

  const [state, setState] = useState<State>({ phase: "making" });
  const alive = useRef(true);
  useEffect(() => () => void (alive.current = false), []);

  const make = async (): Promise<Code | { message: string; fix?: string | undefined }> => {
    if (cloud) {
      const out = await window.fleetd.cloud.phoneLink(hub.id);
      return out.ok ? { link: out.link, expiresAt: out.expiresAt, renews: true } : { message: out.failure.message, fix: out.failure.fix };
    }
    try {
      const out = await call("pair_code_create", appUrl === undefined ? {} : { hubUrl: appUrl });
      return { link: out.link, expiresAt: out.expiresAt, renews: false, typed: { hub: out.hubUrl, code: out.code } };
    } catch (e) {
      return { message: `Couldn't make a code: ${errorText(e)}` };
    }
  };
  const show = (renewed: number) => {
    void make().then((got) => {
      if (!alive.current) return;
      setState("link" in got ? { phase: "shown", code: got, renewed } : { phase: "failed", ...got });
    });
  };
  const fresh = () => {
    setState({ phase: "making" });
    show(0);
  };
  // The first code, on opening.
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    show(0);
  });

  // A fresh code just before this one runs out, a few times; then New code. Not once the phone is in.
  const shown = state.phase === "shown" ? state : null;
  useEffect(() => {
    if (shown === null || paired !== undefined) return;
    const left = lifeLeft(shown.code.expiresAt, Date.now());
    const again = shown.code.renews && shown.renewed < RENEWALS;
    const timer = setTimeout(() => (again ? show(shown.renewed + 1) : setState({ phase: "ranOut" })), Math.max(0, again ? left - EARLY_MS : left));
    return () => clearTimeout(timer);
    // show is this render's; the code shown is what the timer is for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, paired]);

  if (paired !== undefined) {
    return (
      <div className={p.body}>
        <div className={p.done} role="status">
          <Check size={18} color="var(--success)" aria-hidden />
          <Text>{`${paired.name} is signed in.`}</Text>
        </div>
        <div className={p.actions}>
          <Button variant="primary" autoFocus onClick={onClose}>
            Done
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className={p.body}>
      <Square state={state} onFresh={fresh} />
      {state.phase === "failed" ? (
        <div role="alert" className={p.words}>
          <Text tone="danger">{state.message}</Text>
          {state.fix === undefined ? null : <Text tone="quiet">{state.fix}</Text>}
        </div>
      ) : (
        <div className={p.words}>
          <Text>{cloud ? "Scan with your phone's camera." : "Scan with the fleetd app on your phone, or its camera."}</Text>
          {shown?.code.typed === undefined ? null : <Typed {...shown.code.typed} />}
          {shown !== null && !shown.code.renews ? <Lasts expiresAt={shown.code.expiresAt} /> : null}
        </div>
      )}
      <div className={p.actions}>
        <Button variant="quiet" icon={<Smartphone aria-hidden />} onClick={() => void window.fleetd.openExternal(IPHONE_APP)}>
          Get the iPhone app
        </Button>
        <Text size="sm" tone="quiet">
          {ANDROID_APP}
        </Text>
        {state.phase === "failed" ? (
          <Button variant="primary" autoFocus onClick={fresh}>
            Try again
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** The code's square: the QR, dark on white so a camera reads it in either theme; the same size while it's made or ran out. */
function Square({ state, onFresh }: { state: State; onFresh: () => void }) {
  if (state.phase === "shown") {
    const qr = qrPath(state.code.link);
    return (
      <svg className={p.qr} viewBox={`0 0 ${String(qr.size)} ${String(qr.size)}`} role="img" aria-label="QR code to open fleetd on your phone" shapeRendering="crispEdges">
        <rect width={qr.size} height={qr.size} fill="#fff" />
        <path d={qr.path} fill="#000" />
      </svg>
    );
  }
  return (
    <div className={p.qr} data-phase={state.phase} aria-busy={state.phase === "making"}>
      {state.phase === "making" ? (
        <Text size="sm" tone="quiet">
          Making a code…
        </Text>
      ) : state.phase === "ranOut" ? (
        <>
          <Text size="sm" tone="quiet">
            This code ran out.
          </Text>
          <Button variant="primary" autoFocus onClick={onFresh}>
            New code
          </Button>
        </>
      ) : null}
    </div>
  );
}

/** A self-hosted hub's address and code, to type where a camera can't scan. */
function Typed({ hub, code }: { hub: string; code: string }) {
  return (
    <dl className={p.typed}>
      <dt>
        <Text size="xs" tone="quiet">
          Workspace
        </Text>
      </dt>
      <dd>
        <Text mono size="sm">
          {hub}
        </Text>
      </dd>
      <dt>
        <Text size="xs" tone="quiet">
          Code
        </Text>
      </dt>
      <dd>
        <Text mono size="sm" strong>
          {code}
        </Text>
      </dd>
    </dl>
  );
}

/** A self-hosted hub's code lasts 15 minutes: how long is left, by the minute. */
function Lasts({ expiresAt }: { expiresAt: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, []);
  const life = codeLife(expiresAt, now);
  return life === null ? null : (
    <Text size="sm" tone="quiet">
      {life}
    </Text>
  );
}
