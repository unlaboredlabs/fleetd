// Settings' Update fleetd section (updates.ts), for an admin and only while there is something to do or read: the one
// status the desktop app shows, in the same words. Its title, one quiet line (the workspace's version where the status
// has none) and its one button, which starts at once: Update, or Try again or Start over after one that didn't go through.
// A machine gets a row only when it didn't update or is behind. It is where the chats list's word for the hub leads
// (hubWord.ts): after an update everyone, members too, reads how it ended, without a button.
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { clockAt, serves, startUpdate, useAuto, useFlow, useReady, useRun, type Status } from "../desktop";
import { shallowEqual, useHubSelect, useSession } from "../hubContext";
import { space, useTheme } from "../theme";
import { useAnnounce } from "../ui/announce";
import { Button } from "../ui/Button";
import { haptics } from "../ui/haptics";
import { ListRow, ListSection } from "../ui/List";
import { shortVersion, updateSection } from "../updates";

/** The hub's own words carry `code` marks, which a row has no way to show. */
const plain = (text: string | undefined): string | undefined => text?.replace(/`/gu, "");

/** The section's status as it is now (null where it shows none). */
export function useUpdateStatus(): Status | null {
  const slice = useHubSelect(
    (s) => ({
      admin: s.admin,
      hub: s.hub,
      machines: s.machines,
      restart: s.restart,
      hubUpdate: s.hubUpdate,
      updates: serves(s, "hub_update"),
    }),
    shallowEqual,
  );
  const flow = useFlow();
  const run = useRun();
  const ready = useReady();
  const auto = useAuto();
  if (slice === undefined) return null;
  return updateSection({
    admin: slice.admin,
    hub: slice.hub,
    machines: slice.machines,
    run,
    flow,
    ready,
    auto,
    restart: slice.restart,
    update: slice.hubUpdate,
    updates: slice.updates,
  });
}

/**
 * Whether the section shows: an update waiting, under way, not through or just done, or a machine behind. Up to date, or
 * a version nobody knows, says nothing on the phone.
 */
export const updateShown = (status: Status | null): status is Status =>
  status !== null && (status.kind === "available" || status.kind === "updating" || status.kind === "failed" || status.updatedAt !== undefined || status.rows.length > 0);

/** `version`: the workspace's own, folded in under the title where the status has no line of its own. */
export function UpdateFleetd({ version }: { version?: string | undefined }) {
  const t = useTheme();
  const session = useSession();
  const status = useUpdateStatus();
  // An update as it goes and how it ended; what merely stands (up to date, one to take) is read, not announced.
  useAnnounce(status !== null && (status.kind === "updating" || status.kind === "failed" || status.updatedAt !== undefined) ? status.title : undefined);
  if (!updateShown(status)) return null;

  const action = status.action;
  const go = () => {
    haptics.firm();
    void startUpdate(session.updates, action?.act === "startOver");
  };
  const dot = <View style={[styles.dot, { backgroundColor: t.danger }]} />;
  return (
    <ListSection header="Update fleetd" plain>
      <ListRow
        title={status.title}
        detail={plain(status.detail) ?? (version === undefined ? undefined : `fleetd ${shortVersion(version)}`)}
        {...(status.updatedAt === undefined ? {} : { value: clockAt(status.updatedAt) })}
        accessory={
          status.kind === "updating" ? (
            <ActivityIndicator size="small" color={t.secondary} />
          ) : status.kind === "failed" || action !== undefined ? (
            <View style={styles.end}>
              {status.kind === "failed" ? dot : null}
              {action === undefined ? null : <Button label={action.label} kind={status.kind === "available" && status.quiet !== true ? "filled" : "tinted"} size="small" onPress={go} />}
            </View>
          ) : undefined
        }
      />
      {status.rows.map((row) => (
        <ListRow key={row.key} title={row.name} detail={plain(row.why)} accessory={row.tone === "danger" ? dot : undefined} />
      ))}
    </ListSection>
  );
}

const styles = StyleSheet.create({
  end: { flexDirection: "row", alignItems: "center", gap: space.md },
  dot: { width: 7, height: 7, borderRadius: 7 / 2 },
});
