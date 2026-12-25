// Settings › Workspace › Usage's last section, for the workspace's admins: the slowest sections of the app (from opening
// until their data showed) and the slowest calls to the workspace, each with what it waited on (timings_get), the
// slowest first, folded to five. What the hub or fleetd cloud kept since it last started; a workspace without timings
// (an older hub) shows no section.
import { useEffect, type ReactNode } from "react";
import { clockFormat } from "../../../shared/clock";
import type { SlowTiming, TimingStepKind, TimingWaits } from "../../../shared/contracts";
import { useDataLayer, useToolQuery } from "../../src/data/react";
import { Text } from "../../ui";
import { ago } from "../../../shared/workspaces";
import { useNow } from "../live";
import { SettingsSection } from "../settings/parts";
import { useFold } from "./UsageTable";
import u from "./usage.module.css";

/** The sections the app times, as a person finds them. */
const SECTIONS: Record<string, string> = {
  "settings.bot.repos": "Bot settings › Repos",
  "settings.bot.env": "Bot settings › Environment variables",
  "settings.bot.computer": "Bot settings › Computer",
  "settings.bot.ai": "Bot settings › AI",
  "settings.bot.agents_at_once": "Bot settings › Agents at once",
};

/** What a call waited on, as a person finds it. */
const KINDS: Record<TimingStepKind | "other", string> = {
  node: "Machine",
  github: "GitHub",
  git: "Git",
  db: "Database",
  dbQueue: "Waiting for the database",
  other: "Its own work",
};
/** Parts shorter than this are left out of a breakdown that has longer ones. */
const NOISE_MS = 5;

/** 480 ms, 2.4 s, 12 s. */
export const duration = (ms: number): string => (ms < 1000 ? `${String(ms)} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`);

/**
 * What it waited on, as one line, the longest part first: "Machine 2.3 s (read project_worktrees), Its own work 85 ms,
 * Database 4 ms"; a section's: "Waited for project_settings_get 2.4 s".
 */
export const waitedOn = (t: SlowTiming): string | null => {
  if (t.what === "section") {
    const calls = t.calls ?? [];
    return calls.length === 0 ? null : `Waited for ${calls.map((c) => `${c.tool} ${duration(c.ms)}`).join(", ")}`;
  }
  const waits: TimingWaits | undefined = t.waits;
  if (waits === undefined) return null;
  const parts = (Object.keys(KINDS) as (TimingStepKind | "other")[])
    .flatMap((kind) => {
      const ms = waits[kind];
      return ms === undefined || ms === 0 ? [] : [{ kind, ms }];
    })
    .sort((a, b) => b.ms - a.ms);
  const shown = parts.filter((p, i) => i === 0 || p.ms >= NOISE_MS);
  if (shown.length === 0) return null;
  return shown
    .map(({ kind, ms }) => {
      const top = kind === "other" ? undefined : t.steps?.find((s) => s.kind === kind);
      return `${KINDS[kind]} ${duration(ms)}${top === undefined ? "" : ` (${top.what})`}`;
    })
    .join(", ");
};

const since = (iso: string): string => clockFormat(undefined, { month: "short", day: "numeric" }).format(new Date(iso));

const NONE: readonly SlowTiming[] = [];

export function Slowest() {
  const { timings } = useDataLayer();
  const read = useToolQuery("timings_get", {});
  // The sections this app timed and still holds (data/timings.ts sends them in batches) go now, so the list has them
  // once they are kept.
  useEffect(() => timings.flush(), [timings]);
  const fold = useFold(read.data?.slowest ?? NONE);
  const now = useNow(true, 60_000);
  // An older hub has no timings: no section rather than an error under Usage.
  const got = read.data;
  if (got === undefined) return null;
  const rows = got.slowest;
  return (
    <SettingsSection
      title="Slowest sections and calls"
      hint={`What took ${duration(got.budgetMs)} or more since ${since(got.since)}, the slowest first: a part of the app from opening until it showed its data, or a call to the workspace with what it waited on. Agents can read the same list.`}
      aside={fold.button}
    >
      {rows.length === 0 ? (
        <Text tone="quiet">{`Nothing took ${duration(got.budgetMs)} or more yet.`}</Text>
      ) : (
        <ul className={u.fallbacks} aria-label="Slowest sections and calls">
          {fold.shown.map((t, i) => (
            <SlowRow key={`${t.at}-${t.name}-${String(i)}`} t={t} now={now} />
          ))}
        </ul>
      )}
    </SettingsSection>
  );
}

/** `text` with the names of calls in it (artifact_list) set as code. */
const named = (text: string): ReactNode =>
  text.split(/([a-z]+(?:_[a-z]+)+)/u).map((part, i) =>
    i % 2 === 1 ? (
      <code key={i} className={u.call}>
        {part}
      </code>
    ) : (
      part
    ),
  );

function SlowRow({ t, now }: { t: SlowTiming; now: number }) {
  const waited = waitedOn(t);
  return (
    <li className={u.fallback}>
      <span className={u.whoText}>
        <Text className={u.cut}>{t.what === "section" ? (SECTIONS[t.name] ?? named(t.name)) : named(t.name)}</Text>
        {waited === null ? null : (
          <Text size="sm" tone="quiet" className={u.cut} title={t.rid === undefined ? waited : `${waited}. Request ${t.rid}`}>
            {named(waited)}
          </Text>
        )}
      </span>
      <Text size="sm" tone="quiet" tabular className={u.fallbackWhen}>
        {`${duration(t.ms)}, ${ago(Date.parse(t.at), now)}`}
      </Text>
    </li>
  );
}
