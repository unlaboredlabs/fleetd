// Settings › Workspace › Usage (#/settings/hub/usage), for the workspace's owners and admins, over the last 7, 30 or 90
// days (`workspace_usage`). It leads with what the models took and what those tokens are worth at API prices ("Token
// value", UsageTokens.tsx), then where that goes, by model, kind of work, bot and person. On fleetd cloud, what the
// workspace's credits paid for fleetd's computers ("Cloud spend") is a section and a column of its own, never added to
// it. Then the work done: what runs now, six figures against the period before, orders and merges over time. A person's
// orders, agents, agent hours and merges are those of the orders they started; their messages and approvals are their
// own; what no person started is a quiet row of its own. Last, the work that moved from a person's own plan to the
// workspace's key over the last 30 days, and the slowest parts of the app and calls to the workspace (Slowest.tsx).
// Counts only: nothing here says what anyone wrote.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { WorkspaceUsageCounts, WorkspaceUsageOutput, WorkspaceUsageReviewLane } from "../../../shared/contracts";
import { useToolQuery } from "../../src/data/react";
import { Avatar, Segmented, Text, cx } from "../../ui";
import { PageHead, SettingsSection } from "../settings/parts";
import { roleWord } from "./model";
import { Slowest } from "./Slowest";
import { modelName } from "../../../shared/modelLabel";
import { Columns } from "./UsageChart";
import { Table, Two, useFold, type Head, type TableRow } from "./UsageTable";
import { Headline, Kinds, MissingRuns, NOT_A_BILL, Since, TokenChart, TokenHeadlines, TokensPending, Valued, WhereItGoes, named, useTokens } from "./UsageTokens";
import { ago } from "../../../shared/workspaces";
import { PERIODS, allTokens, before, change, columnsOf, count, hours, idle, money, onCloud, ticks, tokens, usd, wait, type Better, type Period } from "../../../shared/usage";
import s from "../settings/settings.module.css";
import u from "./usage.module.css";

const viewerZone = (): string => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
};

/** How often to ask again while the workspace still adds up its token history. */
const PENDING_MS = 5_000;

const PERIOD_KEY = "fleetd.usage.days";
const savedPeriod = (): Period => {
  const v = Number(localStorage.getItem(PERIOD_KEY));
  return PERIODS.find((p) => p === v) ?? 30;
};

export function Usage({ foot }: { foot?: ReactNode } = {}) {
  const [days, setDays] = useState<Period>(savedPeriod);
  const tz = useMemo(() => viewerZone(), []);
  const query = useToolQuery("workspace_usage", { days, tz }, { keepPrevious: true });
  const pick = (d: Period) => {
    setDays(d);
    localStorage.setItem(PERIOD_KEY, String(d));
  };
  const data = query.data;
  const pending = data?.tokensPending === true;
  const { refetch } = query;
  useEffect(() => {
    if (!pending) return undefined;
    const timer = window.setInterval(() => void refetch(), PENDING_MS);
    return () => window.clearInterval(timer);
  }, [pending, refetch]);
  return (
    <div className={s.scroll} data-screen="settings.hub.usage">
      <div className={s.column}>
        <PageHead
          title="Usage"
          aside={<Segmented label="Period" options={PERIODS.map((p) => ({ value: String(p) as `${Period}`, label: `${p} days` }))} value={String(days) as `${Period}`} onChange={(v) => pick(Number(v) as Period)} />}
        />
        {data === undefined ? (
          query.error ? (
            <Text tone="danger">{query.error instanceof Error ? query.error.message : "Usage couldn't be read."}</Text>
          ) : (
            <div className={u.skeleton} aria-busy aria-label="Reading usage">
              <span />
              <span />
              <span />
              <span />
            </div>
          )
        ) : (
          <div className={cx(u.body, query.isFetching && query.isPlaceholderData && u.refetching)}>
            <Page usage={data} days={days} />
          </div>
        )}
        <div hidden={data === undefined && !query.error}>
          <Slowest />
        </div>
        {foot}
      </div>
    </div>
  );
}

