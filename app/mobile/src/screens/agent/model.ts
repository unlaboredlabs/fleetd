// One agent's page on the phone (Agent.tsx), from the workspace's answers: its head line while it works and once it
// ends, its steps as rows, and which of a bot's agents its Info lists. Pure, so the tests pin them; the finished
// words are the desktop's (shared/finished.ts).
import { activityLabel, agentsLine, changeStat, endedWord, fileParts, plainStep, ranFor, sentenceCase, startWait, stepLabel, type AgentRow, type OrderCard, type Task, type WorkStep } from "../../desktop";

/** Its report as its page lays it out: its words, and each file or picture it put in the chat (chat_file) as a card. */
export type ReportPiece =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "file"; readonly attachmentId: string; readonly name: string; readonly mime: string; readonly bytes: number };

/**
 * The pieces of its report, from the parts the workspace split it into (`result.parts`, absent when no block in it
 * shows): a file or picture as a card the phone opens in iOS's previewer; any other block as the fence it was, which
 * the page's markdown shows as its chip.
 */
export const reportPieces = (result: NonNullable<Task["result"]>): readonly ReportPiece[] => {
  const parts = result.parts;
  if (parts === undefined || parts.length === 0) return result.tail.trim() === "" ? [] : [{ kind: "text", text: result.tail }];
  return parts.flatMap((p): ReportPiece[] => {
    const b = p.block;
    if (b !== undefined && (b.kind === "file" || b.kind === "image" || b.kind === "clip")) {
      return [{ kind: "file", attachmentId: b.attachmentId, name: b.name ?? b.caption ?? "File", mime: b.mime ?? "", bytes: b.bytes ?? 0 }];
    }
    const text = result.tail.slice(p.start, p.end).trim();
    return text === "" ? [] : [{ kind: "text", text }];
  });
};

const ENDED = new Set<AgentRow["status"]>(["done", "failed", "cancelled"]);
export const hasEnded = (row: Pick<AgentRow, "status">): boolean => ENDED.has(row.status);

export const endedLine = (task: Pick<Task, "state" | "startedAt" | "endedAt" | "createdAt">): string | undefined => {
  const word = endedWord(task.state);
  if (word === undefined) return undefined;
  const ran = ranFor(task);
  return ran === undefined ? word : `${word} in ${ran}`;
};

