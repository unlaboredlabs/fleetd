// One change, in the list's place: one line with the way back and, at its end, actions gated by `can`, Changes (the
// files and their diff, with inline comments), and the overflow menu; then its title and where it stands, and under
// them a summary of where it is and what it waits on, the description, comments, checks, reviews and their findings,
// and its history. Same page whether the change uses a pull request or not: only its label and `can` differ.
import { changeLabel, hostOf, HOSTS, isWebUrl, repoChangeRef, webHostOf } from "../../../shared/gitHost";
import { ChevronLeft, ExternalLink } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { useData, useDataLayer, useToolQuery } from "../../src/data/react";
import { selectLiveAgents } from "../../src/data/selectors";
import { projectKey } from "../../src/data/store";
import type { PrCheck, PrGetOutput, PrReviewEntry, PrRow, ProjectRef } from "../../../shared/contracts";
import { ranName } from "../../../shared/modelLabel";
import { machineCode } from "../chat/format";
import { Button, Markdown, StatusChip, Text, Tooltip, Truncate, cx, toast, type TextTone } from "../../ui";
import { AgentRowLink } from "../agents/AgentsPane";
import { navigate } from "../shell/navigation";
import { panelRoute } from "../shell/routes";
import { readChangesAhead } from "./ahead";
import { CheckIcon, ChecksMark, WithCode } from "./Bits";
import { ChangeMenu, HoldButton, ReleaseButton } from "./ChangeActions";
import { RecordChecks, RecordHistory, RecordReviewers } from "./ChangeRecordView";
import { ChangeComments, isResolvableThread } from "./ChangeThreads";
import { allowedByText, canAct, whoWords } from "./changeCalls";
import { DiffPane } from "./DiffPane";
import { Council } from "./Council";
import { MergeButton } from "./MergeButton";
import { Reviewers } from "./Reviewers";
import { councilOf } from "./councilWords";
import { errorText, useHubCall, useLive, useRefetch } from "../settings/hub";
import {
  MARK_URGENT_HINT,
  UNMARK_URGENT_HINT,
  URGENT_HINT,
  authorWords,
  canPrioritize,
  checkTook,
  checkWord,
  checksDetail,
  checksWord,
  findingsWord,
  githubLine,
  isOpen,
  mergeRuleWords,
  movedWords,
  reviewerWords,
  reviewsWord,
  saysItsWait,
  sortChecks,
  stateLine,
  stat,
  verdictWord,
  waitsOn,
  when,
  type Tone,
} from "./words";
import s from "./prs.module.css";

export type PrTab = "overview" | "changes";

export const openExternal = (url: string, repo?: string): void => {
  void window.fleetd.openExternal(url).then((o) => {
    if (!o.ok) toast({ title: `Couldn’t open ${(repo ? hostOf(repo) : webHostOf(url) ?? HOSTS.github).name}`, description: o.message, tone: "danger" });
  });
};

/** Passed checks fold away past this many, so the failing ones stay in sight. */
const PASSED_SHOWN = 5;
const HISTORY_SHOWN = 4;

interface PrDetailProps {
  readonly repo: string;
  readonly number: number;
  readonly row: PrRow | undefined;
  readonly nowMs: number | undefined;
  readonly tab: PrTab;
  readonly onTab: (tab: PrTab) => void;
  /** To the list it opened from. */
  readonly onBack: () => void;
  /** The screen already says GitHub wasn't reached. */
  readonly githubSaid: boolean;
  /** The bot whose PRs these are: a review's follow-up opens its task in its panel. */
  readonly project?: ProjectRef | undefined;
}

/** One PR's top line: the way back to the list (to the bot's one page in Simple view, which has no list), and at its end
 * what the PR's view adds. */
export function PrTop({ onBack, project, children }: { onBack: () => void; project: ProjectRef | undefined; children?: ReactNode }) {
  const simple = useData((st) => project !== undefined && st.projects[projectKey(project)]?.simpleMode === true);
  return (
    <div className={s.prTop}>
      <Button variant="quiet" size="sm" icon={<ChevronLeft aria-hidden />} onClick={onBack}>
        {simple ? "Back" : "All changes"}
      </Button>
      {children === undefined ? null : <span className={s.prTools}>{children}</span>}
    </div>
  );
}