function Page({ usage: given, days }: { usage: WorkspaceUsageOutput; days: Period }) {
  const usage = useMemo(() => named(given), [given]);
  const cloud = onCloud(usage);
  const t = useTokens(usage);
  const [measure, setMeasure] = useState<"value" | "tokens">("value");
  const [lit, setLit] = useState<string>();
  const people = peopleTable(usage, cloud);
  const bots = botsTable(usage, cloud);
  return (
    <>
      {t === undefined ? (
        <>
          {usage.tokensPending === true ? <TokensPending /> : null}
          <Folded title="People" hint={PEOPLE_HINT} {...people} />
          <Folded title="Bots" {...bots} />
        </>
      ) : (
        <>
          <section className={u.lead} aria-label="Token value">
            <TokenHeadlines usage={usage} days={days} measure={measure} onMeasure={setMeasure} />
            <TokenChart t={t} measure={measure} lit={lit} />
            <span className={u.leadFoot}>
              <Kinds t={t.value.total} />
              <span className={u.notes}>
                <MissingRuns n={usage.missingTokenRuns ?? 0} />
                <Since usage={usage} />
              </span>
            </span>
          </section>
          <WhereItGoes usage={usage} t={t.value} people={people} bots={bots} onPoint={setLit} />
        </>
      )}
      {cloud ? <CloudSpend usage={usage} days={days} /> : null}
      <Work usage={usage} days={days} cloud={cloud} />
      <Review usage={usage} />
      <KeyFallbacks usage={usage} />
    </>
  );
}

/** What runs now, the page's one line of state. */
function NowLine({ usage }: { usage: WorkspaceUsageOutput }) {
  const { running, queued, waiting } = usage.now;
  const parts = [`${count(running)} ${running === 1 ? "agent" : "agents"} running now`];
  if (queued > 0) parts.push(`${count(queued)} waiting to start`);
  if (waiting > 0) parts.push(`${count(waiting)} ${waiting === 1 ? "approval" : "approvals"} waiting for an answer`);
  return (
    <div className={u.now} role="status">
      <span className={cx(u.nowDot, running > 0 && u.nowLive)} aria-hidden />
      <Text size="sm" tone="quiet">
        {parts.join(", ")}
      </Text>
    </div>
  );
}

function Tile({ label, value, delta, under, hint }: { label: string; value: string; delta?: ReturnType<typeof change>; under?: ReactNode; hint: string }) {
  return (
    <div className={u.tile} role="group" aria-label={label} title={hint}>
      <Text size="xs" tone="quiet">
        {label}
      </Text>
      <span className={u.tileValue}>
        <Text size="xl" strong tabular>
          {value}
        </Text>
        {delta !== undefined ? (
          <Text size="xs" tone={delta.tone} tabular>
            {delta.text}
          </Text>
        ) : null}
      </span>
      {under === undefined ? null : (
        <Text size="xs" tone="quiet">
          {under}
        </Text>
      )}
    </div>
  );
}

/** Real money: what the workspace's credits paid for time on fleetd's computers. Its own section and chart, in ink where
 * the models' has colours, and never added to a token value. */
function CloudSpend({ usage, days }: { usage: WorkspaceUsageOutput; days: Period }) {
  const columns = useMemo(() => columnsOf(usage.days), [usage.days]);
  const currency = usage.currency ?? "USD";
  const spent = usage.total.spendCents ?? 0;
  const versus = `against ${before(days)}`;
  return (
    <SettingsSection title="Cloud spend" bare hint="Real money: what the workspace's credits paid for time on fleetd's computers. No part of the token value.">
      <div className={u.headlines}>
        <Headline label="Real money, from your credits" value={money(spent, currency)} delta={change(spent, usage.previous.spendCents, "none")} hint={`What time on fleetd's computers cost, ${versus}.`} />
        <Headline
          label="Time on fleetd's computers"
          value={hours(usage.total.computerMs ?? 0)}
          delta={change(usage.total.computerMs, usage.previous.computerMs, "none")}
          hint={`Time on fleetd's computers, ${versus}.`}
        />
      </div>
      <Columns
        label="Cloud spend over time"
        columns={columns}
        series={[{ key: "spend", label: "Cloud spend", fill: "var(--text)", value: (c) => c.spendCents ?? 0 }]}
        height={84}
        maxBar={10}
        ticks={(max) => ticks(max, 100)}
        tickLabel={(v) => money(v, currency).replace(/\.00$/u, "")}
        card={(c) => [
          { name: "Cloud spend", figures: [money(c.spendCents ?? 0, currency)], strong: true },
          { name: "Agents working", figures: [hours(c.agentMs)] },
        ]}
      />
    </SettingsSection>
  );
}

