// The little of cliclack the CLI uses in a terminal: log lines, intro/outro, confirm, select, input, a spinner and a
// progress bar. Plain lines and prompts read a line at a time; outside a terminal no command calls these.
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { isatty } from "node:tty";

const bar = "\x1b[90m│\x1b[0m";
const color = (code: number, text: string) => `\x1b[${code}m${text}\x1b[0m`;
const out = (text: string) => void process.stderr.write(text);

const line = (mark: string, text: string) => {
  const [first, ...rest] = text.split("\n");
  out(`${bar}\n${mark}  ${first}\n${rest.map((l) => `${bar}  ${l}\n`).join("")}`);
};

export const log = {
  info: (text: string) => line(color(34, "●"), text),
  success: (text: string) => line(color(32, "◆"), text),
  warning: (text: string) => line(color(33, "▲"), text),
  error: (text: string) => line(color(31, "■"), text),
  step: (text: string) => line(color(32, "◇"), text),
  remark: (text: string) => line(color(90, "│"), text),
};

export const intro = (title: string) => out(`${color(90, "┌")}  ${color(7, ` ${title} `)}\n`);
export const outro = (text: string) => out(`${bar}\n${color(90, "└")}  ${text}\n\n`);

/** The terminal can't be read (an error, not Ctrl-D): a prompt takes its default instead. */
export class NoTerminal extends Error {}

let terminalFd: number | undefined;

/**
 * The person's terminal, as an fd to read prompts from and to hand commands run at it (a login): stdin, unless stdin
 * is /dev/tty itself, as `curl … | sh` hands init `</dev/tty`. Bun on macOS can't watch /dev/tty with kqueue (EINVAL,
 * kqueue), so a Bun program given it (claude) dies at its first read; the terminal's own device (/dev/ttys003) works.
 */
export function terminal(): number {
  if (terminalFd !== undefined) return terminalFd;
  terminalFd = 0;
  try {
    const alias = statSync("/dev/tty").rdev;
    if (!isatty(0) || fstatSync(0).rdev !== alias) return terminalFd;
    const name = Bun.spawnSync(["ps", "-o", "tty=", "-p", String(process.pid)], { stdin: "ignore", stderr: "ignore" }).stdout.toString().trim();
    if (!/^[\w/]+$/.test(name) || name.includes("..")) return terminalFd;
    const fd = openSync(`/dev/${name}`, "r+");
    if (isatty(fd) && fstatSync(fd).rdev !== alias) terminalFd = fd;
    else closeSync(fd);
  } catch {}
  return terminalFd;
}

const pending: number[] = [];

/**
 * Reads one line from the terminal (stdin) with blocking reads; undefined when it ends (Ctrl-D). Never through a
 * stream: Bun's stream reader registers the fd with kqueue, which macOS refuses for /dev/tty. A read that fails throws
 * NoTerminal.
 */
export async function readLine(): Promise<string | undefined> {
  const buf = Buffer.alloc(256);
  for (;;) {
    const nl = pending.indexOf(10);
    if (nl >= 0) {
      const bytes = pending.splice(0, nl + 1);
      return Buffer.from(bytes.slice(0, -1)).toString("utf8").replace(/\r$/, "");
    }
    const n = readSome(buf);
    if (n === 0) {
      if (pending.length === 0) return undefined;
      return Buffer.from(pending.splice(0)).toString("utf8");
    }
    pending.push(...buf.subarray(0, n));
  }
}

function readSome(buf: Buffer): number {
  for (;;) {
    try {
      return readSync(terminal(), buf, 0, buf.length, null);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EAGAIN") Bun.sleepSync(20);
      else if (code !== "EINTR") throw new NoTerminal(String(code ?? error));
    }
  }
}

/** Said when a hidden prompt was given more than its one line at once: nothing of it is used. */
export const SEVERAL_LINES = "That was several lines at once, and this takes one line. None of it was used: paste or type it again.";

/** How long what follows a line's end may take to come and still be part of the same paste. */
const SAME_PASTE_MS = 40;

/**
 * One line that never shows on the screen, in a terminal: the keys aren't echoed. What ends it: the line (`typed`),
 * Ctrl-C or Ctrl-D (`stopped`), the terminal's end (Ctrl-D's), or `ended` answering true first.
 *
 * More than one line at once (a paste of several) is never cut at its first: none of it is used, the person is told,
 * and the prompt asks again. Line breaks at a paste's end are only its end.
 */
