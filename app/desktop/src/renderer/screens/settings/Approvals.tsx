// A bot's Ask me before it acts (its Bot page, Rules; W239): whether its lead asks you before its risky actions (sends,
// shares, a site it opens on its own for the first time, a final confirm on a site): When unsure, Every send or Never, each
// one's meaning in its hover. What ran without asking (RanWithoutAsking) is on Workspace › Audit log, a bot at a time,
// each row linking to its line in the bot's chat: the newest few, repeats folded, and Show all for the rest in a bounded
// list that reads older pages as it scrolls (W601). The checker runs on the workspace's default model (W467). Reads
// project_approvals; writes project_approvals_set.
import { useState, type UIEvent } from "react";
import type { ApprovalMode, ProjectApprovalsOutput } from "../../../shared/contracts";
import { Button, Segmented, Text } from "../../ui";
import { useToolQuery } from "../../src/data/react";
import { shortClock } from "../chat/format";
import { prose } from "../inline/prose";
import { navigate } from "../shell/navigation";
import { errorText, useHubCall, useLive, useRefetch } from "./hub";
import { ASK_TITLE, FLOORS, logWhy, MODES } from "./approvalsModel";
import { addPage, FIRST_PAGE, fold, hasMore, PAGE, SHOWN, showAllWord, timesWord, type LogRow, type Pages } from "./approvedLog";
import { PROJECT_TOOLS } from "../projects/model";
import { HintLines, SettingsList, SettingsListRow, SettingsRow } from "./parts";
import s from "./settings.module.css";

type Ref = { machineId: string; projectId: string };

const OPTIONS = MODES.map((m) => ({ value: m.mode, label: m.label }));

export function ApprovalsSetting({ projectRef, locked = false }: { projectRef: Ref; locked?: boolean }) {
  const live = useLive();
  const read = useToolQuery(PROJECT_TOOLS.approvals, { ...projectRef, limit: FIRST_PAGE }, { enabled: live });
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const mode = read.data?.approvals.mode;
  const save = (next: ApprovalMode) => {
    if (next === mode) return;
    setBusy(true);
    setProblem(null);
    hubCall(PROJECT_TOOLS.approvalsSet, { ...projectRef, mode: next }).then(
      () => {
        setBusy(false);
        refetch([PROJECT_TOOLS.approvals]);
      },
      (e: unknown) => {
        setBusy(false);
        setProblem(errorText(e));
      },
    );
  };
  // Plain words: the lookup's own error names the tool and the bot, which mean nothing to the person.
  const failed = mode === undefined && read.isError;
  return (
    <SettingsRow
      reveal="projects.approvals"
      title={ASK_TITLE}
      hint={<HintLines lines={["Before its lead sends, shares or confirms something.", ...MODES.map((m) => [m.label, m.description] as const), FLOORS]} />}
      line={failed ? "Couldn't load this setting." : problem === null ? null : <span role="alert">{problem}</span>}
      lineTone="danger"
      control={
        failed ? (
          <Button disabled={!live || read.isFetching} onClick={() => void read.refetch()}>
            Try again
          </Button>
        ) : (
          // Until the workspace answers, nothing is pressed and nothing can be.
          <Segmented<ApprovalMode | "">
            label={ASK_TITLE}
            options={OPTIONS}
            value={mode ?? ""}
            disabled={!live || busy || locked || mode === undefined}
            onChange={(v) => v !== "" && save(v)}
          />
        )
      }
    />
  );
}

/**
 * What ran without asking in one bot, on Workspace › Audit log: the newest few, Show all for the rest. Nothing while the
 * workspace hasn't answered.
 */
export function RanWithoutAsking({ projectRef, title }: { projectRef: Ref; title: string }) {
  const live = useLive();
  const read = useToolQuery(PROJECT_TOOLS.approvals, { ...projectRef, limit: FIRST_PAGE }, { enabled: live });
  if (read.data === undefined) return read.isError ? <Text tone="danger">{errorText(read.error)}</Text> : null;
  return <ApprovedLog projectRef={projectRef} first={read.data} title={title} />;
}

function ApprovedLog({ projectRef, first, title }: { projectRef: Ref; first: ProjectApprovalsOutput; title: string }) {
  // What Show all holds: the first page as it was when opened, then each older page read after it.
  const [all, setAll] = useState<Pages | null>(null);
  const rows = fold(first.log);
  const more = hasMore(rows, first.older);
  return (
    <SettingsRow
      title={title}
      hint="Actions the checker let through, or that ran because the bot never asks, newest first, with the reason. Show in chat takes you to each one in the chat."
      line={first.log.length === 0 ? "Nothing yet." : null}
      control={
        more ? (
          <Button variant="ghost" aria-expanded={all !== null} onClick={() => setAll(all === null ? { log: first.log, older: first.older } : null)}>
            {all === null ? showAllWord(first.total) : "Show fewer"}
          </Button>
        ) : undefined
      }
    >
      {first.log.length === 0 ? null : all === null ? (
        <LogList projectRef={projectRef} rows={rows.slice(0, SHOWN)} />
      ) : (
        <AllLog projectRef={projectRef} pages={all} onPage={(page) => setAll((now) => (now === null ? now : addPage(now, page)))} />
      )}
    </SettingsRow>
  );
}

/** The whole log in a bounded list: an older page reads as it scrolls near its end, or with Show older. */
function AllLog({ projectRef, pages, onPage }: { projectRef: Ref; pages: Pages; onPage: (page: Pages) => void }) {
  const hubCall = useHubCall();
  const live = useLive();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const older = pages.older;
  const load = () => {
    if (older === undefined || busy || !live) return;
    setBusy(true);
    setProblem(null);
    hubCall(PROJECT_TOOLS.approvals, { ...projectRef, limit: PAGE, before: older }).then(
      (page) => {
        setBusy(false);
        onPage({ log: page.log, older: page.older });
      },
      (e: unknown) => {
        setBusy(false);
        setProblem(errorText(e));
      },
    );
  };
  const nearEnd = (e: UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    if (problem === null && el.scrollTop + el.clientHeight >= el.scrollHeight - 160) load();
  };
  return (
    <div className={s.logAll} onScroll={nearEnd}>
      <LogList projectRef={projectRef} rows={fold(pages.log)} />
      {older === undefined ? null : (
        <div className={s.inline}>
          <Button variant="ghost" disabled={busy || !live} onClick={load}>
            Show older
          </Button>
          {problem === null ? null : (
            <Text size="sm" tone="danger">
              {problem}
            </Text>
          )}
        </div>
      )}
    </div>
  );
}

function LogList({ projectRef, rows }: { projectRef: Ref; rows: ReadonlyArray<LogRow> }) {
  return (
    <SettingsList label="Ran without asking">
      {rows.map(({ entry: e, count }, i) => (
        <SettingsListRow
          key={`${e.at}-${String(i)}`}
          label={e.what}
          name={prose(e.what)}
          meta={timesWord(count)}
          controls={
            e.messageId === undefined ? undefined : (
              <Button variant="ghost" onClick={() => navigate({ id: "project", project: projectRef, message: e.messageId ?? null })}>
                Show in chat
              </Button>
            )
          }
        >
          <Text size="sm" tone="quiet" tabular>
            {`${shortClock(e.at)} · ${logWhy(e)}`}
          </Text>
        </SettingsListRow>
      ))}
    </SettingsList>
  );
}