export function PrDetail({ repo, number, row, nowMs, tab, onTab, onBack, githubSaid, project }: PrDetailProps) {
  const query = useToolQuery("pr_get", { repo, number, threads: true });
  const fresh = useData((st) => st.fresh);
  const data = query.data;
  const pr = data?.pr ?? row;
  const liveAgents = useData(selectLiveAgents);
  const models = useMemo(() => {
    const map = new Map<string, string>();
    if (liveAgents !== undefined) {
      for (const a of liveAgents) {
        const name = ranName(a.row.modelName, a.row.model).trim();
        if (name === "") continue;
        map.set(a.id, name);
        if (a.row.taskId !== undefined) map.set(a.row.taskId, name);
      }
    }
    const councilLanes = pr?.council?.lanes;
    if (councilLanes !== undefined) {
      for (const l of councilLanes) {
        if (l.taskId !== undefined && l.model.trim() !== "") map.set(l.taskId, l.model.trim());
      }
    }
    const recReviewers = data?.record?.reviewers;
    if (recReviewers !== undefined) {
      for (const r of recReviewers) {
        const tid = r.who.agent?.taskId;
        if (tid !== undefined && r.model !== undefined && r.model.trim() !== "") map.set(tid, r.model.trim());
      }
    }
    return map;
  }, [liveAgents, pr?.council?.lanes, data?.record?.reviewers]);
  const layer = useDataLayer();
  const [focusTarget, setFocusTarget] = useState<{ readonly path: string; readonly line?: number | undefined } | null>(null);
  // Changes' files are asked for with the change itself, so the switch shows them at once.
  const live = useData((st) => st.fresh && st.hub.phase === "live");
  useEffect(() => {
    if (live) void readChangesAhead(layer, { repo, number });
  }, [layer, repo, number, live]);

  const jumpToLine = useCallback(
    (path: string, line?: number) => {
      setFocusTarget({ path, line });
      onTab("changes");
    },
    [onTab],
  );
  const clearFocus = useCallback(() => setFocusTarget(null), []);

  const label = changeLabel(number);

  if (pr === undefined) {
    // Nothing held and no hub to ask: "Loading" would never finish.
    return (
      <>
        <PrTop project={project} onBack={onBack} />
        {!fresh ? (
          <div className={s.paneNote} data-screen="prs.detail.offline">
            <Text tone="quiet">{label} shows once you’re connected.</Text>
          </div>
        ) : query.isError ? (
          <div className={s.paneNote} data-screen="prs.detail.error" role="alert">
            <Text tone="quiet">Couldn’t load {label}.</Text>
            <Button onClick={() => void query.refetch()}>Retry</Button>
          </div>
        ) : (
          <div className={s.paneNote} data-screen="prs.detail.loading" aria-busy="true">
            <Text tone="quiet">Loading {label}…</Text>
          </div>
        )}
      </>
    );
  }

  // The hub's clock from the list's answer; a change opened before the list answered reads against its own update.
  const now = nowMs ?? Date.parse(pr.updatedAt);
  const state = stateLine(pr);
  const additions = data?.additions;
  const deletions = data?.deletions;
  const files = data?.changedFiles;
  const changes = tab === "changes";
  const host = hostOf(pr.repo);
  const prLabelText = changeLabel(pr.number);
  const ref = repoChangeRef(pr.repo, pr.number);
  const baseBranch = data?.record?.baseBranch ?? data?.baseBranch;
  const where = pr.branch === undefined ? ref : `${ref} · ${baseBranch === undefined ? pr.branch : `${pr.branch} → ${baseBranch}`}`;
  const can = data?.can;
  const showPriority = can !== undefined ? canAct(can, "urgent") : canPrioritize(pr);
  return (
    <div className={s.pr} data-screen={data !== undefined ? "prs.detail" : query.isError ? "prs.detail.error" : "prs.detail.loading"}>
      <PrTop project={project} onBack={onBack}>
        {changes && can !== undefined && canAct(can, "hold") ? <HoldButton repo={pr.repo} number={pr.number} variant="quiet" size="sm" /> : null}
        {changes && can !== undefined && canAct(can, "release") ? <ReleaseButton repo={pr.repo} number={pr.number} variant="secondary" size="sm" /> : null}
        {showPriority ? <Priority repo={pr.repo} number={pr.number} urgent={pr.urgent === true} /> : null}
        <Tooltip content={changes ? "Back to the change" : "The files it changes, and their diff"}>
          <Button variant={changes ? "secondary" : "quiet"} size="sm" aria-pressed={changes} data-changes="" onClick={() => onTab(changes ? "overview" : "changes")}>
            Changes
            {files === undefined ? null : <span className={s.prCount}>{stat(files)}</span>}
          </Button>
        </Tooltip>
        {isWebUrl(pr.url) ? (
          <Tooltip content={`Open on ${host.name}`}>
            <Button variant="quiet" size="sm" iconOnly aria-label={`Open on ${host.name}`} onClick={() => openExternal(pr.url, pr.repo)}>
              <ExternalLink aria-hidden />
            </Button>
          </Tooltip>
        ) : null}
        {can !== undefined ? <ChangeMenu pr={pr} can={can} project={project} /> : null}
      </PrTop>
      <div className={s.prHead}>
        <Truncate as="h2" size="lg" strong lines={3} expand="inline">
          {pr.title === "" ? prLabelText : pr.title}
        </Truncate>
        <div className={s.prMeta}>
          <StatusChip tone={state.tone}>{state.word}</StatusChip>
          {pr.urgent === true && isOpen(pr) ? (
            <Tooltip content={URGENT_HINT}>
              <span className={s.urgent} tabIndex={0} data-urgent="">
                <Text size="xs" tone="inherit">
                  Urgent
                </Text>
              </span>
            </Tooltip>
          ) : null}
          {/* Its repo and branch are its number's hover: the line says where it stands. */}
          <Tooltip content={<span data-text="code">{where}</span>}>
            <span className={s.prRef} tabIndex={0}>
              <Text size="xs" tone="quiet" tabular>
                {prLabelText}{host.id === "github" ? "" : ` · ${host.name}`}
              </Text>
            </span>
          </Tooltip>
          {pr.hostPr !== undefined && isWebUrl(pr.hostPr.url) ? (
            <button type="button" className={s.metaLink} onClick={() => openExternal(pr.hostPr?.url ?? "", pr.repo)}>
              <span>{`${changeLabel(pr.hostPr.number)} on ${host.name}`}</span>
              <ExternalLink className={s.metaLinkIcon} aria-hidden />
            </button>
          ) : null}
          {additions !== undefined && deletions !== undefined ? (
            <Text size="xs" tone="quiet" tabular>
              <span className={s.add}>+{stat(additions)}</span> <span className={s.del}>−{stat(deletions)}</span>
            </Text>
          ) : null}
        </div>
      </div>
      {changes ? (
        <div className={s.changesPanel}>
          <DiffPane
            repo={repo}
            number={pr.number}
            githubDown={data?.githubError !== undefined}
            hasHostUrl={isWebUrl(pr.url)}
            threads={data?.threads}
            canComment={canAct(can, "comment")}
            now={now}
            models={models}
            focusTarget={focusTarget}
            onFocusConsumed={clearFocus}
          />
        </div>
      ) : (
        <div className={s.overview}>
          <Overview
            pr={pr}
            data={data}
            now={now}
            models={models}
            githubSaid={githubSaid}
            project={project}
            onJumpToLine={jumpToLine}
            rest={
              !fresh ? (
                <div className={s.paneNote}>
                  <Text tone="quiet">The rest of {prLabelText} shows once you’re connected.</Text>
                </div>
              ) : query.isError ? (
                <div className={s.paneNote} role="alert">
                  <Text tone="quiet">Couldn’t load the rest of {prLabelText}.</Text>
                  <Button onClick={() => void query.refetch()}>Retry</Button>
                </div>
              ) : (
                <div className={s.paneNote} aria-busy="true">
                  <Text tone="quiet">Loading…</Text>
                </div>
              )
            }
          />
        </div>
      )}
    </div>
  );
}

