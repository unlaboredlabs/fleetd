// This phone's three notification switches, as the desktop's General shows its own: Something needs me, A bot finishes
// what I asked, A machine goes offline. The phone keeps them (notifySwitchesStore.ts) and sends them with its push
// registration (push.ts registerDevice), and the workspace skips a push whose switch is off for this phone. A workspace
// from before them doesn't keep them: its devices list says no `notify`, and Settings shows no switches there.
import type { PushNotify } from "./desktop";

export type SwitchKey = keyof Required<PushNotify>;
export type Switches = Readonly<Record<SwitchKey, boolean>>;

export const ALL_ON: Switches = { needsMe: true, finished: true, machineOffline: true };

/** The switches in Settings' order, in the desktop's words. */
export const SWITCHES: readonly { readonly key: SwitchKey; readonly title: string }[] = [
  { key: "needsMe", title: "Something needs me" },
  { key: "finished", title: "A bot finishes what I asked" },
  { key: "machineOffline", title: "A machine goes offline" },
];

/** The switches a team sees: with no machine of its own (`ours`), none of one going offline. */
export const switchesFor = (ours: boolean): typeof SWITCHES => (ours ? SWITCHES.filter((s) => s.key !== "machineOffline") : SWITCHES);

/** What was kept, each switch on unless kept off; anything unreadable is on. */
export const parseSwitches = (raw: unknown): Switches => {
  const o = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  return { needsMe: o["needsMe"] !== false, finished: o["finished"] !== false, machineOffline: o["machineOffline"] !== false };
};

/** Whether the workspace keeps this phone's switches: a newer one lists each phone with its `notify` (Settings passes this one's). */
export const keptByWorkspace = (devices: readonly { readonly notify?: unknown }[]): boolean => devices.some((d) => d.notify !== undefined);

/** The test Send a test shows, on this phone alone. */
export const TEST_NOTIFICATION = { title: "fleetd", body: "Notifications are on. This is how fleetd tells you something needs you." } as const;
