import { folder, under } from "../../shared/managed/files.ts";
import { relative, resolve } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { BOUNDS, Server, serveSession } from "../../node/runner/host/serve.ts";
import { spawn } from "node:child_process";
import { HostMonitors } from "../../node/runner/host/monitor.ts";
import { Live, type Session } from "../../node/runner/host/session.ts";
import type { Masker } from "../../node/mask.ts";
import type { RunnerEvent, SessionCommand } from "../../node/runner/host/events.ts";
import { classify, evidence } from "../../node/runner/host/failure.ts";
import { SpanBuilder } from "../../node/runner/host/spans.ts";
import { LEFTOVER } from "../../hub/time/model.ts";
import { familyOf } from "../../hub/reviews/second.ts";
import { apart, isLong } from "../../shared/model_prices.ts";
import type { RunUsage } from "../../shared/sessions.ts";
import { FLEETD_IN_BOX, HOME_IN_BOX } from "../vm/pair.ts";
import { type Box, differs, handler, type Handle } from "./command.ts";
import { GOOGLE_MODEL } from "./gemini.ts";
import { modelDoor, type Question } from "./model.ts";
import type { Conversation } from "./conversation.ts";
import { type Link, Operations } from "./operations.ts";
import { type Program, put, type Start } from "./program.ts";