/**
 * A person's priority on one PR (`pr_priority`): Mark urgent moves it ahead of other work, Remove priority puts it back
 * in its normal place. Only the order changes; the workspace refuses anyone but a person, and says so here.
 */
function Priority({ repo, number, urgent }: { repo: string; number: number; urgent: boolean }) {
  const live = useLive();
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [pending, setPending] = useState(false);
  const set = useCallback(() => {
    const next = !urgent;
    setPending(true);
    hubCall("pr_priority", { repo, number, urgent: next }).then(
      () => {
        setPending(false);
        refetch(["pr_get", "pr_list"]);
      },
      (e: unknown) => {
        setPending(false);
        toast({
          title: next ? `Couldn’t mark ${changeLabel(number)} urgent` : `Couldn’t remove ${changeLabel(number)}’s priority`,
          description: errorText(e),
          tone: "danger",
        });
      },
    );
  }, [hubCall, refetch, repo, number, urgent]);
  return (
    <Tooltip content={urgent ? UNMARK_URGENT_HINT : MARK_URGENT_HINT}>
      <Button variant="quiet" size="sm" data-priority={urgent ? "urgent" : "normal"} disabled={!live || pending} aria-busy={pending || undefined} onClick={set}>
        {urgent ? "Remove priority" : "Mark urgent"}
      </Button>
    </Tooltip>
  );
}