async function hidden(prompt: string, ended?: () => Promise<boolean>): Promise<{ ended: true } | { typed: string } | { stopped: "\u0003" | "\u0004" }> {
  // Raw mode only changes the terminal's settings. It is set before the prompt shows, so that what is typed or pasted
  // the moment it does isn't echoed either.
  process.stdin.setRawMode(true);
  // The keys come through a child that only passes them on, never through a stream of the terminal (readLine). Read
  // here they would block until the next key, and neither `ended` nor what follows a line's end could be looked at.
  const reader = Bun.spawn(["/bin/cat"], { stdin: terminal(), stdout: "pipe", stderr: "ignore" });
  const keys = reader.stdout.getReader();
  let next = keys.read();
  /** The keys that came within `ms`, undefined when none did. */
  const within = async (ms: number) => {
    const got = await Promise.race([next, Bun.sleep(ms).then(() => undefined)]);
    if (got !== undefined && !got.done) next = keys.read();
    return got;
  };
  // `ended` is asked beside the keys, never in their place: an answer of its own may take a second, and a key pressed
  // meanwhile (Ctrl-C) is read as it comes.
  let left = false;
  /** The question under way, while one is. */
  let asking: Promise<boolean> | undefined;
  const over = (async () => {
    while (ended !== undefined && !left) {
      asking = ended();
      if (await asking) return "over" as const;
      asking = undefined;
      await Bun.sleep(100);
    }
    return new Promise<never>(() => {});
  })();
  over.catch(() => {});
  /** A line is only what was typed once the question under way says the wait isn't over: an answer that it is comes
   * first, as whoever asks may have closed what the line was for with it. No other question is asked. Ctrl-C still stops. */
  const overAfterAll = async (): Promise<"over" | "\u0003" | undefined> => {
    left = true;
    while (asking !== undefined) {
      const got = await Promise.race([next, asking]);
      if (typeof got === "boolean") return got ? "over" : undefined;
      if (got.done) return undefined;
      next = keys.read();
      if (Buffer.from(got.value).includes(3)) return "\u0003";
    }
    return undefined;
  };
  try {
    out(prompt);
    // A character's bytes may come in two reads: they are put together across them.
    let decoder = new StringDecoder("utf8");
    let text = "";
    for (;;) {
      const got = await Promise.race([next, over]);
      if (got === "over") return { ended: true };
      if (got.done) return { stopped: "\u0004" };
      next = keys.read();
      const chars = [...decoder.write(Buffer.from(got.value))];
      for (const [i, ch] of chars.entries()) {
        if (ch === "\u0003" || ch === "\u0004") return { stopped: ch };
        if (ch === "\r" || ch === "\n") {
          let rest = chars.slice(i + 1).join("");
          for (let more = await within(SAME_PASTE_MS); more !== undefined && !more.done; more = await within(SAME_PASTE_MS)) rest += decoder.write(Buffer.from(more.value));
          if (/^[\r\n]*$/.test(rest)) {
            const after = await overAfterAll();
            return after === "over" ? { ended: true } : after === undefined ? { typed: text } : { stopped: after };
          }
          [decoder, text] = [new StringDecoder("utf8"), ""];
          out(`\n${SEVERAL_LINES}\n${prompt}`);
          break;
        }
        if (ch === "\u007f" || ch === "\b") text = [...text].slice(0, -1).join("");
        // A tab is part of what was typed, as it is in a line from a pipe.
        else if (ch >= " " || ch === "\t") text += ch;
      }
    }
  } finally {
    left = true;
    reader.kill("SIGKILL");
    await reader.exited;
    process.stdin.setRawMode(false);
    out("\n");
  }
}

/**
 * Reads one line that never shows on the screen (a passphrase): in a terminal the keys aren't echoed; outside one it
 * is stdin's next line. undefined when the person cancels (Ctrl-C, Ctrl-D).
 */
export async function readHidden(prompt: string): Promise<string | undefined> {
  if (!process.stdin.isTTY) return readLine();
  const got = await hidden(prompt);
  return "typed" in got ? got.typed : undefined;
}

/**
 * `readHidden`, unless `ended` (polled until it answers true) ends the wait first: a login that finished in the
 * browser it opened. `typed` is undefined when the input ends (Ctrl-D); Ctrl-C throws Cancelled. Outside a terminal
 * only the line ends it.
 */
export async function readHiddenUntil(prompt: string, ended: () => Promise<boolean>): Promise<{ ended: true } | { ended: false; typed: string | undefined }> {
  if (!process.stdin.isTTY) return { ended: false, typed: await readLine() };
  const got = await hidden(prompt, ended);
  if ("ended" in got) return got;
  if ("typed" in got) return { ended: false, typed: got.typed };
  if (got.stopped === "\u0003") throw new Cancelled();
  return { ended: false, typed: undefined };
}

/** Thrown when the person cancels a prompt. */
export class Cancelled extends Error {}

export async function confirm(question: string, initial: boolean): Promise<boolean> {
  out(`${bar}\n${color(36, "◆")}  ${question} ${color(90, initial ? "(Y/n)" : "(y/N)")} `);
  const answer = await readLine();
  if (answer === undefined) throw new Cancelled();
  const a = answer.trim().toLowerCase();
  return a === "" ? initial : a === "y" || a === "yes";
}

export type Item<T> = { value: T; label: string; hint?: string };

