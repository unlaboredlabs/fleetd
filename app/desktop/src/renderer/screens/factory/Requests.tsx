// Per-order request time: asking to done, once per human request, with unfinished requests visible longest first.
import { memo, useState } from "react";
import type { MetricsRequestOrder, MetricsRequests, ProjectRef } from "../../../shared/contracts";
import { Button, Dialog, Text, Truncate, cx } from "../../ui";
import { stampMs } from "../time/format";
import { fmtMs, plural } from "./model";
import s from "./Factory.module.css";

const INITIAL_OPEN = 5;
const INITIAL_DONE = 10;

export interface RequestsProps {
  readonly requests: MetricsRequests;
  /** True when Factory is showing every bot rather than a single bot. */
  readonly all: boolean;
  readonly orderTitle: (id: string) => string | undefined;
  readonly projectTitle: (ref: ProjectRef) => string;
  readonly chatHref: (ref: ProjectRef, messageId?: string) => string;
}

const duration = (ms?: number) => (ms === undefined ? "—" : fmtMs(ms));

/** Plain comparison against the previous period, matching Order to merge's wording. */
export function requestDirection(r: MetricsRequests): string {
  const { medianMs, previousMedianMs: was, done, previousDone } = r;
  if (medianMs === undefined) return "No completed requests";
  if (was === undefined) return "No prior median";
  if (previousDone === undefined) return `${fmtMs(was)} last period · Sample size unknown`;
  if (done < 2 || previousDone < 2) return `Too few to compare · ${fmtMs(was)} last period`;
  if (medianMs === was) return "Same as the previous period";
  const change = `${fmtMs(Math.abs(medianMs - was))} ${medianMs < was ? "faster" : "slower"}`;
  return fmtMs(medianMs) === fmtMs(was) ? `${change} than the previous period` : `${change} · ${fmtMs(was)} last period`;
}

function titleOf(o: MetricsRequestOrder, orderTitle: (id: string) => string | undefined): string {
  const t = o.title?.trim() || orderTitle(o.workstreamId)?.trim();
  return t && t.length > 0 ? t : "Untitled request";
}