/**
 * The summary, then the description, comments, checks, reviews and its history. Until pr_get answers (`data` undefined)
 * the summary says what the list's row knows, and `rest` stands where the others come; a fact the row doesn't settle is
 * left open, never given as none.
 */
function Overview({
  pr,
  data,
  now,
  models,
  githubSaid,
  project,
  onJumpToLine,
  rest,
}: {
  pr: PrRow;
  data: PrGetOutput | undefined;
  now: number;
  models: ReadonlyMap<string, string>;
  githubSaid: boolean;
  project: ProjectRef | undefined;
  onJumpToLine: (path: string, line?: number) => void;
  rest: ReactNode;
}) {
  const state = stateLine(pr);
  const record = data?.record;
  const checks = checksWord(pr.checks, pr, data?.checks, record?.checks);
  // What closed one keeps of its reviews is only in its own read.
  const reviews = data === undefined && !isOpen(pr) ? undefined : reviewsWord(pr, data?.reviews);
  const author = record?.writtenBy !== undefined ? whoWords(record.writtenBy, pr.repo, { models }) : authorWords(pr.author, pr.repo, { models });
  const allowed = allowedByText(record?.allowedBy);
  const host = hostOf(pr.repo).name;
  // The workspace's one verdict; an older workspace sends only its reviews' texts, shown as they were.
  const council = councilOf(pr);
  const rule = mergeRuleWords(pr.queue?.mergeRule);
  const can = data?.can;
  const showMerge =
    can !== undefined
      ? canAct(can, "merge")
      : isOpen(pr) && council?.verdict !== "needs-you" && waitsOn(pr.queue) !== undefined && pr.queue?.canMerge === true;
  const showHold = canAct(can, "hold");
  const showRelease = canAct(can, "release");
  const showLegacyHost = can === undefined && isOpen(pr) && council?.verdict !== "needs-you" && waitsOn(pr.queue) !== undefined && isWebUrl(pr.url);
  const showSummaryActions = showMerge || showHold || showRelease || showLegacyHost;
  return (
    <div className={s.measure}>
      {data?.githubError !== undefined && !githubSaid ? (
        <div className={s.notice} role="status">
          <Text size="sm" tone="warning">
            {pr.checks !== undefined ? githubLine([pr], host) : `${host} couldn’t be reached, so the description, checks and files may be missing.`}
          </Text>
          <Text size="xs" tone="quiet">
            <WithCode text={data.githubError} />
          </Text>
        </div>
      ) : null}
      <div className={s.summary} aria-label="Summary" role="group">
        <div className={s.summaryState}>
          <Text size="md" tone={SUMMARY_TONE[state.tone]} strong={state.tone === "failed" || state.tone === "needs-you"}>
            {state.sentence}
          </Text>
          {/* A wait for a person is said whole above; a stopped review's why is in its Review section. */}
          {isOpen(pr) && pr.hold === undefined && pr.queue?.reason !== undefined && pr.queue.reason !== "" && !saysItsWait(pr.queue) && council?.verdict !== "needs-you" ? (
            <Text size="sm" tone="quiet" preserveLines className={s.reason}>
              <WithCode text={pr.queue.reason} />
            </Text>
          ) : null}
        </div>
        {showSummaryActions ? (
          <div className={s.summaryActions}>
            {showMerge ? <MergeButton pr={pr} canMerge={can !== undefined ? true : undefined} /> : null}
            {showHold ? <HoldButton repo={pr.repo} number={pr.number} variant="secondary" /> : null}
            {showRelease ? <ReleaseButton repo={pr.repo} number={pr.number} variant={showMerge ? "secondary" : "primary"} /> : null}
            {showLegacyHost ? (
              <Button variant="secondary" icon={<ExternalLink aria-hidden />} onClick={() => openExternal(pr.url, pr.repo)}>
                {pr.queue?.heldFor === "approval" ? `Approve on ${host}` : `Open on ${host}`}
              </Button>
            ) : null}
          </div>
        ) : null}
        <dl className={s.facts}>
          {pr.hold !== undefined ? (
            <Fact label="Hold">
              <Text size="sm" tone="warning" tabular>
                {`${whoWords(pr.hold.by, pr.repo, { models })} · ${when(pr.hold.at, now)}`}
              </Text>
              {pr.hold.why !== undefined && pr.hold.why.trim() !== "" ? (
                <Text size="xs" tone="quiet">
                  {pr.hold.why}
                </Text>
              ) : null}
            </Fact>
          ) : null}
          {/* A repo without automatic checks has none to say anything of. */}
          {checks === undefined && (pr.checks !== undefined || record !== undefined) ? null : (
            <Fact label="Checks">
              {checks !== undefined ? (
                <ChecksMark hint={checks} size="sm" />
              ) : data === undefined ? (
                <Unread />
              ) : (
                <Text size="sm" tone="quiet">
                  Not known: {host} wasn’t reached.
                </Text>
              )}
            </Fact>
          )}
          <Fact label={council === undefined ? "Reviews" : "Review"}>
            {reviews === undefined && data === undefined ? (
              <Unread />
            ) : (
              <Text size="sm" tone={reviews?.tone === "failed" ? "danger" : reviews?.tone === "needs-you" ? "warning" : reviews === undefined ? "quiet" : "default"}>
                {reviews?.text ?? (record !== undefined && record.reviewers.length > 0 ? `${String(record.reviewers.length)} recorded` : "None asked for.")}
              </Text>
            )}
            {pr.state === "open" && isOpen(pr) && data?.reviewAssignment !== undefined && data.reviewAssignment.reviewers.length > 0 ? (
              <Reviewers repo={pr.repo} number={pr.number} assignment={data.reviewAssignment} />
            ) : null}
          </Fact>
          {allowed !== undefined && record?.allowedBy !== undefined ? (
            <Fact label="Allowed by">
              <Text size="sm" tabular>
                {allowed}
                <Text size="sm" tone="quiet" tabular>
                  {` · ${when(record.allowedBy.at, now)}`}
                </Text>
              </Text>
            </Fact>
          ) : rule === undefined || !isOpen(pr) ? null : (
            <Fact label="Who merges">
              <Text size="sm">
                <WithCode text={rule} />
              </Text>
            </Fact>
          )}
          <Fact label="Written by">
            {author === undefined && data === undefined ? (
              <Unread />
            ) : (
              <Text size="sm" tone={author === undefined ? "quiet" : "default"}>
                {author ?? "Not known."}
              </Text>
            )}
            {pr.author.title !== undefined && pr.author.title !== "" && pr.author.title !== pr.title && pr.author.title !== author ? (
              <Text size="xs" tone="quiet">
                Asked to: {pr.author.title}
              </Text>
            ) : null}
          </Fact>
          {record?.orderedBy !== undefined && record.orderedBy.name !== "" ? (
            <Fact label="Ordered by">
              <Text size="sm">{record.orderedBy.name}</Text>
            </Fact>
          ) : null}
          {record?.landed !== undefined ? (
            <Fact label="Landed">
              <span className={s.landedLine}>
                <Text size="sm" mono tabular>
                  {record.landed.sha.slice(0, 7)}
                </Text>
                <Text size="sm" tone="quiet" tabular>
                  {when(record.landed.at, now)}
                </Text>
                {record.landed.undoneBy !== undefined ? (
                  project !== undefined ? (
                    <button
                      type="button"
                      className={s.inlineLink}
                      onClick={() => navigate(panelRoute(project, { tab: "prs", pr: { repo: pr.repo, number: record.landed?.undoneBy ?? pr.number } }))}
                    >
                      {`Undone by ${changeLabel(record.landed.undoneBy)}`}
                    </button>
                  ) : (
                    <Text size="sm" tone="quiet">
                      {`Undone by ${changeLabel(record.landed.undoneBy)}`}
                    </Text>
                  )
                ) : null}
              </span>
            </Fact>
          ) : null}
          <Fact label="Opened">
            <Text size="sm" tabular>
              {when(pr.createdAt, now)}
              <Text size="sm" tone="quiet" tabular>
                {pr.mergedAt !== undefined ? ` · merged ${when(pr.mergedAt, now)}` : ` · updated ${when(pr.updatedAt, now)}`}
              </Text>
            </Text>
          </Fact>
        </dl>
      </div>

      {isOpen(pr) ? <AtWork repo={pr.repo} number={pr.number} reviewed={council?.verdict === "approved"} /> : null}

      {data === undefined ? rest : <Rest pr={pr} data={data} now={now} models={models} project={project} onJumpToLine={onJumpToLine} />}
    </div>
  );
}

