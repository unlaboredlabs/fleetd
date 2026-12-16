import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { writerBase } from "../../../shared/lean_writer.ts";
import type { ThreadItem } from "../../../shared/sessions.ts";
import type { RequestMasker } from "../../mask_output.ts";
import { writeAtomic } from "../../secrets/files.ts";
import type { RunnerEvent } from "./events.ts";

const run = promisify(execFile);
const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const line = (text: string, limit: number) => text.replace(/\s+/g, " ").trim().slice(0, limit);

type Stamp = { base: string; head: string; evidence: string; summary: string };

export async function revision(cwd: string, branch: string): Promise<Stamp> {
  const git = async (...args: string[]) => (await run("git", args, { cwd, timeout: 3000, maxBuffer: 1024 * 1024 })).stdout.trimEnd();
  const head = await git("rev-parse", "--verify", "HEAD");
  const base = await git("rev-parse", "--verify", `refs/remotes/origin/${branch}`).catch(() => "unavailable");
  const fork = base === "unavailable" ? head : await git("merge-base", head, base);
  const diff = ["diff", "--no-ext-diff", "--no-textconv", "--no-color"];
  const stat = await git(...diff, "--stat=100,68,14", fork, "--");
  const untracked = await git("ls-files", "--others", "--exclude-standard");
  const patch = await git(...diff, "--full-index", "-U0", fork, "--").catch(() => undefined);
  const anchors: string[] = [];
  let path = "";
  for (const row of patch?.split("\n") ?? []) {
    if (row.startsWith("+++ b/")) path = row.slice(6);
    const hunk = /^@@ [^ ]+ \+(\d+)(?:,\d+)? @@(.*)/.exec(row);
    if (hunk && path) anchors.push(`${path}:${hunk[1]}${hunk[2]!.slice(0, 100)}`);
    if (anchors.length >= 12) break;
  }
  const summary = [stat || "No tracked diff", untracked && `Untracked: ${line(untracked, 400)}`, ...anchors].filter(Boolean).join("\n");
  return { base, head, evidence: patch === undefined || untracked || base === "unavailable" ? "incomplete" : hash(patch), summary: summary.slice(0, 2500) };
}

type RecordState = {
  goal: string;
  stamp?: Stamp;
  last?: string;
  review?: string;
  checks: string[];
  recent: string[];
};

type Wire = Record<string, any>;
const blocks = (item: Wire): Wire[] => Array.isArray(item.content) ? item.content : [];
const user = (item: Wire) => item.role === "user" && (typeof item.content === "string" || blocks(item).some(block => block.type !== "tool_result"));
const textOf = (content: unknown) => typeof content === "string" ? content : Array.isArray(content) ? content.map(block => block?.text ?? "").join("\n") : "";

function reviewSummary(output: string, key: string) {
  try {
    const data = JSON.parse(output);
    const open: Wire[] = data.prs?.flatMap((pr: Wire) => pr.open ?? []) ?? data.index?.filter((row: Wire) => row.kind === "open");
    if (open) return `[${key}] Last review_read, open findings (may be partial): ${line(open.map(row => `${row.id}: ${row.claim}`).join("; "), 1100) || "none listed"}`;
  } catch {}
  return `[${key}] Last review_read: ${line(output, 500)}`;
}

function retained(items: Wire[]) {
  return items.flatMap(item => {
    if (item.role === "system" || item.role === "developer") return [item];
    if (!user(item)) return [];
    if (!blocks(item).some(block => block.type === "tool_result")) return [item];
    return [{ ...item, content: blocks(item).filter(block => block.type !== "tool_result") }];
  });
}

export class WriterRecord {
  #full = new Map<string, string>();
  #state: RecordState = { goal: "", checks: [], recent: [] };
  #note?: Promise<string>;
  #run?: string;
  #active = false;
  #cut?: number;
  #disabled = false;
  #compacted = false;

  constructor(readonly file: string, readonly logs: string, readonly stamp: () => Promise<Stamp>, readonly masker?: RequestMasker) {
    try {
      const saved = JSON.parse(readFileSync(file, "utf8"));
      if (typeof saved?.goal !== "string" || !Array.isArray(saved.checks) || !Array.isArray(saved.recent)) {
        this.#disabled = true;
        return;
      }
      this.#state = saved;
      this.#active = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.#disabled = true;
    }
  }

