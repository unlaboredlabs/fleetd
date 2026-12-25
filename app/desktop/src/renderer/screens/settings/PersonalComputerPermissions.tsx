// Walks the person through macOS's two privacy permissions (Screen Recording and Accessibility) when a lead first asks
// to see the screen or use an app on this Mac. Commands and files work without either permission.
import { Check } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  macPermissionNames,
  permissionActionPhrase,
  type MacPersonalPermissionKind,
  type MacPersonalPermissionPrompt,
  type MacPersonalPermissionsStatus,
} from "../../../shared/macPersonalScreen";
import { Button, Dialog, Text } from "../../ui";
import s from "./PersonalComputerPermissions.module.css";

const POLL_MS = 1000;

export interface PersonalComputerPermissionsDialogProps {
  readonly open: boolean;
  readonly prompt: MacPersonalPermissionPrompt | null;
  readonly status: MacPersonalPermissionsStatus;
  readonly busy?: MacPersonalPermissionKind | null;
  readonly error?: string | null;
  readonly onRequest: (kind: MacPersonalPermissionKind) => void;
  readonly onClose: () => void;
}

export function PersonalComputerPermissionsDialog({
  open,
  prompt,
  status,
  busy = null,
  error = null,
  onRequest,
  onClose,
}: PersonalComputerPermissionsDialogProps) {
  const primaryActionRef = useRef<HTMLButtonElement | null>(null);
  const setPrimaryAction = useCallback((node: HTMLButtonElement | null) => {
    primaryActionRef.current = node;
  }, []);
  const names = macPermissionNames(status.macOS);
  const bothAllowed = status.screenRecording && status.accessibility;
  const firstMissing: MacPersonalPermissionKind | null = !status.screenRecording
    ? "screen_recording"
    : !status.accessibility
      ? "accessibility"
      : null;

  const description = prompt
    ? `${prompt.botTitle} asked to ${permissionActionPhrase(prompt.action)} on this Mac. Commands and files keep working without these.`
    : "Turn on both macOS permissions so bots can see your screen and use apps on this Mac. Commands and files work without them.";

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title="Allow fleetd to see and use apps"
      description={description}
      initialFocusRef={primaryActionRef}
      footer={
        bothAllowed ? (
          <Button ref={setPrimaryAction} variant="primary" onClick={onClose}>
            Done
          </Button>
        ) : (
          <Button variant="ghost" onClick={onClose}>
            Not now
          </Button>
        )
      }
    >
      <div className={s.body} data-dialog="personal-computer-mac-permissions">
        <div className={s.list} role="list" aria-label="macOS permissions">
          <PermissionRow
            kind="screen_recording"
            title={names.screen_recording}
            hint="Lets bots see your screen and the windows on it."
            allowed={status.screenRecording}
            primary={firstMissing === "screen_recording"}
            busy={busy === "screen_recording"}
            onPrimaryNode={firstMissing === "screen_recording" ? setPrimaryAction : undefined}
            onRequest={onRequest}
          />
          <PermissionRow
            kind="accessibility"
            title={names.accessibility}
            hint="Lets bots read app controls and act without moving your pointer."
            allowed={status.accessibility}
            primary={firstMissing === "accessibility"}
            busy={busy === "accessibility"}
            onPrimaryNode={firstMissing === "accessibility" ? setPrimaryAction : undefined}
            onRequest={onRequest}
          />
        </div>

        {bothAllowed ? (
          <div className={s.readyNote} role="status">
            <Check aria-hidden />
            <span>Both permissions are on. Your bot can now see this Mac and use its apps.</span>
          </div>
        ) : (
          <p className={s.footnote}>
            {!status.screenRecording
              ? `In System Settings, turn on fleetd. macOS may ask to quit and reopen fleetd after ${names.screen_recording} is enabled.`
              : `In System Settings › Privacy & Security › ${names.accessibility}, turn on fleetd. This window updates as soon as it is on.`}
          </p>
        )}

        <p className={s.footnote} data-mac-permissions-disclosure="">
          Commands run by bots on this Mac share the {names.screen_recording} and {names.accessibility} permissions you grant to fleetd.
        </p>

        {error ? (
          <p className={s.error} role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

function PermissionRow({
  kind,
  title,
  hint,
  allowed,
  primary,
  busy,
  onPrimaryNode,
  onRequest,
}: {
  readonly kind: MacPersonalPermissionKind;
  readonly title: string;
  readonly hint: string;
  readonly allowed: boolean;
  readonly primary: boolean;
  readonly busy: boolean;
  readonly onPrimaryNode?: ((node: HTMLButtonElement | null) => void) | undefined;
  readonly onRequest: (kind: MacPersonalPermissionKind) => void;
}) {
  return (
    <div className={s.row} role="listitem" data-permission={kind} data-state={allowed ? "allowed" : "missing"}>
      <div className={s.rowText}>
        <Text size="md" strong>
          {title}
        </Text>
        <Text size="sm" tone="quiet">
          {hint}
        </Text>
      </div>
      <div className={s.rowControl}>
        {allowed ? (
          <span className={s.allowed}>
            <Check aria-hidden />
            Allowed
          </span>
        ) : (
          <Button
            ref={onPrimaryNode}
            size="sm"
            variant={primary ? "primary" : "secondary"}
            disabled={busy}
            onClick={() => onRequest(kind)}
          >
            {busy ? "Opening…" : "Allow"}
          </Button>
        )}
      </div>
    </div>
  );
}

const defaultReadStatus = (): Promise<MacPersonalPermissionsStatus> => window.fleetd.macPersonal.permissions();
const defaultRequestPermission = (kind: MacPersonalPermissionKind): Promise<MacPersonalPermissionsStatus> =>
  window.fleetd.macPersonal.request(kind);

/** Live controller that polls TCC status while the dialog is open and calls main's permission APIs. */
export function PersonalComputerPermissions({
  open,
  prompt,
  readStatus = defaultReadStatus,
  requestPermission = defaultRequestPermission,
  onClose,
}: {
  readonly open: boolean;
  readonly prompt: MacPersonalPermissionPrompt | null;
  readonly readStatus?: () => Promise<MacPersonalPermissionsStatus>;
  readonly requestPermission?: (kind: MacPersonalPermissionKind) => Promise<MacPersonalPermissionsStatus>;
  readonly onClose: () => void;
}) {
  const [status, setStatus] = useState<MacPersonalPermissionsStatus>({
    supported: true,
    accessibility: false,
    screenRecording: false,
  });
  const [busy, setBusy] = useState<MacPersonalPermissionKind | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    let reading = false;
    const poll = () => {
      if (reading) return;
      reading = true;
      void readStatus()
        .then((next) => {
          if (live) setStatus(next);
        })
        .catch(() => undefined)
        .finally(() => {
          reading = false;
        });
    };
    poll();
    const timer = window.setInterval(poll, POLL_MS);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [open, readStatus]);

  const handleRequest = (kind: MacPersonalPermissionKind) => {
    setBusy(kind);
    setError(null);
    void requestPermission(kind)
      .then((next) => {
        setStatus(next);
      })
      .catch(() => {
        setError("Couldn’t open System Settings. Open Privacy & Security in System Settings and enable fleetd.");
      })
      .finally(() => {
        setBusy(null);
      });
  };

  return (
    <PersonalComputerPermissionsDialog
      open={open}
      prompt={prompt}
      status={status}
      busy={busy}
      error={error}
      onRequest={handleRequest}
      onClose={onClose}
    />
  );
}
