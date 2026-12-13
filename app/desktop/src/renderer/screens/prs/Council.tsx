// A PR's review as one verdict (the workspace's `council` record): the line a person reads; under it one chip per
// model that reviewed it, ✓ or ✗; when the review stopped for a person, why in one line and the choices; then what
// must be fixed (fixed ones stay, marked so), what became a follow-up task, and the notes, folded. Words in
// councilWords.ts, which the phone shares. An error in here shows a line with Try again, never a blank PR.
import { Check, CornerDownRight, ExternalLink, X } from "lucide-react";
import { Component, useCallback, useState, type ReactNode } from "react";
import type { PrCouncil, PrCouncilAsk, PrCouncilFinding, ProjectRef, ReviewChoice } from "../../../shared/contracts";
import { reportError } from "../../src/Boundary";
import { Button, Text, Tooltip, cx } from "../../ui";
import { navigate } from "../shell/navigation";
import { panelRoute } from "../shell/routes";
import { errorText, useHubCall, useLive, useRefetch } from "../settings/hub";
import { choiceWords, groupsOf, laneName, laneWords, placeOf, PROVEN_BY_TEST, type Group } from "./councilWords";
import { openExternal } from "./PrDetail";
import c from "./council.module.css";

interface CouncilProps {
  readonly council: PrCouncil;
  readonly repo: string;
  readonly number: number;
  /** The bot whose PR it is, for a follow-up's task to open in its panel. */
  readonly project?: ProjectRef | undefined;
}

export function Council(props: CouncilProps) {
  return (
    <CouncilBoundary>
      <CouncilBody {...props} />
    </CouncilBoundary>
  );
}

function CouncilBody({ council, repo, number, project }: CouncilProps) {
  const groups = groupsOf(council.findings);
  return (
    <div className={c.council} data-verdict={council.verdict}>
      <Text size="md" strong tone={council.verdict === "needs-you" ? "warning" : undefined}>
        {council.line}
      </Text>
      {council.lanes.length > 0 ? (
        <ul className={c.lanes} aria-label="Reviewers">
          {council.lanes.map((l, slot) => (
            <Tooltip key={l.taskId ?? slot} content={laneWords(l)}>
              <li className={c.lane} data-verdict={l.verdict} tabIndex={0} aria-label={`${laneName(l)}: ${laneWords(l)}`}>
                {l.verdict === "approved" ? (
                  <Check className={c.laneMark} aria-hidden />
                ) : l.verdict === "blocked" ? (
                  <X className={c.laneMark} aria-hidden />
                ) : (
                  <span className={c.laneWait} aria-hidden />
                )}
                <Text size="xs">{laneName(l)}</Text>
              </li>
            </Tooltip>
          ))}
        </ul>
      ) : null}
      {council.ask !== undefined ? <Ask key={council.ask.revision} {...council.ask} repo={repo} number={number} /> : null}
      {groups.map((g) =>
        g.bucket === "note" ? <Notes key={g.bucket} group={g} project={project} /> : <FindingGroup key={g.bucket} group={g} project={project} />,
      )}
    </div>
  );
}

/** review_choose for one PR: the call, whether it's on its way, and the workspace's refusal. */
export function useChoose(repo: string, number: number, revision?: string) {
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [pending, setPending] = useState<ReviewChoice | null>(null);
  const [chosen, setChosen] = useState<ReviewChoice | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const choose = useCallback(
    (choice: ReviewChoice) => {
      setPending(choice);
      setProblem(null);
      hubCall("review_choose", { repo, number, choice, ...(revision !== undefined ? { revision } : {}) }).then(
        () => {
          setPending(null);
          setChosen(choice);
          refetch(["pr_get", "pr_list"]);
        },
        (e: unknown) => {
          setPending(null);
          setProblem(errorText(e));
        },
      );
    },
    [hubCall, refetch, repo, number, revision],
  );
  return { choose, pending, chosen, problem };
}

function Ask({ why, choices, revision, repo, number }: PrCouncilAsk & { repo: string; number: number }) {
  const live = useLive();
  const { choose, pending, chosen, problem } = useChoose(repo, number, revision);
  return (
    <div className={c.ask} role="group" aria-label="Review limit">
      <Text size="sm">{why}</Text>
      {chosen !== null ? (
        <Text size="sm" tone="quiet">{`${choiceWords(choices.find((c) => c.id === chosen) ?? { id: chosen, label: "" })}: done.`}</Text>
      ) : (
        <div className={c.choices}>
          {choices.map((choice, i) => (
            <Button
              key={choice.id}
              size="sm"
              variant={i === 0 ? "primary" : "secondary"}
              disabled={!live || pending !== null}
              aria-busy={pending === choice.id || undefined}
              onClick={() => choose(choice.id)}
            >
              {choiceWords(choice)}
            </Button>
          ))}
        </div>
      )}
      {problem !== null ? (
        <div role="alert">
          <Text size="sm" tone="danger">
            {problem}
          </Text>
        </div>
      ) : null}
    </div>
  );
}