/** What the workspace did with it: what runs now, six figures against the period before, and orders and merges over
 * time; self-hosted, agent hours too (on the cloud they are in the spend's card). */
function Work({ usage, days, cloud }: { usage: WorkspaceUsageOutput; days: Period; cloud: boolean }) {
  const t = usage.total;
  const p = usage.previous;
  const vs = (now: number | undefined, was: number | undefined, better: Better, as?: "count" | "share" | "wait") => change(now, was, better, as);
  const versus = `against ${before(days)}`;
  const columns = useMemo(() => columnsOf(usage.days), [usage.days]);
  const weekly = columns.length < usage.days.length;
  return (
    <SettingsSection title="Work done" bare>
      <NowLine usage={usage} />
      <div className={u.tiles}>
        <Tile label="Orders started" value={count(t.orders)} delta={vs(t.orders, p.orders, "up", "count")} under={`${count(t.messages)} messages to leads`} hint={`Orders the workspace's people, automations and the merge train started, ${versus}.`} />
        <Tile label="PRs merged" value={count(t.merged)} delta={vs(t.merged, p.merged, "up", "count")} under={`${count(t.agents)} agents run`} hint={`Pull requests merged through fleetd, ${versus}.`} />
        <Tile
          label="Time to merge"
          value={t.askToMergeMs === undefined ? "None" : wait(t.askToMergeMs)}
          delta={vs(t.askToMergeMs, p.askToMergeMs, "down", "wait")}
          under="median"
          hint={`The median time from a person's request to its pull request merging, ${versus}.`}
        />
        <Tile label="Agent hours" value={hours(t.agentMs)} delta={vs(t.agentMs, p.agentMs, "none")} under="working, not waiting" hint={`Time agents spent thinking, running tools and starting up, not waiting. ${versus[0]?.toUpperCase()}${versus.slice(1)}.`} />
        <Tile label="Approvals answered" value={count(t.approvals)} delta={vs(t.approvals, p.approvals, "none", "count")} under={usage.now.waiting > 0 ? `${count(usage.now.waiting)} waiting now` : "none waiting"} hint={`Approvals and secret requests people answered, ${versus}.`} />
        <Tile label="Failed or stopped" value={count(t.failed)} delta={vs(t.failed, p.failed, "down", "count")} under="agents and orders" hint={`Agents that failed, and orders stopped before they were done, ${versus}.`} />
      </div>
      <div className={u.pair}>
        <Titled
          title={weekly ? "Orders and merges per week" : "Orders and merges per day"}
          keys={[
            ["Orders started", "var(--work-1)"],
            ["PRs merged", "var(--work-2)"],
          ]}
        >
          <Columns
            label="Orders started and PRs merged over time"
            columns={columns}
            series={[
              { key: "orders", label: "Orders started", fill: "var(--work-1)", value: (c) => c.orders },
              { key: "merged", label: "PRs merged", fill: "var(--work-2)", value: (c) => c.merged },
            ]}
            height={84}
            maxBar={9}
            ticks={(max) => ticks(max, 1)}
            tickLabel={count}
            card={(c) => [
              { name: "Orders started", fill: "var(--work-1)", figures: [count(c.orders)] },
              { name: "PRs merged", fill: "var(--work-2)", figures: [count(c.merged)] },
              { name: "Failed or stopped", figures: [count(c.failed)] },
            ]}
          />
        </Titled>
        {cloud ? null : (
          <Titled title={weekly ? "Agent hours per week" : "Agent hours per day"}>
            <Columns
              label="Agent hours over time"
              columns={columns}
              series={[{ key: "hours", label: "Agent hours", fill: "var(--work-2)", value: (c) => c.agentMs }]}
              height={84}
              maxBar={14}
              ticks={(max) => ticks(max, 3_600_000)}
              tickLabel={hours}
              card={(c) => [{ name: "Agents working", fill: "var(--work-2)", figures: [hours(c.agentMs)] }]}
            />
          </Titled>
        )}
      </div>
    </SettingsSection>
  );
}

