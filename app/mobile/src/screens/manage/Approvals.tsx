// Approvals, pushed from a project's screen, as the desktop's Settings › Projects › Approvals: how its risky actions
// (sends, shares, a site it opens on its own for the first time, a final confirm on a site) are approved, one of the
// three modes checked, with what every mode keeps; then what ran without asking, newest first, each opening its line
// in the chat. Reads and writes the project's approvals tools (PROJECT_TOOLS).
import { useMemo, useState } from "react";
import { RefreshControl, ScrollView } from "react-native";
import { APPROVAL_MODES, BOT_ADMIN_ONLY, FLOORS, type ApprovalMode, type HubError } from "../../desktop";
import { useHubSelect, useSession, type ChatInfoProps } from "../../hubContext";
import { refOf } from "../../store";
import { space, useTheme } from "../../theme";
import { haptics } from "../../ui/haptics";
import { ListRow, ListSection } from "../../ui/List";
import { useNow } from "../time";
import { readApprovals, setApprovalMode } from "./api";
import { CheckRow, errorWords, Note, Problem, useBotLocked, useRead } from "./parts";
import { approvedRows } from "./ApprovedLog";
import { APPROVED_SHOWN, foldApproved, moreApproved, showAllWord } from "../../desktop";

const HELP = "Applies to messages, shares, invites, new sites and final confirmations. Commands never ask.";

export function Approvals({ navigation, route }: ChatInfoProps<"Approvals">) {
  const t = useTheme();
  const now = useNow();
  const session = useSession();
  const live = useHubSelect((s) => s.hub.phase === "live");
  const key = route.params.key;
  const ref = refOf(key);
  const read = useRead(() => readApprovals(session, ref), [session, key]);
  const [busy, setBusy] = useState<ApprovalMode | null>(null);
  const [error, setError] = useState<HubError | null>(null);
  const locked = useBotLocked();
  const view = read.value?.ok === true ? read.value.value : undefined;
  const folded = useMemo(() => (view === undefined ? [] : foldApproved(view.log)), [view]);

  const pick = async (mode: ApprovalMode) => {
    if (view === undefined || busy !== null || mode === view.approvals.mode) return;
    haptics.select();
    setBusy(mode);
    setError(null);
    const r = await setApprovalMode(session, ref, mode);
    setBusy(null);
    if (!r.ok) setError(r.error);
    read.reload();
  };

  const saved = view?.approvals;
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: space.xxl }}
      style={{ backgroundColor: t.grouped }}
      refreshControl={<RefreshControl refreshing={false} onRefresh={read.reload} tintColor={t.secondary} />}
    >
      <ListSection header="When to ask" footer={HELP}>
        {saved === undefined ? (
          <ListRow title={read.value?.ok === false ? "Couldn't read its approvals" : "Reading…"} />
        ) : (
          APPROVAL_MODES.map((m) => <CheckRow key={m.mode} title={m.label} detail={m.description} checked={(busy ?? saved.mode) === m.mode} disabled={!live || locked || busy !== null} onPress={() => void pick(m.mode)} />)
        )}
      </ListSection>
      <Problem text={read.value?.ok === false ? errorWords(read.value.error) : error === null ? undefined : `Not changed: ${errorWords(error)}`} />
      {locked ? <Note>{BOT_ADMIN_ONLY}</Note> : null}
      {saved === undefined ? null : <Note>{FLOORS}</Note>}

      {view === undefined ? null : (
        <ListSection header="Ran without asking" plain>
          {view.log.length === 0
            ? [<ListRow key="none" title="Nothing yet" />]
            : [
                ...approvedRows(folded.slice(0, APPROVED_SHOWN), now, (messageId) => navigation.navigate("Chat", { key, messageId })),
                ...(moreApproved(folded, view.older)
                  ? [<ListRow key="all" title={showAllWord(view.total)} onPress={() => navigation.navigate("ApprovedLog", { key })} />]
                  : []),
              ]}
        </ListSection>
      )}
    </ScrollView>
  );
}