export async function select<T>(question: string, items: Item<T>[], initial = 0): Promise<T> {
  out(`${bar}\n${color(36, "◆")}  ${question}\n`);
  items.forEach((item, i) => out(`${bar}  ${i + 1}. ${item.label}${item.hint ? color(90, `  ${item.hint}`) : ""}\n`));
  for (;;) {
    out(`${bar}  ${color(90, `number (${initial + 1}):`)} `);
    const answer = await readLine();
    if (answer === undefined) throw new Cancelled();
    const n = answer.trim() === "" ? initial + 1 : Number(answer.trim());
    const picked = Number.isInteger(n) ? items[n - 1] : undefined;
    if (picked) return picked.value;
  }
}

export async function input(
  question: string,
  opts: { placeholder?: string; initial?: string; validate?: (text: string) => string | undefined } = {},
): Promise<string> {
  for (;;) {
    // In brackets stands what Enter gives; an example says it is one.
    const hint = opts.initial ?? (opts.placeholder && `like ${opts.placeholder}`);
    out(`${bar}\n${color(36, "◆")}  ${question}${hint ? color(90, ` (${hint})`) : ""}: `);
    const answer = await readLine();
    if (answer === undefined) throw new Cancelled();
    const text = answer === "" && opts.initial !== undefined ? opts.initial : answer;
    const why = opts.validate?.(text);
    if (why === undefined) return text;
    log.warning(why);
  }
}

/** One line typed after `question`, as it was typed; undefined when the input ends (Ctrl-D). */
export async function ask(question: string, hint?: string): Promise<string | undefined> {
  out(`${bar}\n${color(36, "◆")}  ${question}${hint ? color(90, ` (${hint})`) : ""}: `);
  return readLine();
}

/**
 * One line typed after `question`, read by a child process so that `ended` (polled until it answers true) can end the
 * wait first: a login that finished in the browser it opened. `typed` is undefined when the input ends (Ctrl-D).
 * Without a terminal it reads as `ask` does, and only the line ends it.
 */
export async function askUntil(question: string, hint: string, ended: () => Promise<boolean>): Promise<{ ended: true } | { ended: false; typed: string | undefined }> {
  const fd = terminal();
  if (!isatty(fd) || pending.length > 0) return { ended: false, typed: await ask(question, hint) };
  out(`${bar}\n${color(36, "◆")}  ${question}${hint ? color(90, ` (${hint})`) : ""}: `);
  const reader = Bun.spawn(["/bin/sh", "-c", 'IFS= read -r line || exit 1; printf "%s" "$line"'], { stdin: fd, stdout: "pipe", stderr: "ignore" });
  const typed = Promise.all([new Response(reader.stdout).text(), reader.exited]).then(([text, code]) => (code === 0 ? text : undefined));
  let read = false;
  void typed.then(() => (read = true));
  for (;;) {
    if (read) return { ended: false, typed: await typed };
    if (await ended()) {
      reader.kill("SIGKILL");
      out("\n");
      return { ended: true };
    }
    await Bun.sleep(100);
  }
}

/** A spinner: its start line now, its stop line once done. */
export function spinner() {
  return {
    start: (text: string) => out(`${bar}\n${color(35, "◒")}  ${text}\n`),
    stop: (text: string) => line(color(32, "◇"), text),
    error: (text: string) => line(color(31, "■"), text),
  };
}

/** A progress bar: one line per change of message or every 10 percent. */
export function progressBar(total: number) {
  let message = "";
  let shown = -1;
  let position = 0;
  const show = () => {
    const pct = Math.floor((position / Math.max(total, 1)) * 100);
    if (Math.floor(pct / 10) === Math.floor(shown / 10)) return;
    shown = pct;
    out(`${bar}  ${color(90, `${pct}%`)} ${message}\n`);
  };
  return {
    start: (text: string) => {
      message = text;
      out(`${bar}\n${color(35, "◒")}  ${text}\n`);
    },
    setPosition: (n: number) => {
      position = n;
      show();
    },
    setMessage: (text: string) => {
      if (text !== message) shown = -100;
      message = text;
      show();
    },
    stop: (text: string) => line(color(32, "◇"), text),
    error: (text: string) => line(color(31, "■"), text),
  };
}

/** Several of `items`, as numbers separated by commas or spaces; Enter keeps the preselected ones. */
export async function multiselect<T>(question: string, items: Item<T>[], initial: T[]): Promise<T[]> {
  out(`${bar}\n${color(36, "◆")}  ${question}\n`);
  items.forEach((item, i) =>
    out(`${bar}  ${i + 1}. [${initial.includes(item.value) ? "x" : " "}] ${item.label}${item.hint ? color(90, `  ${item.hint}`) : ""}\n`),
  );
  for (;;) {
    out(`${bar}  ${color(90, "numbers (Enter keeps the marked ones, - for none):")} `);
    const answer = await readLine();
    if (answer === undefined) throw new Cancelled();
    const a = answer.trim();
    if (a === "") return initial;
    if (a === "-") return [];
    const picked = a.split(/[\s,]+/).map(Number);
    if (picked.every((n) => Number.isInteger(n) && items[n - 1] !== undefined)) return picked.map((n) => items[n - 1]!.value);
  }
}