function Titled({ title, keys, children }: { title: string; keys?: readonly (readonly [string, string])[]; children: ReactNode }) {
  return (
    <div className={u.chart}>
      <div className={u.chartHead}>
        <Text as="h3" strong>
          {title}
        </Text>
        {keys === undefined ? null : (
          <span className={u.keys} aria-hidden>
            {keys.map(([name, fill]) => (
              <span key={name}>
                <span className={u.dot} style={{ background: fill }} />
                <Text size="xs" tone="quiet">
                  {name}
                </Text>
              </span>
            ))}
          </span>
        )}
      </div>
      {children}
    </div>
  );
}

// ---- people and bots ------------------------------------------------------------------------------------------------

interface Col extends Head {
  readonly cell: (c: WorkspaceUsageCounts) => ReactNode;
}

/** Token value first; then what they did; last, on fleetd cloud, what their time on fleetd's computers cost. There,
 * computer time takes the place of agent hours and of the agents run, which Work done keeps. */
const cols = (usage: WorkspaceUsageOutput, cloud: boolean, who: "people" | "bots"): Col[] => {
  const whole = usage.total.tokens?.valueUsd ?? 0;
  const currency = usage.currency ?? "USD";
  const value: Col[] =
    usage.total.tokens === undefined
      ? []
      : [
          {
            key: "value",
            label: "Token value",
            hint: NOT_A_BILL,
            cell: (c) => <Two top={<Valued t={c.tokens} whole={whole} />} under={tokens(allTokens(c.tokens))} />,
          },
        ];
  const time: Col[] = cloud
    ? []
    : [
        { key: "agents", label: "Agents", hint: who === "people" ? "Agents their orders ran: writers, readers, reviewers." : "Agents it ran, not counting its lead.", cell: (c) => count(c.agents) },
        { key: "hours", label: "Hours", hint: who === "people" ? "Agent hours: agents working (thinking, running tools, starting up), not waiting." : "Its agents and its lead working.", cell: (c) => hours(c.agentMs) },
      ];
  const spend: Col[] = cloud
    ? [
        { key: "spend", label: "Cloud spend", apart: true, hint: "Real money: what their time on fleetd's computers cost, from the workspace's credits. Under it, that time.", cell: (c) => <Two top={money(c.spendCents ?? 0, currency)} under={hours(c.computerMs ?? 0)} /> },
      ]
    : [];
  if (who === "people") {
    return [
      ...value,
      { key: "messages", label: "Messages", hint: "Messages they wrote to a lead.", cell: (c) => count(c.messages) },
      { key: "orders", label: "Orders", hint: "Orders they started.", cell: (c) => count(c.orders) },
      ...time,
      { key: "merged", label: "Merged", hint: "PRs their orders merged.", cell: (c) => count(c.merged) },
      { key: "approvals", label: "Approvals", hint: "Approvals and secret requests they answered.", cell: (c) => count(c.approvals) },
      ...spend,
    ];
  }
  return [
    ...value,
    { key: "orders", label: "Orders", hint: "Orders started on it.", cell: (c) => count(c.orders) },
    ...time,
    { key: "merged", label: "Merged", hint: "PRs merged.", cell: (c) => count(c.merged) },
    { key: "ask", label: "To merge", hint: "Time to merge: the median time from a request to its pull request merging.", cell: (c) => (c.askToMergeMs === undefined ? "" : wait(c.askToMergeMs)) },
    { key: "failed", label: "Failed", hint: "Agents failed and orders stopped.", cell: (c) => count(c.failed) },
    ...spend,
  ];
};