function RequestTable({
  orders,
  kind,
  all,
  orderTitle,
  projectTitle,
  chatHref,
}: {
  orders: readonly MetricsRequestOrder[];
  kind: "open" | "done";
  all: boolean;
  orderTitle: (id: string) => string | undefined;
  projectTitle: (ref: ProjectRef) => string;
  chatHref: (ref: ProjectRef, messageId?: string) => string;
}) {
  return (
    <div className={cx(s.tableWrap)}>
      <table className={cx(s.table, s.requestTable)}>
        <thead>
          <tr>
            <th><Text size="xs" tone="quiet">Request</Text></th>
            {all ? <th className={s.requestBotCol}><Text size="xs" tone="quiet">Bot</Text></th> : null}
            <th className={s.requestWhenCol}><Text size="xs" tone="quiet">{kind === "open" ? "Start" : "Done"}</Text></th>
            <th className={cx(s.num, s.requestDurCol)}><Text size="xs" tone="quiet">{kind === "open" ? "Open for" : "Time to done"}</Text></th>
          </tr>
        </thead>
        <tbody>
          {orders.map((o) => {
            const name = titleOf(o, orderTitle);
            const href = o.projectRef === undefined ? undefined : chatHref(o.projectRef, o.messageId);
            const whenIso = kind === "open" ? o.requestedAt : (o.doneAt ?? o.requestedAt);
            const whenMs = Date.parse(whenIso);
            const basisNote = o.requestedBasis === "opened" ? "Timed from when the lead opened the request" : undefined;
            return (
              <tr key={o.workstreamId}>
                <td>
                  {href !== undefined ? (
                    <a className={s.requestLink} href={href}>
                      <Truncate size="xs" expand="none">{name}</Truncate>
                    </a>
                  ) : (
                    <Truncate size="xs">{name}</Truncate>
                  )}
                </td>
                {all ? (
                  <td>
                    <Truncate size="xs" tone="quiet">{o.projectRef === undefined ? "—" : projectTitle(o.projectRef)}</Truncate>
                  </td>
                ) : null}
                <td>
                  <Text size="xs" tone="quiet" tabular>{Number.isFinite(whenMs) ? stampMs(whenMs) : "—"}</Text>
                </td>
                <td className={cx(s.num)} title={basisNote}>
                  <Text size="xs" tabular>{fmtMs(o.durationMs)}</Text>
                  {basisNote ? <Text as="div" size="xs" tone="quiet">From opening</Text> : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export const Requests = memo(function Requests({ requests, all, orderTitle, projectTitle, chatHref }: RequestsProps) {
  const [about, setAbout] = useState(false);
  const [showAllOpen, setShowAllOpen] = useState(false);
  const [showAllDone, setShowAllDone] = useState(false);
  const [doneExpanded, setDoneExpanded] = useState(false);

  const small = requests.done > 0 && requests.done < 10;
  const smallPrior = requests.previousDone !== undefined && requests.previousDone > 0 && requests.previousDone < 10;

  const headParts = [
    requests.done === 0 && requests.open === 0
      ? "No requests in this range"
      : `${plural(requests.done, "request")} done · ${requests.open} still open`,
    ...(small ? ["Small sample"] : smallPrior ? ["Small prior sample"] : []),
    ...(requests.stopped > 0 ? [`${requests.stopped} cancelled`] : []),
    ...(requests.betweenBots ? [`${requests.betweenBots} between bots`] : []),
    ...(requests.automated > 0 ? [`${requests.automated} automated apart`] : []),
  ];

  const p90Detail =
    requests.p90Ms === undefined
      ? "No completed requests"
      : [
          small ? "Slowest completed request" : "90% done within this time",
          ...(requests.previousP90Ms === undefined ? [] : [`${fmtMs(requests.previousP90Ms)} before`]),
        ].join(" · ");

  const openRows = showAllOpen ? requests.openOrders : requests.openOrders.slice(0, INITIAL_OPEN);
  const doneRows = showAllDone ? requests.doneOrders : requests.doneOrders.slice(0, INITIAL_DONE);

  return (
    <section className={cx(s.lead, s.requestSection)} aria-labelledby="factory-requests">
      <div className={s.sectionHead}>
        <Text as="h2" size="lg" strong id="factory-requests">Request time</Text>
        <Text tone="quiet" size="xs">{headParts.join(" · ")}</Text>
        <span className={s.grow} />
        <button type="button" className={s.linkish} onClick={() => setAbout(true)}>How it’s measured</button>
      </div>
      <div className={s.summary}>
        <div>
          <span className={s.key}>Median · asking to done</span>
          <Text strong size="display" tabular>{duration(requests.medianMs)}</Text>
          <Text size="xs" tone="quiet">{requestDirection(requests)}</Text>
        </div>
        <div>
          <span className={s.key}>Slowest tenth · p90</span>
          <Text strong size="xl" tabular>{duration(requests.p90Ms)}</Text>
          <Text size="xs" tone="quiet">{p90Detail}</Text>
        </div>
        <div>
          <span className={s.key}>Still open</span>
          <Text strong size="xl" tabular>{requests.open}</Text>
          <Text size="xs" tone="quiet">
            {requests.open > 0 && requests.oldestOpenMs !== undefined
              ? `Oldest open ${fmtMs(requests.oldestOpenMs)}`
              : "Nothing unfinished"}
          </Text>
        </div>
      </div>
      <Text size="xs" tone="quiet">
        Counts until the lead marked it done. Requests between bots, automations and scheduled checks are kept apart.
      </Text>

      {requests.openOrders.length > 0 ? (
        <div className={s.section}>
          <div className={s.sectionHead}>
            <Text as="h3" size="xs" strong>Still open</Text>
            <Text size="xs" tone="quiet" tabular>
              {requests.open > requests.openOrders.length
                ? `longest open first · showing ${requests.openOrders.length} of ${requests.open}`
                : "longest open first"}
            </Text>
          </div>
          <RequestTable orders={openRows} kind="open" all={all} orderTitle={orderTitle} projectTitle={projectTitle} chatHref={chatHref} />
          {openRows.length < requests.openOrders.length ? (
            <span>
              <Button variant="ghost" onClick={() => setShowAllOpen(true)}>
                {`Show all ${requests.openOrders.length} open`}
              </Button>
            </span>
          ) : null}
        </div>
      ) : null}

      {requests.doneOrders.length > 0 ? (
        <details className={s.change} onToggle={(e) => setDoneExpanded(e.currentTarget.open)}>
          <summary>
            <span className={s.changeName}>
              {`Completed requests (${requests.done > requests.doneOrders.length ? `latest ${requests.doneOrders.length} of ${requests.done}` : requests.done})`}
            </span>
            {requests.medianMs !== undefined ? (
              <Text size="xs" tone="quiet" tabular>
                {`${fmtMs(requests.medianMs)} median`}
              </Text>
            ) : null}
          </summary>
          {doneExpanded ? (
            <div className={s.timings}>
              <RequestTable orders={doneRows} kind="done" all={all} orderTitle={orderTitle} projectTitle={projectTitle} chatHref={chatHref} />
              {doneRows.length < requests.doneOrders.length ? (
                <span>
                  <Button variant="ghost" onClick={() => setShowAllDone(true)}>
                    {`Show all ${requests.doneOrders.length}`}
                  </Button>
                </span>
              ) : null}
            </div>
          ) : null}
        </details>
      ) : null}

      {about ? (
        <Dialog
          open
          onOpenChange={setAbout}
          title="Request time"
          description="Elapsed time from when you asked for a request to when the lead marked it done. Each request counts once, whether it merged several changes or none."
        >
          <div className={s.section}>
            <Text>
              Counts until the lead marked it done. Stored records do not show when a result was checked in the real product.
            </Text>
            <Text>
              {plural(requests.done, "completed request")} in this range, {requests.open} still open. {requests.fromOpened > 0 ? `${requests.fromOpened} of the completed requests used the opening time. ` : ""}
              “From opening” means the clock starts when the lead opened the request because the time you asked is unknown.
            </Text>
            <Text>
              Cancelled requests include unfinished work on archived bots. Requests between bots, automations and scheduled checks are excluded from timing. Pull requests you label for the merge train still count.
            </Text>
            <Text>
              The median is the middle time. The slowest tenth (p90, nearest rank) is the slowest completed request when fewer than ten finished. Comparisons use the preceding period of the same length.
            </Text>
          </div>
        </Dialog>
      ) : null}
    </section>
  );
});
