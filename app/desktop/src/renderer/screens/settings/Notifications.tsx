// Settings → General → Notifications: which moments alert you, and a test. The shell reads these when it posts
// (shell/effects.ts); nothing here talks to the fleet. A sound and the Dock badge are the system's own per-app switches.
import { useState } from "react";
import { useNoOwnMachine } from "../../src/data/react";
import { Button } from "../../ui";
import { setNotificationPrefs, useNotificationPrefs, type NotificationPrefs } from "../shell/notificationPrefs";
import type { NotifyKind } from "../shell/notifier";
import { SettingsRow, SettingsSection, SwitchRow } from "./parts";
import { onWeb } from "../../src/web";

const mac = window.fleetd.platform === "darwin";

/**
 * Three switches, each a moment rather than each source of one. The kinds under a switch stay stored one by one
 * (notificationPrefs.ts): a switch shows on while any of its kinds is, and sets them all.
 */
const MOMENTS: ReadonlyArray<{ kinds: ReadonlyArray<NotifyKind>; label: string }> = [
  { kinds: ["reply", "approval", "other"], label: "Something needs me" },
  { kinds: ["done"], label: "A bot finishes what I asked" },
  { kinds: ["machine"], label: "A machine goes offline or hits a limit" },
];

type Test = "idle" | "sent" | "unsupported";

export function Notifications() {
  const prefs = useNotificationPrefs();
  // With no machine of the team's own, none goes offline.
  const ours = useNoOwnMachine();
  const [test, setTest] = useState<Test>("idle");
  const set = (change: Partial<NotificationPrefs>) => setNotificationPrefs({ ...prefs, ...change });
  const sendTest = async () => {
    const shown = await window.fleetd.app.notify({
      tag: "test",
      title: "fleetd",
      body: "Notifications are on. This is how fleetd tells you something needs you.",
      target: { kind: "notifications" },
    });
    setTest(shown ? "sent" : "unsupported");
  };
  return (
    <SettingsSection
      title="Notify me when"
      reveal="notifications"
      hint="Never for the chat in front of you."
      aside={
        <Button variant="ghost" size="sm" onClick={() => void sendTest()}>
          Send a test
        </Button>
      }
    >
      {MOMENTS.filter(({ kinds }) => !(ours && kinds.includes("machine"))).map(({ kinds, label }) => (
        <SwitchRow
          key={label}
          title={label}
          checked={kinds.some((k) => prefs.kinds[k])}
          onCheckedChange={(on) => set({ kinds: { ...prefs.kinds, ...Object.fromEntries(kinds.map((k) => [k, on])) } })}
        />
      ))}
      {/* Said once a test went out: whether it showed, and where to allow it if not. A live region from the start, so
          the line is read out as it appears. */}
      <div role="status">
        {test === "idle" ? null : (
          <SettingsRow
            title="Test notification"
            line={
              test === "sent"
                ? onWeb()
                  ? "Sent. Nothing showed? Allow notifications for this site in your browser."
                  : mac
                    ? "Sent. Nothing showed? Allow fleetd in System Settings, Notifications."
                    : "Sent. Nothing showed? Check your desktop's notification settings."
                : onWeb()
                  ? "This browser doesn’t show notifications, or they’re blocked for this site."
                  : "This system doesn’t show notifications."
            }
          />
        )}
      </div>
    </SettingsSection>
  );
}