interface Rows {
  readonly heads: readonly Head[];
  readonly rows: readonly TableRow[];
}

const PEOPLE_HINT =
  "A person's orders, agents, agent hours and merges are those of the orders they started; their messages and approvals are their own. Work that automations or the merge train started, and leads' time outside any order, belong to no one.";

function peopleTable(usage: WorkspaceUsageOutput, cloud: boolean): Rows {
  const heads = cols(usage, cloud, "people");
  const cells = (c: WorkspaceUsageCounts) => heads.map((h) => <span key={h.key}>{h.cell(c)}</span>);
  const rows: TableRow[] = usage.members.map((m) => ({
    key: m.person.personId,
    name: m.person.name,
    quiet: m.removed === true || idle(m.counts),
    head: (
      <span className={u.who}>
        <Avatar name={m.person.name} size={22} />
        <span className={u.whoText}>
          <Text className={u.cut}>{m.person.name}</Text>
          <Text size="xs" tone="quiet">
            {m.removed === true ? "Removed" : roleWord(m.role)}
          </Text>
        </span>
      </span>
    ),
    cells: cells(m.counts),
  }));
  if (!idle(usage.unattributed)) {
    rows.push({
      key: "none",
      name: "No one",
      quiet: true,
      head: (
        <span className={u.who}>
          <span className={u.noOne} aria-hidden />
          <span className={u.whoText}>
            <Text className={u.cut}>No one</Text>
            <Text size="xs" tone="quiet" className={u.cut} title="Automations, lead chats">
              Automations, lead chats
            </Text>
          </span>
        </span>
      ),
      cells: cells(usage.unattributed),
    });
  }
  return { heads, rows };
}

function botsTable(usage: WorkspaceUsageOutput, cloud: boolean): Rows {
  const heads = cols(usage, cloud, "bots");
  return {
    heads,
    rows: usage.bots.map((b) => ({
      key: b.projectRef === undefined ? "removed" : `${b.projectRef.machineId}/${b.projectRef.projectId}`,
      name: b.name,
      quiet: b.projectRef === undefined,
      head: <Text className={u.cut}>{b.name}</Text>,
      cells: heads.map((h) => <span key={h.key}>{h.cell(b.counts)}</span>),
    })),
  };
}

/** A table of its own, folded to its first five with Show all at its title's end. */
function Folded({ title, hint, heads, rows }: { title: string; hint?: string } & Rows) {
  const fold = useFold(rows);
  if (rows.length === 0) return null;
  return (
    <SettingsSection title={title} hint={hint} aside={fold.button}>
      <Table label={title} heads={heads} rows={fold.shown} />
    </SettingsSection>
  );
}

/** What reviews are worth; "Cost unknown" where the endpoint publishes no price or didn't say, "+" where that is only some. */
const reviewCost = (costUsd: number, estimated: boolean | undefined, noPrice: boolean): string =>
  !noPrice ? usd(costUsd, estimated) : costUsd === 0 ? "Cost unknown" : `${usd(costUsd, estimated)}+`;

const laneName = (l: WorkspaceUsageReviewLane) => ({ name: l.modelName, model: l.model });

/** Reviews per model, where By kind of work can't say them: from a workspace too old to say what every run took, with
 * reviews the token totals don't have, or with screen checks, which that counts with them. */
