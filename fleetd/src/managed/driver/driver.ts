import { under } from "../../shared/managed/files.ts";
import { relative, resolve } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { BOUNDS, Server, serveSession } from "../../node/runner/host/serve.ts";
import { spawn } from "node:child_process";
import { Live, type Session } from "../../node/runner/host/session.ts";
import type { RunnerEvent, SessionCommand } from "../../node/runner/host/events.ts";
import { type Box, handler, type Handle } from "./command.ts";
import { modelDoor } from "./model.ts";
import type { Conversation } from "./conversation.ts";
import { type Link, Operations } from "./operations.ts";
import { type Program, put, type Start } from "./program.ts";

export interface Launch {
  start: Start;
  program: Program;
  box: Box;
  /** Private session host directory outside the boxes. Also holds trusted attachment copies, if any. */
  dir: string;
  mask(lines: string): string;
  serveCommands(path: string, handle: Handle): { close(): void };
}

/** One per pair. A service reconnect replaces the two links, leaving the program and its pipes alone. */
export class ProgramHost {
  readonly #ops = new Operations();
  readonly #conversation: Conversation;
  #launch?: Promise<Server>;
  #session?: Session;
  #server?: Server;
  #notice?: string;
  #warning?: string;
  #retry?: string;
  #closing = false;
  #commands = Promise.resolve();
  #gone = false;
  #tools = 0;
  #active?: string;
  readonly #requests = new Map<number | bigint, number>();
  #edits: Extract<RunnerEvent, { Item: unknown }>[] = [];
  #queue = Promise.resolve();