const idleWords = (reason: string): string => {
  const merge = /\/pull\/(\d+) \(until it merges\)/iu.exec(reason);
  if (merge !== null) return `Waiting on #${merge[1]} to merge`;
  if (/until it merges/iu.test(reason)) return "Waiting for a merge";
  if (/wait_ci|\/actions\/runs\//iu.test(reason)) return "Waiting on CI";
  if (/\bmerge\b/iu.test(reason)) return "Waiting for a merge";
  if (/pre-?push|\b(checks?|tests?|typecheck|lint)\b/iu.test(reason)) return "Running checks";
  if (/\bCI\b/u.test(reason)) return "Waiting on CI";
  if (/\bbuild/iu.test(reason)) return "Building";
  if (/\bdeploy/iu.test(reason)) return "Waiting for deployment";
  if (/\bbenchmark/iu.test(reason)) return "Running a benchmark";
  if (/\bMonitor/iu.test(reason)) return "Waiting for a background job";
  if (/^its box is still up/iu.test(reason)) return "Still running on fleetd’s computers";
  return "Idle";
};

const STATUS = {
  queued: "Queued", starting: "Starting", working: "Working", stalled: "Stalled", idle: "Idle",
  done: "Finished", failed: "Failed", cancelled: "Stopped", waiting: "Waiting for you", parked: "Paused at the usage limit",
};

export const agentStatus = (row: Pick<AgentRow, "status" | "statusReason" | "live">, nowMs: number): string => {
  const reason = row.statusReason ?? "";
  if (row.status === "idle") return idleWords(reason);
  if (row.status === "queued") {
    const offline = /^machine (\S+) is offline$/u.exec(reason);
    if (offline) return `Waiting for ${offline[1]} to reconnect`;
    const disk = /^disk: no room for another agent on (.+?) until/u.exec(reason);
    if (disk) return `Waiting for disk space on ${disk[1]}`;
    if (/^disk:/u.test(reason)) return "Waiting for disk space";
    const cap = /^(?:machine cap|fleet cap|Max agents): (\d+ of \d+) running(?: on (.+?) \()?/u.exec(reason);
    if (cap) return `${cap[2] ?? "Waiting for a slot"}, ${cap[1]} busy`;
    const hosted = /(?:hosted sandboxes|fleetd's computers) are full: (\d+ of \d+)/u.exec(reason);
    if (hosted) return `Waiting for a computer, ${hosted[1]} busy`;
    if (/wait_ci|\bMonitor\b/u.test(reason)) return idleWords(reason);
    const words = plainStep(reason).replace(/https?:\/\/\S+/giu, "").replace(/\s*·\s*/gu, ", ").trim();
    if (words) return sentenceCase(words.replace(/^waits for a sign-in:/u, "Waiting for sign-in:"));
  }
  if (row.status === "parked") {
    const why = reason.startsWith("proxy has no account") ? "No proxy account" : reason.includes("your proxy") ? "Proxy limit" : "Usage limit";
    const next = /(?:resumes|checking again at) \d\d:\d\d/u.exec(reason)?.[0];
    return next === undefined ? `${why}, retrying shortly` : `${why}, ${next} UTC`;
  }
  const activity = row.live?.activity?.activity;
  if ((row.status === "starting" || row.status === "working") && activity?.kind === "starting") {
    // What its computer's start is at, and how long that usually takes; a failed try says its own reason and retry.
    const since = activity.failed === undefined && activity.startedAt !== undefined ? Date.parse(activity.startedAt) : NaN;
    const wait = Number.isNaN(since) ? undefined : startWait(nowMs - since, activity.usualMs);
    return wait === undefined ? activity.text : `${activity.text}, ${wait.words}`;
  }
  if (row.status === "working" && activity !== undefined) return plainStep(activityLabel(activity) ?? "Working");
  return STATUS[row.status];
};

/** What an order's agents do now, in one line under its title ("Starting its computer"); undefined with none at work. */
export const orderNow = (order: Pick<OrderCard, "lanes">, agents: readonly AgentRow[], nowMs: number): string | undefined =>
  agentsLine(agents.filter((a) => a.role !== "lead" && !hasEnded(a) && order.lanes.some((lane) => lane.laneId === a.laneId)).map((a) => agentStatus(a, nowMs)));

/** Why a failed agent failed, in plain words for its row (the hub's reason, the last line of its report), when it says. */
export const failedReason = (row: Pick<AgentRow, "status" | "statusReason">): string | undefined => {
  if (row.status !== "failed") return undefined;
  const words = plainStep(row.statusReason ?? "").replace(/https?:\/\/\S+/giu, "").replace(/\s*·\s*/gu, ", ").replace(/[\s:,]+$/u, "").trim();
  return words === "" ? undefined : sentenceCase(words);
};

export const agentHeadline = (row: AgentRow | undefined, ended: Task | undefined, nowMs: number): string | undefined => {
  if (row?.status === "idle") return agentStatus(row, nowMs);
  if (ended !== undefined) return endedLine(ended);
  return row === undefined ? undefined : agentStatus(row, nowMs);
};

export interface StepRowWords {
  readonly id: string;
  readonly title: string;
  readonly detail?: string;
  readonly failed: boolean;
  readonly failure?: string | undefined;
  readonly said: boolean;
}

export const stepRow = (step: WorkStep): StepRowWords | undefined => {
  if (step.kind === "message") {
    const text = step.text.trim();
    if (text === "") return undefined;
    return { id: step.id, title: step.role === "assistant" ? text : `Told: ${text}`, failed: false, said: true };
  }
  const a = step.action;
  const summary = a.summary.trim();
  if (summary === "") return undefined;
  const label = stepLabel(step);
  const title = label === undefined ? (a.status === "running" ? "Working" : "Worked") : plainStep(label.text);
  return { id: step.id, title, ...(title === summary ? {} : { detail: summary }), failed: a.failed, failure: label?.failed, said: label?.prose === true && !a.failed };
};

/** A changed file as a row: its name, its folder, its lines. */
export const fileRow = (f: { path: string; additions: number; deletions: number }) => {
  const { name, dir } = fileParts(f.path);
  return { title: name, detail: dir === "" ? undefined : dir, value: changeStat(f.additions, f.deletions) || "binary" };
};

/** All the agents that ended in the last day, newest first. */
export const recentlyEnded = (agents: readonly AgentRow[], nowMs: number): AgentRow[] =>
  agents
    .filter((a) => a.role !== "lead" && hasEnded(a) && a.taskId !== undefined && nowMs - Date.parse(a.endedAt ?? "") < 86_400_000)
    .sort((a, b) => (b.endedAt ?? "").localeCompare(a.endedAt ?? ""));