function GroupHead({ title, count, children }: { title: string; count: number; children?: ReactNode }) {
  return (
    <div className={c.groupHead}>
      <Text as="h4" size="sm" strong>
        {title}
      </Text>
      <Text size="xs" tone="quiet" tabular>
        {String(count)}
      </Text>
      {children}
    </div>
  );
}

function FindingGroup({ group, project }: { group: Group; project: ProjectRef | undefined }) {
  return (
    <section className={c.group} aria-label={group.title}>
      <GroupHead title={group.title} count={group.findings.length} />
      <Findings items={group.findings} project={project} />
    </section>
  );
}

function Notes({ group, project }: { group: Group; project: ProjectRef | undefined }) {
  const [open, setOpen] = useState(false);
  return (
    <section className={c.group} aria-label={group.title}>
      <GroupHead title={group.title} count={group.findings.length}>
        <Button size="sm" variant="quiet" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? "Hide" : "Show"}
        </Button>
      </GroupHead>
      {open ? <Findings items={group.findings} project={project} /> : null}
    </section>
  );
}

function Findings({ items, project }: { items: readonly PrCouncilFinding[]; project: ProjectRef | undefined }) {
  return (
    <ol className={c.findings}>
      {items.map((f, i) => (
        <Finding key={`${f.path ?? ""}:${String(f.line ?? "")}\u0000${String(i)}`} f={f} project={project} />
      ))}
    </ol>
  );
}

function Finding({ f, project }: { f: PrCouncilFinding; project: ProjectRef | undefined }) {
  const fixed = f.state === "fixed";
  const place = placeOf(f);
  // The meta line: where (short; the full path its hover) · who found it, or how it was proven · what became of it.
  const parts: ReactNode[] = [];
  if (place !== undefined)
    parts.push(
      <Tooltip key="at" content={<span data-text="code">{place.full}</span>}>
        <span className={c.path} tabIndex={0}>
          {place.short}
        </span>
      </Tooltip>,
    );
  if (f.proof?.kind === "test" && f.proof.url !== undefined) parts.push(<TestLink key="by" words={f.by === "" ? PROVEN_BY_TEST : f.by} proof={f.proof} />);
  else if (f.by !== "") parts.push(<span key="by">{f.by}</span>);
  if (f.after !== undefined && f.after !== "") {
    if (f.bucket === "followup") parts.push(<TaskLink key="after" title={f.after} taskId={f.taskId} project={project} />);
    else
      parts.push(
        <span key="after" className={cx(!fixed && f.bucket === "must" && c.repeat)}>
          {f.after}
        </span>,
      );
  }
  return (
    <li className={cx(c.finding, fixed && c.fixed)} data-bucket={f.bucket} data-state={f.state}>
      <span className={c.mark} data-bucket={f.bucket} data-state={f.state} role={fixed ? "img" : undefined} aria-label={fixed ? "Fixed" : undefined}>
        {f.bucket === "followup" ? <CornerDownRight aria-hidden /> : fixed ? <Check aria-hidden /> : null}
      </span>
      <span className={c.body}>
        <Text size="sm">{f.claim}</Text>
        {parts.length > 0 ? (
          <span className={c.meta}>
            {parts.map((p, i) => (
              <span key={i} className={c.metaPart}>
                {p}
              </span>
            ))}
          </span>
        ) : null}
      </span>
    </li>
  );
}

/** A failing-test proof, linked to the test; its hover names the test, or the command that runs it. */
function TestLink({ words, proof }: { words: string; proof: NonNullable<PrCouncilFinding["proof"]> }) {
  const url = proof.url ?? "";
  const name = proof.test ?? proof.command;
  return (
    <Tooltip content={name === undefined ? "Open the test" : <span data-text="code">{name}</span>}>
      <button type="button" className={c.link} onClick={() => openExternal(url)}>
        {words}
        <ExternalLink className={c.linkIcon} aria-hidden />
      </button>
    </Tooltip>
  );
}

/** A follow-up's task: its title, opening the task in the bot's panel once the lead has filed it. */
function TaskLink({ title, taskId, project }: { title: string; taskId: string | undefined; project: ProjectRef | undefined }) {
  const words = `Task: ${title}`;
  if (taskId === undefined || project === undefined) return <span className={c.task}>{words}</span>;
  return (
    <button type="button" className={cx(c.link, c.task)} onClick={() => navigate(panelRoute(project, { tab: "agents", agent: taskId }))}>
      {words}
    </button>
  );
}

/** The review's own boundary: a render error here leaves the PR page up, with Try again. */
class CouncilBoundary extends Component<{ children: ReactNode }, { failed: boolean; mount: number }> {
  override state = { failed: false, mount: 0 };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(error: unknown): void {
    reportError("the PR's review hit an error", error);
  }

  override render(): ReactNode {
    if (this.state.failed)
      return (
        <div className={c.crashed} role="alert" data-crashed="the PR's review">
          <Text size="sm" tone="quiet">
            Couldn’t show the review.
          </Text>
          <Button size="sm" variant="secondary" onClick={() => this.setState((s) => ({ failed: false, mount: s.mount + 1 }))}>
            Try again
          </Button>
        </div>
      );
    return (
      <div key={this.state.mount} style={{ display: "contents" }}>
        {this.props.children}
      </div>
    );
  }
}
