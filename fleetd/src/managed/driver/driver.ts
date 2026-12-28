import { under } from "../../shared/managed/files.ts";
import { relative, resolve } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { BOUNDS, Server, serveSession } from "../../node/runner/host/serve.ts";
import { type Session, startHostProgram } from "../../node/runner/host/session.ts";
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
  #commands = Promise.resolve();
  #gone = false;
  #tools = 0;
  #request?: { key: number | bigint; actions: number };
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
    const word = crypto.randomUUID();
    const { args: given, env, driver } = program.start(restored, word);
    const [executable, ...args] = box.program.command(given, { cwd: start.cwd });
    if (!executable) throw new Error("no program launcher");
    const model = modelDoor(box.doors.model, box.doors.upstream, word, request => this.#model(request));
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
      const live = await startHostProgram({
        program: executable, args, marker, sessionId: start.sessionId, driver, cwd: dir, env,
        onEvent: (e) => this.#event(e), cleanup,
      });
      const session = this.#session = live.handle(false);
      const server = this.#server = new Server(BOUNDS);
      serveSession(server, dir, { ...session, command: (cmd) => {
        this.#commands = this.#commands.then(() => this.#command(session, cmd));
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
    if (cmd === "Interrupt" || "Shutdown" in cmd || ("Send" in cmd && cmd.Send.mode === "now")) {
      await this.#ops.stop(cmd !== "Interrupt" && "Shutdown" in cmd);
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
      if ("Item" in e && ["file_change", "tool"].includes(e.Item.kind.type)) this.#tools++;
      if ("Item" in e && e.Item.kind.type === "file_change" && e.Item.status === "completed") {
        this.#edits.push(e);
        return;
      }
      if ("RunEnded" in e) {
        // A crash leaves the previous checkpoint and the work since it for recovery. Never commit
        // the program's unfinished answer as a completed conversation.
        if (e.RunEnded.exited) {
          this.#publish((await this.#ops.gate()).refused);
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
      if (e.Item.kind.type === "file_change" && (refused.includes("/") || under(resolve(this.options.start.cwd, e.Item.kind.path), refused))) e.Item.status = "failed";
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
      if (this.#warning !== text) {
        this.#warning = text;
        this.#session!.command({ Send: { run_id: end ?? crypto.randomUUID(), mode: "boundary", text } });
        return false;
      }
    }
    await save(end !== undefined);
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
      if (this.#request?.key === key && this.#request.actions !== actions) return false;
      if (this.#warning && !JSON.stringify(body ?? null).includes(JSON.stringify(this.#warning).slice(1, -1))) return false;
      if (!await this.#checkpoint(body)) return false;
      this.#request = { key, actions };
      return true;
    });
    return allowed && !this.#gone && !this.#ops.stopping && epoch === this.#ops.epoch;
  }
}