/** A fact its row doesn't settle, while the change's own read is out. */
const Unread = () => (
  <Text size="sm" tone="quiet">
    …
  </Text>
);

/** What only pr_get says: the description, comments, checks, reviews and their findings, and its history. */
function Rest({
  pr,
  data,
  now,
  models,
  project,
  onJumpToLine,
}: {
  pr: PrRow;
  data: PrGetOutput;
  now: number;
  models: ReadonlyMap<string, string>;
  project: ProjectRef | undefined;
  onJumpToLine: (path: string, line?: number) => void;
}) {
  const host = hostOf(pr.repo).name;
  const council = councilOf(pr);
  const threads = data.threads ?? [];
  const canComment = canAct(data.can, "comment");
  const resolvableThreads = threads.filter((t) => isResolvableThread(pr.number, t));
  const openThreads = resolvableThreads.filter((t) => t.resolved === undefined).length;
  const commentsAside =
    resolvableThreads.length === 0 ? undefined : openThreads === 0 ? "all resolved" : openThreads === 1 ? "1 open" : `${String(openThreads)} open`;
  const record = data.record;
  const recordedReviewers = record?.reviewers ?? [];
  const hasRecordedHistory = (record?.history.length ?? 0) > 0;
  const checksAside = checksDetail(pr.checks, data.checks, record?.checks) || undefined;
  return (
    <>
      <Section title="Description">
        {data.body.trim() === "" ? (
          <Text size="sm" tone="quiet">
            No description.
          </Text>
        ) : (
          <Markdown source={machineCode(data.body)} />
        )}
      </Section>

      {threads.length > 0 || canComment ? (
        <Section title="Comments" aside={commentsAside}>
          <ChangeComments repo={pr.repo} number={pr.number} threads={threads} canComment={canComment} now={now} models={models} onJumpToLine={onJumpToLine} />
        </Section>
      ) : null}

      {data.checks.length > 0 ? (
        <Section title="Checks" aside={checksAside}>
          <Checks repo={pr.repo} checks={data.checks} />
        </Section>
      ) : record !== undefined && record.checks.length > 0 ? (
        <Section title="Checks" aside={checksAside}>
          <RecordChecks repo={pr.repo} checks={record.checks} now={now} />
        </Section>
      ) : null}

      {council !== undefined ? (
        <Section title="Review" aside={`Round ${String(council.round)} of ${String(council.rounds)}`}>
          <Council council={council} repo={pr.repo} number={pr.number} project={project} recorded={recordedReviewers} now={now} models={models} />
        </Section>
      ) : null}
      {council !== undefined && data.reviews.length === 0 ? null : data.reviews.length === 0 && recordedReviewers.length > 0 ? (
        <Section title="Review" aside={recordedReviewers.length > 1 ? String(recordedReviewers.length) : undefined}>
          <RecordReviewers repo={pr.repo} reviewers={recordedReviewers} now={now} models={models} />
        </Section>
      ) : (
        <Section title={council === undefined ? "Reviews" : `${host} reviews`} aside={data.reviews.length > 1 ? String(data.reviews.length) : undefined}>
          {data.reviews.length === 0 ? (
            <Text size="sm" tone="quiet">
              No reviews yet.
            </Text>
          ) : (
            <ol className={s.reviews}>
              {data.reviews.map((r, i) => (
                <Review key={`${r.at}\u0000${i}`} review={r} repo={pr.repo} now={now} />
              ))}
            </ol>
          )}
        </Section>
      )}

      {hasRecordedHistory && record !== undefined ? (
        <Section title="History">
          <RecordHistory repo={pr.repo} steps={record.history} now={now} models={models} />
        </Section>
      ) : data.history.length > 0 ? (
        <Section title="On its way to main">
          <History steps={data.history} now={now} />
        </Section>
      ) : null}
    </>
  );
}