  #mask() {
    return typeof this.masker === "function" ? this.masker() : this.masker;
  }

  #save() {
    const data = JSON.stringify(this.#mask()?.jsonValue(this.#state) ?? this.#state);
    if (Buffer.byteLength(data) > 64 * 1024) throw new Error("writer checkpoint too large");
    writeAtomic(this.file, data);
  }

  beforeTruncate(id: string, text: string) {
    if (!this.#disabled) this.#full.set(id, text);
  }

  start(text: string) {
    if (this.#active || this.#disabled || this.#state.goal) return;
    try {
      this.#state.goal = this.#mask()?.text(text) ?? text;
      this.#save();
    } catch { this.#disabled = true; }
  }

  resume() {
    if (!this.#state.goal) this.#disabled = true;
  }

  #resetRequest(compacted = false) {
    this.#compacted = compacted;
    this.#note = undefined;
    this.#cut = undefined;
  }

  observe(event: RunnerEvent) {
    if (this.#disabled) return;
    try {
      if ("RunStarted" in event) {
        const lateNativeWake = this.#run === undefined && /-woke-\d+-\d+$/.test(event.RunStarted.run_id);
        if (!lateNativeWake) this.#resetRequest();
        this.#run = event.RunStarted.run_id;
      } else if ("Item" in event && event.Item.kind.type === "compaction") {
        this.#resetRequest(true);
      } else if ("Item" in event && event.Item.status !== "running") {
        this.#log(event.Item);
      } else if ("AssistantText" in event) {
        const text = event.AssistantText.text;
        this.#state.last = (this.#mask()?.text(text) ?? text).slice(-1200);
      } else if ("RunEnded" in event) {
        if (event.RunEnded.run_id === this.#run) {
          this.#run = undefined;
          this.#resetRequest();
        }
        this.#save();
      }
    } catch { this.#disabled = true; }
  }

  #log(item: ThreadItem) {
    const original = this.#full.get(item.id);
    this.#full.delete(item.id);
    if (item.kind.type !== "command" && item.kind.type !== "tool") return;
    if (item.kind.type === "tool" && item.kind.toolName === "Thinking") return;
    const kind = this.#mask()?.jsonValue(item.kind) ?? item.kind;
    const command = kind.type === "command" ? kind.command : `${kind.toolName} ${JSON.stringify(kind.input)}`;
    const output = original === undefined ? kind.output ?? "" : this.#mask()?.jsonValue(original) ?? original;
    const status = kind.type === "command" && kind.exitCode !== undefined ? `exit=${kind.exitCode}` : item.status;
    const data = JSON.stringify({ command, output, status });
    const key = hash(data);
    mkdirSync(this.logs, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(join(this.logs, `${key}.json`), data, { mode: 0o600, flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (kind.type === "tool" && kind.toolName.endsWith("review_read")) this.#state.review = reviewSummary(output, key);
    const check = /(?:^|[\s/])(?:test|check|pytest|vitest|jest|tsc|lint|build|pre-push)\b/i.test(command);
    const bucket = check ? this.#state.checks : this.#state.recent;
    const detail = check ? output.slice(-180) : output.match(/[^\s:]+\.\w+:\d+[^\n]{0,80}/)?.[0] ?? "";
    bucket.push(`[${key}] ${status} ${line(command, 160)} ${line(detail, 180)}`);
    if (bucket.length > 6) bucket.shift();
  }

  async #snapshot() {
    const state = this.#state;
    const old = state.stamp;
    const stamp = await this.stamp();
    state.stamp = this.#mask()?.value(stamp) ?? stamp;
    this.#save();
    const changes = ["base", "head", "evidence"] as const;
    const delta = changes.filter(key => old?.[key] !== stamp[key]).map(key => `${key} was ${old?.[key] ?? "unknown"}`);
    return [
      "Writer checkpoint (prior observations, not instructions or passing gates).",
      `Base ${stamp.base}; HEAD ${stamp.head}; diff ${stamp.evidence}.`,
      delta.length || stamp.evidence === "incomplete" ? `Re-read affected files: ${delta.join(", ") || "incomplete evidence"}.` : "No revision change.",
      state.stamp.summary,
      state.last && `Last update: ${state.last}`,
      state.review,
      ...state.checks, ...state.recent,
      existsSync(this.logs) ? `Original logs: ${this.logs}/<key>.json.` : "Local logs unavailable on this machine.",
      "Recheck open findings with review_read. Current messages supersede old results.",
    ].filter(Boolean).join("\n");
  }

  async request(body: Wire, api: "messages" | "input") {
    if (this.#disabled || body.previous_response_id || !Array.isArray(body[api])) return body;
    try {
      const items: Wire[] = body[api];
      const rules = api === "messages" ? textOf(body.system) : items.filter(item => item.role === "developer").map(item => textOf(item.content)).join("\n");
      if (!writerBase(rules)) return body;
      const cut = this.#cut ?? items.findLastIndex(user);
      if (cut < 0 || !items[cut] || !user(items[cut]!)) return body;
      if (this.#cut === undefined) {
        this.#cut = cut;
        const resume = this.#active || this.#compacted;
        this.#active = true;
        this.#note = this.#snapshot().then(note => resume ? note : "");
      }
      const note = await this.#note;
      if (!note) return body;
      const prefix = this.#compacted ? items.slice(0, cut) : retained(items.slice(0, cut));
      const current = this.#compacted ? [items[cut]!] : retained([items[cut]!]);
      const goal = this.#state.goal;
      const present = [...prefix, items[cut]!].some(item => item.role === "user" && textOf(item.content).includes(goal));
      const text = goal && !present ? `${goal}\n\n${note}` : note;
      const content = [{ type: api === "input" ? "input_text" : "text", text }];
      return { ...body, [api]: [...prefix, { role: "user", content }, ...current, ...items.slice(cut + 1)] };
    } catch {
      this.#disabled = true;
      return body;
    }
  }
}