// A literal timer can run beside the program even while the computer owns the files.
function literalTimer(command: string): boolean {
  // Even a single-quoted array subscript can execute a command through printf -v.
  if (command.includes("$(") || command.includes("`")) return false;
  const sleep = /^sleep[ \t]+\d+(?:\.\d+)?[smhd]?[ \t]*/.exec(command);
  if (!sleep) return false;
  const rest = command.slice(sleep[0].length);
  if (!rest || rest === ";") return true;
  // A word joins disjoint pieces: one plain character, a single quote pair or a double quote pair.
  return /^(?:;|&&)[ \t]*(?:echo|printf)(?:[ \t]+(?:[\w./:,@%+=-]|'[^']*'|"(?:[^"$\\]|\\.)*")+)*[ \t]*;?$/s.test(rest);
}

export interface Launch {
  start: Start;
  program: Program;
  box: Box;
  /** Private session host directory outside the boxes. Also holds trusted attachment copies, if any. */
  dir: string;
  mask(lines: string): string;
  nodeSocket: string;
  requestMasker(): Masker;
  maskBytes?(bytes: Uint8Array): boolean;
  serveCommands(path: string, handle: Handle): Promise<{ close(): void }>;
}

/** One per pair. A service reconnect replaces the two links, leaving the program and its pipes alone. */
export class ProgramHost {
  readonly #ops = new Operations();
  readonly #conversation: Conversation;
  #launch?: Promise<Server>;
  #session?: Session;
  #monitors?: HostMonitors;
  #server?: Server;
  #notice?: string;
  #warning?: string;
  #retry?: { id?: string; epoch: number };
  #closing = false;
  #commands = Promise.resolve();
  #gone = false;
  #tools = 0;
  #active?: string;
  #runEpoch = 0;
  #turnChanged?: PromiseWithResolvers<void>;
  readonly #interruptedRequests = new Set<string>();
  readonly #continuations = new Map<string, string>();
  readonly #requests = new Map<number | bigint, number>();
  /** Why Antigravity on a Google sign-in got no plan or no models. */
  #unready?: { code: number; message: string };
  /** The newest run and its start. */
  #ran?: { id: string; ms: number };
  /** Before RunStarted, Send now or the first model request can already identify the turn. */
  readonly #pending: { id: string; ms: number; text?: string; epoch?: number }[] = [];
  /** Runs withdrawn before starting whose paired `RunEnded` should not settle a starting run. */
  readonly #withdrawn = new Set<string>();
  /** Resolves a model call that arrived before its run's `RunStarted`. */
  #waitingRun?: PromiseWithResolvers<{ id: string; ms: number } | undefined>;
  /** Ends each answer that is thrown away but still being read. */
  readonly #unused = new Set<() => void>();
  #edits: Extract<RunnerEvent, { Item: unknown }>[] = [];
  #queue = Promise.resolve();

  constructor(readonly options: Launch) {
    this.#conversation = options.program.conversation(options.box.files.private, options.mask, this.#ops, options.maskBytes);
  }

  monitor(line: string) {
    if (this.#gone || this.#closing || this.#ops.stopping || !this.#monitors) return { ok: false, error: "The session is not running." };
    return this.#monitors.handleLine(line);
  }

  connect(link: Link) {
    this.#ops.connect(link);
  }

  async start() {
    const joined = !!this.#launch;
    this.#launch ??= this.#start();
    return { server: await this.#launch, joined };
  }

  async #start() {
    const { box, program, dir, start, serveCommands } = this.options;
    const { bytes, notice } = await this.#ops.restore();
    this.#notice = notice;
    for (const file of start.files) await put(box.files.private, relative(start.env.HOME!, file.path), file.text, file.mode);
    const restored = await this.#conversation.restore(bytes);
    const { args: given, cwd, env, driver, signIn, attach, relay } = program.start(restored, box.doors, this.options.requestMasker, id => this.#interruptedRequests.has(this.#continuations.get(id) ?? id));
    let model: ReturnType<typeof modelDoor> | undefined;
    let commands: { close(): void } | undefined;
    const cleanup = () => {
      if (this.#gone) return;
      this.#gone = true;
      this.#cancelWaits();
      this.#monitors?.stop();
      commands?.close();
      relay?.stop();
      void model?.stop(true);
      for (const stop of this.#unused) stop();
    };
    const marker = crypto.randomUUID();
    try {
      const [executable, ...args] = box.program.command(given, { cwd: cwd ?? start.cwd });
      if (!executable) throw new Error("no program launcher");
      model = modelDoor(box.doors.model, box.doors.upstream, signIn, request => this.#model(request, !!relay, !!signIn?.grok, !!signIn?.google), relay, why => this.#unready ??= why);
      commands = await serveCommands(box.doors.commands, handler(box, program, this.#ops, paths => this.#mark(paths)));
      const child = spawn(executable, args, { env, stdio: ["pipe", "pipe", "pipe"], detached: true });
      child.once("exit", cleanup);
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
      // Never start a watch on the machine itself. As for an ordinary command, the service chooses
      // where to run it and holds that place until its output and edits are saved.
      const bash = program.envFile ?? start.env.BASH_ENV ?? start.env.CLAUDE_ENV_FILE;
      const monitors = this.#monitors = new HostMonitors({
        marker, cwd: start.cwd, env: {},
        onWake: text => live.wakeFromMonitor(this.options.mask(text)),
        onAllEnded: () => live.monitorsEnded(),
        managed: (command, cwd, timeoutMs, output, macJob) => {
          if (command.includes("\0")) throw new Error("Invalid monitor command.");
          const local = macJob !== undefined || literalTimer(command.trim());
          const env: Record<string, string> = {};
          if (start.env.TMPDIR) env.TMPDIR = start.env.TMPDIR;
          if (!local && bash) env.BASH_ENV = bash;
          // fleetd mac follows the job through the session's node socket in the command box.
          if (macJob !== undefined) {
            env.FLEETD_MAC_HOME = HOME_IN_BOX + "/.fleetd";
            env.FLEETD_NODE_SOCK = env.FLEETD_MAC_HOME + "/node/node.sock";
            env.FLEETD_THREAD_ID = start.sessionId;
          }
          const at = folder(cwd, "cwd"), epoch = this.#ops.epoch;
          let stop: (() => void) | undefined, stopped = false;
          const begin = async () => {
            const hooked = local ? undefined : await differs(box, at, command);
            if (stopped || this.#ops.stopping || this.#ops.epoch !== epoch) return;
            const pipe = this.#ops.begin({
              command, hooked, ...(local ? { by: "program" } : {}),
              argv: macJob === undefined ? ["/bin/bash", "-c", command] : [FLEETD_IN_BOX, "mac", "logs", String(macJob), "-f"],
              cwd: at, env, input: false, merge: false, secrets: [], timeoutMs: Math.max(1, timeoutMs),
            }, output);
            stop = () => pipe.signal("SIGKILL");
            return pipe.end;
          };
          return {
            stop: () => { stopped = true; stop?.(); },
            end: begin().then((end) => {
              if (!end) return "stopped before it began";
              const { result, limit } = end;
              if (limit === "time") return `timed out after ${timeoutMs}ms (arm a new monitor if you still need to wait)`;
              switch (result.how) {
                case "exit": return `exited (code ${result.code})`;
                case "signal": return `killed (${result.signal})`;
                case "not run": return `failed to start: ${result.why}`;
                case "unknown": return "lost its computer. Command outcome unknown, not run again. Check what you were waiting for and arm a new Monitor if needed";
              }
            }),
          };
        },
      });
      const live = new Live(start.sessionId, attach ? attach(child) : child, marker, driver, monitors, dir, {
        FLEETD_THREAD_ID: start.sessionId, FLEETD_NODE_SOCK: this.options.nodeSocket, FLEETD_TASK_MONITORS: "1",
      }, e => this.#event(e));
      const session = this.#session = live.handle(false);
      const server = this.#server = new Server(BOUNDS);
      serveSession(server, dir, { ...session, command: (cmd) => {
        if (this.#closing) return;
        // Shutdown must also reach the child if an interrupt is waiting on a lost link.
        if (cmd !== "Interrupt" && "Shutdown" in cmd) {
          this.#closing = true;
          this.#cancelWaits();
          monitors.stop();
          for (const stop of this.#unused) stop();
          void this.#ops.stop(true).then(() => session.command(cmd), () => session.command(cmd));
          return;
        }
        this.#commands = this.#commands.then(() => this.#command(session, cmd)).catch(() => server.stop());
      } }, marker);
      return server;
    } catch (e) {
      if (this.#server) this.#server.stop();
      else this.#session?.close();
      cleanup();
      throw e;
    }
  }

  async #command(session: Session, cmd: SessionCommand) {
    // A run given again must not stop what it runs, nor take the notice with it.
    if (this.#closing || (typeof cmd === "object" && "Send" in cmd && session.given(cmd.Send.run_id))) return;
    if (cmd === "Interrupt" || ("Send" in cmd && cmd.Send.mode === "now")) {
      // Send now supersedes earlier turns but leaves ordinary queued messages eligible.
      for (const p of this.#pending) if (cmd === "Interrupt" || p.epoch !== undefined) {
        // Its first request may still arrive and get a local 409 before RunStarted.
        this.#interruptedRequests.add(p.id);
        p.text = undefined;
      }
      this.#retry = undefined;
      this.#cancelWaits();
      this.#monitors?.cancel();
      for (const stop of this.#unused) stop();
      await this.#ops.stop(false);
      if (this.#closing) return;
    }
    if (typeof cmd === "object" && "Send" in cmd && this.#notice) {
      cmd = { Send: { ...cmd.Send, text: this.#notice + "\n\n" + cmd.Send.text } };
      this.#notice = undefined;
    }
    if (typeof cmd === "object" && "Send" in cmd) {
      const entry = { id: cmd.Send.run_id, ms: Date.now(), text: cmd.Send.text.trim() };
      if (cmd.Send.mode === "now") this.#pending.unshift({ ...entry, epoch: this.#ops.epoch });
      else this.#pending.push(entry);
    }
    session.command(cmd);
  }

  #changed() {
    this.#turnChanged?.resolve();
    this.#turnChanged = undefined;
  }

  #cancelWaits() {
    this.#changed();
    this.#waitingRun?.resolve(undefined);
    this.#waitingRun = undefined;
  }

  // Events and model requests share one order. Don't hold the queue while waiting on a model response.
  #ordered<T>(work: () => Promise<T>): Promise<T> {
    const done = this.#queue.then(work);
    this.#queue = done.then(() => {}, () => {});
    return done;
  }

  // Claude deduplicates message UUIDs and may cancel the previous input after its result.
  // Give the warning its own input, but keep the caller's single run open until it finishes.
  #continue(end: Extract<RunnerEvent, { RunEnded: unknown }>) {
    // Stop can arrive while either gate is outstanding. Leave the conflict pending for the next send.
    if (this.#closing || this.#runEpoch !== this.#ops.epoch) {
      this.#warning = undefined;
      end.RunEnded.outcome = "Interrupted";
      this.#server!.event(end);
      return;
    }
    const id = crypto.randomUUID();
    this.#continuations.set(id, end.RunEnded.run_id);
    this.#session!.command({ Send: { run_id: id, mode: "boundary", text: this.#warning! } });
  }

  /** The program never got this answer, so it can't count it. Usage gets it as a run span of its own, of no length, which
   * can come after the run's end too. */
  #count({ id, ms }: { id: string; ms: number }, model: string, usage: RunUsage) {
    const { input, cacheRead, cacheWrite } = apart(familyOf(model), {
      inputTokens: usage.inputTokens, cacheReadTokens: usage.cacheReadInputTokens, cacheWriteTokens: usage.cacheCreationInputTokens, outputTokens: usage.outputTokens,
    });
    const long = isLong(model, input + cacheRead + cacheWrite, ms) ? usage : undefined;
    const spans = new SpanBuilder(this.options.start.sessionId);
    const own = `${id}-${crypto.randomUUID()}${LEFTOVER}`;
    spans.runStarted(own, ms);
    this.#server!.event({ Spans: spans.runEnded(own, "ok", [undefined, undefined], ms, usage, model, long) });
  }

  #event(e: RunnerEvent) {
    const epoch = this.#ops.epoch;
    void this.#ordered(async () => {
      const owner = (id: string) => this.#continuations.get(id) ?? id;
      const dropPending = (id: string) => {
        const i = this.#pending.findIndex(p => p.id === id);
        return i >= 0 ? this.#pending.splice(i, 1)[0] : undefined;
      };
      if ("RunStarted" in e) {
        this.#changed();
        this.#runEpoch = dropPending(e.RunStarted.run_id)?.epoch ?? epoch;
        this.#active = owner(e.RunStarted.run_id);
        if (this.#retry && !this.#retry.id) {
          if (this.#retry.epoch === this.#ops.epoch) this.#retry.id = this.#active;
          else this.#retry = undefined;
        }
        if (this.#ran?.id !== this.#active) this.#ran = { id: this.#active, ms: Date.now() };
        this.#waitingRun?.resolve(this.#ran);
        this.#waitingRun = undefined;
        if (this.#continuations.has(e.RunStarted.run_id)) return;
      }
      if ("Queued" in e && this.#continuations.has(e.Queued.run_id)) return;
      if ("Joined" in e) {
        // Claude can deliver Send now in the existing turn instead of starting another.
        const joined = dropPending(e.Joined.run_id);
        if (joined?.epoch === epoch) {
          this.#changed();
          this.#runEpoch = epoch;
          if (this.#active) this.#interruptedRequests.delete(this.#active);
        }
        if (this.#continuations.has(e.Joined.run_id)) return;
      }
      if ("Seen" in e) e.Seen.run_ids = e.Seen.run_ids.map(owner);
      if ("Item" in e && e.Item.runId) e.Item.runId = owner(e.Item.runId);
      if ("Usage" in e) e.Usage.run_id = owner(e.Usage.run_id);
      if ("Withdrawn" in e) {
        if (e.Withdrawn.cancelled) {
          dropPending(e.Withdrawn.run_id);
          this.#withdrawn.add(e.Withdrawn.run_id);
        }
        e.Withdrawn.run_id = owner(e.Withdrawn.run_id);
      }
      if ("Spans" in e) for (const span of e.Spans) if (span.runId) span.runId = owner(span.runId);
      if ("RunEnded" in e) {
        const id = e.RunEnded.run_id;
        dropPending(id);
        const withdrawn = this.#withdrawn.delete(id);
        e.RunEnded.run_id = owner(id);
        if (e.RunEnded.run_id === this.#active) this.#changed();
        this.#interruptedRequests.delete(e.RunEnded.run_id);
        if (!this.#active && !withdrawn) {
          if (this.#retry && !this.#retry.id) this.#retry = undefined;
          if (this.#waitingRun) {
            this.#waitingRun.resolve({ id: e.RunEnded.run_id, ms: Date.now() });
            this.#waitingRun = undefined;
          }
        }
        const outcome = e.RunEnded.outcome;
        if (typeof outcome === "object" && "Superseded" in outcome) {
          outcome.Superseded.by = owner(outcome.Superseded.by);
          // The next model request can arrive before its RunStarted.
          if (e.RunEnded.run_id === this.#active) this.#active = undefined;
        }
        this.#continuations.delete(id);
      }
      if ("Item" in e && (e.Item.kind.type === "file_change" ||
        (e.Item.kind.type === "tool" && e.Item.kind.toolName !== "Thinking"))) this.#tools++;
      if ("Item" in e && e.Item.kind.type === "file_change" && e.Item.status === "completed") {
        this.#edits.push(e);
        return;
      }
      // A steer takes over an existing turn. A queued send can be withdrawn without ever starting.
      if ("RunEnded" in e && e.RunEnded.run_id === this.#active &&
        !(typeof e.RunEnded.outcome === "object" && "Superseded" in e.RunEnded.outcome)) {
        const { run_id, exited } = e.RunEnded;
        let { outcome } = e.RunEnded;
        const interrupted = outcome === "Interrupted" || this.#runEpoch !== this.#ops.epoch;
        this.#active = undefined;
        // agy asks for its plan and models as it starts. Without them it never reaches a model and doesn't say why, not
        // in a later turn either. Say it here, and let the next turn have a new program.
        if (this.#unready && !this.#requests.size && typeof outcome === "object" && "Failed" in outcome) {
          const { code, message } = this.#unready;
          outcome = e.RunEnded.outcome = { Failed: classify(evidence({ isError: true, text: message, apiErrorStatus: code, runner: "antigravity" })) ?? { class: "other", message } };
          this.#server!.stop();
        }
        // A conflict denied the model request. Wait for the program to end that attempt
        // before continuing the same run with the warning. Never restart an interrupted run.
        const retry = this.#retry?.id === run_id && this.#retry.epoch === this.#ops.epoch;
        this.#retry = undefined;
        if (retry && this.#warning && !exited && outcome !== "Interrupted") return this.#continue(e);
        if (exited || outcome === "Interrupted" || !("Completed" in outcome)) {
          // A failure can precede even the first log line. Keep the last complete checkpoint.
          this.#warning = undefined;
          if (!this.#closing || this.#edits.length) this.#publish((await this.#ops.gate(interrupted)).refused);
        } else {
          try {
            if (!await this.#checkpoint(undefined, true, this.#runEpoch)) return this.#continue(e);
          } catch {
            // A missing log must not turn a failed save into a success or leave the caller waiting.
            this.#publish((await this.#ops.gate(interrupted)).refused);
            e.RunEnded.outcome = { Failed: { class: "other", message: "Could not save the program's conversation." } };
            this.#server!.stop();
          }
        }
      }
      this.#server!.event(e);
    }).catch(() => this.#session?.command({ Shutdown: { grace: { secs: 0, nanos: 0 } } }));
  }

  #mark(refused: string[]) {
    for (const e of this.#edits) {
      const { kind } = e.Item;
      if (kind.type !== "file_change") continue;
      const paths = this.options.program.paths?.get(kind) ?? [kind.path];
      if (refused.includes("/") || paths.some(path => under(resolve(this.options.start.cwd, path), refused))) e.Item.status = "failed";
    }
  }

  #publish(refused: string[]) {
    this.#mark(refused);
    for (const e of this.#edits.splice(0)) this.#server!.event(e);
  }

  async #checkpoint(body: unknown, end = false, epoch = this.#ops.epoch) {
    // Take the snapshot first so it can never include an edit newer than the gate.
    const save = await this.#conversation.snapshot(body);
    const { refused, kept } = await this.#ops.gate(epoch !== this.#ops.epoch);
    this.#publish(refused);
    if (refused.length || kept.length) {
      const text = [
        refused.length && `Another command changed these files. Your edits were saved separately. Read them again: ${refused.join(", ")}`,
        kept.length && `Your edits stand. A command's other version was saved separately: ${kept.join(", ")}`,
      ].filter(Boolean).join("\n");
      // A talk acknowledges these paths. Leave them pending in the record until the program
      // has had the warning, so a crash here delivers it to the replacement too.
      if (!end && (this.#closing || epoch !== this.#ops.epoch)) return false;
      if (this.#warning === text && end) throw new Error("conflict warning never reached the model");
      if (this.#warning !== text) {
        this.#warning = text;
        if (!end) this.#retry = { id: this.#active, epoch };
        return false;
      }
    }
    await save(end);
    this.#retry = undefined;
    this.#warning = undefined;
    return true;
  }

  #model(request: Request, relayed: boolean, grok: boolean, google: boolean): Question {
    // On a Google sign-in agy also asks for its plan and its models, before it has a conversation to save.
    if (google && !GOOGLE_MODEL.test(new URL(request.url).pathname)) return { send: Promise.resolve(true), saved: Promise.resolve("saved") };
    const epoch = this.#ops.epoch;
    const stopped = () => this.#gone || this.#ops.stopping || epoch !== this.#ops.epoch;
    const send = Promise.withResolvers<boolean | string>();
    let ran: { id: string; ms: number } | Promise<{ id: string; ms: number } | undefined> | undefined;
    let fallback: { id: string; ms: number } | undefined;
    let model = "";
    const check = async (body: any, hasBody: boolean): Promise<"conflict" | "saved" | void | { wait: Promise<void>; id: string }> => {
      model = String(body?.model ?? "");
      // Never repeat a request after work from its answer has started, even if the answer
      // stream broke halfway through. A fresh process gets that work in its recovery notice.
      // Grok retries even an empty or truncated reply by itself, with the same input.
      // Scope that extra guard to one turn. Its model list and sign-in checks have no input.
      const once = grok && Array.isArray(body?.input);
      const key = Bun.hash(JSON.stringify(once ? [this.#active, body.input] : body?.messages ?? body?.input ?? (google ? body?.request : undefined) ?? body ?? null));
      const actions = this.#ops.commands + this.#tools;
      // A background request (e.g. for a session title) can intervene before a retry.
      const prior = this.#requests.get(key);
      if (prior !== undefined && (once || prior !== actions)) return send.resolve(false);
      if (this.#warning && !JSON.stringify(body ?? null).includes(JSON.stringify(this.#warning).slice(1, -1))) return send.resolve(false);
      // After a kill the program can ask once more with the command result. Never let a
      // model answer start new work on the interrupted turn while its files are still copying.
      const run = this.#active ?? this.#pending[0]?.id;
      if (stopped() || (this.#active && this.#runEpoch !== epoch)) {
        // Only Claude can receive the next input before reporting the old result.
        // Match whole text blocks, never a title's words or the contents of a tool result.
        if (!stopped() && !relayed && Array.isArray(body?.messages)) {
          const last = body.messages.at(-1);
          const content = last?.role === "user" ? last.content : undefined;
          const texts = Array.isArray(content) ? content.filter(b => b.type === "text").map(b => b.text) : [content];
          const intro = "The user sent a new message while you were working:\n";
          const pending = this.#pending.find(p => p.text && texts.some(t => typeof t === "string" &&
            (t.trim() === p.text || (t.startsWith(intro) && t.slice(intro.length).trim() === p.text))));
          if (pending) return { wait: (this.#turnChanged ??= Promise.withResolvers()).promise, id: pending.id };
        }
        if (run) this.#interruptedRequests.add(run);
        return send.resolve(false);
      }
      if (this.#active) {
        ran = this.#ran;
      } else {
        const pending = this.#pending[0];
        if (pending) pending.epoch ??= epoch;
        fallback = pending ?? this.#ran;
        ran = (this.#waitingRun ??= Promise.withResolvers()).promise;
      }
      const explained = this.options.program.explain && await this.options.program.explain(body);
      // OpenCode's relay reads the original prompt for steering, then applies this same
      // live mask. Direct requests leave the machine here, including compressed Codex calls.
      const mask = relayed || !hasBody ? undefined : this.options.requestMasker();
      const masked = !mask || mask.empty ? body : mask.jsonValue(body);
      const go = () => send.resolve(!stopped() && ((!explained && masked === body) || JSON.stringify(masked)));
      // The model answers meanwhile. Nothing of that reaches the program before this is through. Only OpenCode's question
      // waits: its relay takes each one it gets for read by the model, with a steering message in it.
      if (!relayed) go();
      const saved = await this.#checkpoint(body, false, epoch);
      if (run && stopped()) this.#interruptedRequests.add(run);
      if (!saved) {
        send.resolve(false);
        return "conflict";
      }
      this.#requests.set(key, actions);
      go();
      return "saved";
    };
    const saved = this.#ordered(async () => {
      const bytes = new Uint8Array(await request.clone().arrayBuffer());
      const json = request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes;
      const body = json.length ? JSON.parse(new TextDecoder().decode(json)) : undefined;
      const proceed = () => check(body, !!json.length);
      return { proceed, how: await proceed() };
    }).then(async ({ proceed, how }) => {
      if (typeof how === "object") {
        // Leave the queue free for stdout. Several interrupted turns can still be
        // in the pipe, so recheck each transition under a single deadline.
        const timeout = Promise.withResolvers<"expired">();
        using timer = setTimeout(() => timeout.resolve("expired"), 30_000);
        while (typeof how === "object") {
          if (await Promise.race([how.wait, timeout.promise]) === "expired" || stopped()) {
            if (stopped()) {
              this.#interruptedRequests.add(how.id);
              // If Claude joined the message, its result names the active run.
              if (this.#active) this.#interruptedRequests.add(this.#active);
            }
            send.resolve(false);
            return "stopped" as const;
          }
          how = await this.#ordered(proceed);
        }
      }
      return how && !stopped() ? how : "stopped" as const;
    });
    saved.catch(send.reject);
    return { send: send.promise, saved, repeat: stop => {
      if (this.#closing || stopped()) return;
      // Its own entry: `unused` may add the same question before this is over.
      const cancel = () => stop();
      this.#unused.add(cancel);
      return () => void this.#unused.delete(cancel);
    }, unused: (usage, stop) => {
      if (this.#closing || stopped()) stop();
      this.#unused.add(stop);
      void usage.then(async usage => {
        this.#unused.delete(stop);
        const who = (ran instanceof Promise ? await ran : ran) ?? fallback;
        if (usage && who) this.#count(who, model, usage);
      });
    } };
  }
}