function Review({ usage }: { usage: WorkspaceUsageOutput }) {
  const review = usage.review;
  const earlier = review?.earlierRuns ?? 0;
  // By their hours: a review still running is a run here already, and none of theirs yet.
  const withChecks = (usage.work?.find((w) => w.kind === "review")?.tokens.runMs ?? 0) > (review?.agentMs ?? 0);
  if (review === undefined || review.lanes.length === 0 || (usage.work !== undefined && earlier === 0 && !withChecks)) return null;
  const names = review.lanes.map(laneName);
  return (
    <SettingsSection
      title={earlier > 0 ? "All reviews" : "Reviews"}
      hint={earlier > 0 ? `Every review of the period, ${count(earlier)} of them missing from the token totals above. The rest are in the token value above too.` : withChecks ? "Reviews of pull requests alone: By kind of work counts screen checks with them. They are in the token value above too." : NOT_A_BILL}
      aside={
        <Text size="sm" tone="quiet" tabular>
          {`${reviewCost(review.costUsd, review.estimated, review.lanes.some((l) => l.noPrice === true))} in ${count(review.runs)} ${review.runs === 1 ? "run" : "runs"}`}
        </Text>
      }
    >
      <Table
        label="Reviews"
        heads={[
          { key: "runs", label: "Runs", hint: "Review runs that ended." },
          { key: "hours", label: "Hours", hint: "Time reviewers spent working." },
          { key: "tokens", label: "Tokens", hint: "Input and output together." },
          { key: "value", label: "Token value", hint: NOT_A_BILL },
        ]}
        rows={review.lanes.map((lane) => ({
          key: `${lane.company}/${lane.model}`,
          name: modelName(laneName(lane), names),
          head: <Text className={u.cut} title={lane.companyName}>{modelName(laneName(lane), names)}</Text>,
          cells: [count(lane.runs), hours(lane.agentMs), tokens(lane.inputTokens + lane.outputTokens), reviewCost(lane.costUsd, lane.estimated, lane.noPrice === true)],
        }))}
      />
    </SettingsSection>
  );
}

/** Each provider's plan, as a person reads it (the hub's claude_accounts/fallback.ts). */
const PLAN: Record<string, string> = { claude: "Claude", google: "Google", openai: "ChatGPT" };

/** A line under the section's own title: "Maya Chen's Claude plan hit its limit.", or "Maya Chen's Google sign-in was
 * removed." when that moved the work. The hub's whole sentence for a provider this app doesn't know. */
const line = (l: NonNullable<WorkspaceUsageOutput["keyFallbacks"]>[number]): string => {
  const plan = PLAN[l.provider];
  if (plan === undefined) return l.text;
  return l.why === "signed_out" ? `${l.person.name}'s ${plan} sign-in was removed.` : `${l.person.name}'s ${plan} plan hit its limit.`;
};

/** Work that went on on the workspace's key when its person's plan hit its limit, the last 30 days whatever the period:
 * a line each, newest first, with its bot and when. None: no section. */
function KeyFallbacks({ usage }: { usage: WorkspaceUsageOutput }) {
  const lines = usage.keyFallbacks ?? [];
  if (lines.length === 0) return null;
  const now = Date.parse(usage.until);
  const bot = (r: NonNullable<WorkspaceUsageOutput["keyFallbacks"]>[number]["projectRef"]) =>
    r === undefined ? undefined : usage.bots.find((b) => b.projectRef?.machineId === r.machineId && b.projectRef.projectId === r.projectId)?.name;
  return (
    <SettingsSection title="Ran on the workspace key" aside={<Text size="sm" tone="quiet">Last 30 days</Text>}>
      <ul className={u.fallbacks} aria-label="Ran on the workspace key">
        {lines.map((l, i) => {
          const where = bot(l.projectRef);
          return (
            <li key={`${l.at}-${String(i)}`} className={u.fallback}>
              <span className={u.who}>
                <Avatar name={l.person.name} size={22} />
                <Text className={u.cut}>{line(l)}</Text>
              </span>
              <Text size="sm" tone="quiet" className={u.fallbackWhen}>
                {[where, ago(Date.parse(l.at), now)].filter((x) => x !== undefined).join(", ")}
              </Text>
            </li>
          );
        })}
      </ul>
    </SettingsSection>
  );
}