/** The summary's sentence in the state's colour: a failure, a wait on you, or a merge. */
const SUMMARY_TONE: Partial<Record<Tone, TextTone>> = { failed: "danger", "needs-you": "warning", done: "success" };

const ALL_AGENTS = {} as const;

/**
 * The agents working on this PR now (its reviewers, a fixer), as the panel's agents list them; each opens its work. One
 * that ended its turn isn't at work, nor is a reviewer once the review approved it.
 */
function AtWork({ repo, number, reviewed }: { repo: string; number: number; reviewed: boolean }) {
  useToolQuery("agents_list", ALL_AGENTS);
  const agents = useData(selectLiveAgents);
  const on = useMemo(() => agents?.filter((a) => a.row.pr?.repo === repo && a.row.pr.number === number && a.row.status !== "idle" && !(reviewed && a.row.role === "reviewer")) ?? [], [agents, repo, number, reviewed]);
  if (on.length === 0) return null;
  return (
    <Section title="At work on it now">
      <div className={s.atWork}>
        {on.map((a) => (
          <AgentRowLink key={a.id} agent={a} />
        ))}
      </div>
    </Section>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={s.fact}>
      <dt>
        <Text size="xs" tone="quiet">
          {label}
        </Text>
      </dt>
      <dd>{children}</dd>
    </div>
  );
}