  constructor(readonly options: Launch) {
    this.#conversation = options.program.conversation(options.box.files.private, options.mask, this.#ops);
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
    const { args: given, env, driver, signIn } = program.start(restored);
    const [executable, ...args] = box.program.command(given, { cwd: start.cwd });
    if (!executable) throw new Error("no program launcher");
    const model = modelDoor(box.doors.model, box.doors.upstream, signIn, request => this.#model(request));
    let commands: { close(): void } | undefined;
    const cleanup = () => {
      if (this.#gone) return;
      this.#gone = true;
      commands?.close();
      void model.stop(true);
    };
    const marker = crypto.randomUUID();
    try {
      commands = serveCommands(box.doors.commands, handler(box, program, this.#ops, paths => this.#mark(paths)));
      const child = spawn(executable, args, { env, stdio: ["pipe", "pipe", "pipe"], detached: true });
      child.once("exit", cleanup);
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
      // Watches and writer checks belong to the command side. No local jobs to discover or stop.
      const live = new Live(start.sessionId, child, marker, driver, {
        stop() {}, hasActive: () => true, arm: () => ({ ok: false, error: "Monitors run on the command side." }),
      }, dir, {}, e => this.#event(e));
      const session = this.#session = live.handle(false);
      const server = this.#server = new Server(BOUNDS);
      serveSession(server, dir, { ...session, command: (cmd) => {
        if (this.#closing) return;
        // Shutdown must also reach the child if an interrupt is waiting on a lost link.
        if (cmd !== "Interrupt" && "Shutdown" in cmd) {
          this.#closing = true;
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
    if (this.#closing) return;
    if (cmd === "Interrupt" || ("Send" in cmd && cmd.Send.mode === "now")) {
      this.#retry = undefined;
      await this.#ops.stop(false);
      if (this.#closing) return;
    }
    if (typeof cmd === "object" && "Send" in cmd && this.#notice) {
      cmd = { Send: { ...cmd.Send, text: this.#notice + "\n\n" + cmd.Send.text } };
      this.#notice = undefined;
    }
    session.command(cmd);
  }

  // Events and model requests share one order. Don't hold the queue while waiting on a model response.
  #ordered<T>(work: () => Promise<T>): Promise<T> {
    const done = this.#queue.then(work);
    this.#queue = done.then(() => {}, () => {});
    return done;
  }

  #event(e: RunnerEvent) {
    void this.#ordered(async () => {
      if ("Item" in e && (e.Item.kind.type === "file_change" ||
        (e.Item.kind.type === "tool" && e.Item.kind.toolName !== "Thinking"))) this.#tools++;
      if ("Item" in e && e.Item.kind.type === "file_change" && e.Item.status === "completed") {
        this.#edits.push(e);
        return;
      }
      if ("RunStarted" in e) this.#active = e.RunStarted.run_id;
      // A steer takes over an existing turn. A queued send can be withdrawn without ever starting.
      if ("RunEnded" in e && e.RunEnded.run_id === this.#active &&
        !(typeof e.RunEnded.outcome === "object" && "Superseded" in e.RunEnded.outcome)) {
        const { run_id, outcome, exited } = e.RunEnded;
        this.#active = undefined;
        // A conflict denied the model request. Wait for the program to end that attempt
        // before continuing the same run with the warning. Never restart an interrupted run.
        const retry = this.#retry === run_id;
        this.#retry = undefined;
        if (retry && this.#warning && !exited && !this.#closing && outcome !== "Interrupted") {
          this.#session!.command({ Send: { run_id, mode: "boundary", text: this.#warning } });
          return;
        }
        if (exited || outcome === "Interrupted" || !("Completed" in outcome)) {
          // A failure can precede even the first log line. Keep the last complete checkpoint.
          this.#warning = undefined;
          if (!this.#closing || this.#edits.length) this.#publish((await this.#ops.gate()).refused);
        } else {
          try {
            if (!await this.#checkpoint(undefined, e.RunEnded.run_id)) return;
          } catch {
            // A missing log must not turn a failed save into a success or leave the caller waiting.
            this.#publish((await this.#ops.gate()).refused);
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

  async #checkpoint(body?: unknown, end?: string) {
    // Take the snapshot first so it can never include an edit newer than the gate.
    const save = await this.#conversation.snapshot(body);
    const { refused, kept } = await this.#ops.gate();
    this.#publish(refused);
    if (refused.length || kept.length) {
      const text = [
        refused.length && `Another command changed these files. Your edits were saved separately. Read them again: ${refused.join(", ")}`,
        kept.length && `Your edits stand. A command's other version was saved separately: ${kept.join(", ")}`,
      ].filter(Boolean).join("\n");
      // A talk acknowledges these paths. Leave them pending in the record until the program
      // has had the warning, so a crash here delivers it to the replacement too.
      if (this.#warning === text && end !== undefined) throw new Error("conflict warning never reached the model");
      if (this.#warning !== text) {
        this.#warning = text;
        if (end !== undefined) this.#session!.command({ Send: { run_id: end, mode: "boundary", text } });
        else this.#retry = this.#active;
        return false;
      }
    }
    await save(end !== undefined);
    this.#retry = undefined;
    this.#warning = undefined;
    return true;
  }

  async #model(request: Request) {
    const epoch = this.#ops.epoch;
    const allowed = await this.#ordered(async () => {
      const bytes = new Uint8Array(await request.clone().arrayBuffer());
      const json = request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes;
      const body = json.length ? JSON.parse(new TextDecoder().decode(json)) : undefined;
      // Never repeat a request after work from its answer has started, even if the answer
      // stream broke halfway through. A fresh process gets that work in its recovery notice.
      const key = Bun.hash(JSON.stringify(body?.messages ?? body?.input ?? body ?? null));
      const actions = this.#ops.commands + this.#tools;
      // A background request (e.g. for a session title) can intervene before a retry.
      const prior = this.#requests.get(key);
      if (prior !== undefined && prior !== actions) return false;
      if (this.#warning && !JSON.stringify(body ?? null).includes(JSON.stringify(this.#warning).slice(1, -1))) return false;
      if (!await this.#checkpoint(body)) return false;
      this.#requests.set(key, actions);
      return true;
    });
    return allowed && !this.#gone && !this.#ops.stopping && epoch === this.#ops.epoch;
  }
}