function Section({ title, aside, children }: { title: string; aside?: string | undefined; children: ReactNode }) {
  return (
    <section className={s.section} aria-label={title}>
      <div className={s.sectionHead}>
        <Text as="h3" size="sm" strong>
          {title}
        </Text>
        {aside !== undefined && aside !== "" ? (
          <Text size="xs" tone="quiet" tabular>
            {aside}
          </Text>
        ) : null}
      </div>
      {children}
    </section>
  );
}

function Checks({ checks, repo }: { repo: string; checks: readonly PrCheck[] }) {
  const [all, setAll] = useState(false);
  const sorted = sortChecks(checks);
  const firstPassed = sorted.findIndex((c) => checkWord(c).tone === "done");
  const cut = firstPassed === -1 ? sorted.length : firstPassed + PASSED_SHOWN;
  const shown = all ? sorted : sorted.slice(0, cut);
  return (
    <>
      <ul className={s.checks}>
        {shown.map((c, i) => {
          const word = checkWord(c);
          const took = checkTook(c);
          return (
            <li key={`${c.name}\u0000${i}`} className={s.check}>
              <CheckIcon tone={word.tone} label={word.text} />
              <span className={s.checkName} data-text="code">
                <Truncate size="sm">{c.name}</Truncate>
              </span>
              {word.tone !== "done" || word.text !== "passed" ? (
                <Text size="xs" tone={word.tone === "failed" ? "danger" : "quiet"}>
                  {word.text}
                </Text>
              ) : null}
              {took !== undefined ? (
                <span className={s.checkTook}>
                  <Text size="xs" tone="faint" tabular>
                    {took}
                  </Text>
                </span>
              ) : null}
              {isWebUrl(c.url) ? (
                <Button variant="quiet" iconOnly aria-label={`Open ${c.name} on ${hostOf(repo).name}`} onClick={() => openExternal(c.url ?? "", repo)}>
                  <ExternalLink aria-hidden />
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
      {sorted.length > shown.length ? (
        <div className={s.moreRow}>
          <Button variant="quiet" onClick={() => setAll(true)}>
            {`Show ${sorted.length - shown.length} more`}
          </Button>
        </div>
      ) : null}
    </>
  );
}

function Review({ review, repo, now }: { repo: string; review: PrReviewEntry; now: number }) {
  const verdict = verdictWord(review);
  const findings = findingsWord(review);
  return (
    <li className={cx(s.review, !review.current && s.outdated)}>
      <div className={s.reviewHead}>
        <Text size="sm" strong>
          {reviewerWords(review, repo)}
        </Text>
        <StatusChip tone={verdict.tone}>{verdict.text}</StatusChip>
        {findings !== "" ? (
          <Text size="xs" tone={(review.blocking ?? 0) > 0 ? "danger" : "quiet"}>
            {findings}
          </Text>
        ) : null}
        <span className={s.reviewWhen}>
          <Text size="xs" tone="quiet" tabular>
            {review.current ? when(review.at, now) : `${when(review.at, now)} · an earlier version`}
          </Text>
        </span>
      </div>
      {review.text.trim() !== "" ? (
        <div className={s.reviewBody}>
          <Markdown source={machineCode(review.text)} />
        </div>
      ) : null}
    </li>
  );
}

function History({ steps, now }: { steps: PrGetOutput["history"]; now: number }) {
  const [all, setAll] = useState(false);
  const known = steps.flatMap((step) => {
    const words = movedWords(step.to);
    return words === undefined ? [] : [{ at: step.at, words }];
  });
  const shown = all ? known : known.slice(0, HISTORY_SHOWN);
  return (
    <>
      <ol className={s.history}>
        {shown.map((step, i) => (
          <li key={`${step.at}\u0000${i}`} className={cx(s.step, i === 0 && s.stepNow)}>
            <span className={s.stepDot} aria-hidden />
            <Text size="sm" tone={i === 0 ? "default" : "quiet"}>
              {step.words}
            </Text>
            <span className={s.historyWhen}>
              <Text size="xs" tone="faint" tabular>
                {when(step.at, now)}
              </Text>
            </span>
          </li>
        ))}
      </ol>
      {known.length > shown.length ? (
        <div className={s.moreRow}>
          <Button variant="quiet" onClick={() => setAll(true)}>
            {`Show ${known.length - shown.length} earlier`}
          </Button>
        </div>
      ) : null}
    </>
  );
}
