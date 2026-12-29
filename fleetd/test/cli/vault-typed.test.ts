// `fleetd vault …` asks for the vault's passphrase and its recovery code at a real pseudo-terminal: what is typed never
// comes back on the screen, even the moment the prompt shows, Enter and Ctrl-C leave the terminal's settings as they
// were, a passphrase is the same typed or piped, and a pipe is still read a line at a time. The terminal is the system's own (Bun's `terminal`), with a shell in it that prints the settings
// before and after the command.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../../src/hub/api/hub.ts";
import { Vault } from "../../src/hub/vault/index.ts";
import { keyDir, recoveryCode } from "../../src/hub/vault/keys.ts";
import { openHubDb, tempHome } from "../helpers.ts";

setDefaultTimeout(120_000);

const MAIN = join(import.meta.dir, "../../src/main.ts");
const PASS = "correct horse battery staple";
const OTHER = "another passphrase, typed wrong";

const tmp = tempHome();
const home = join(tmp.dir, "hub");
/** The recovery code of the key the workspace made. */
let code: string;

beforeAll(async () => {
  const hub = new Hub({ home, listen: { host: "127.0.0.1", port: 4790 } }, openHubDb(home), { now: () => 1_792_000_000_000 });
  const vault = new Vault(hub);
  await vault.load();
  expect(vault.problem).toBeUndefined();
  code = recoveryCode(vault.keys.active().key);
  hub.db.conn.close();
});
afterAll(() => tmp.done());

const kept = () => JSON.parse(readFileSync(join(keyDir(home), "root.key"), "utf8")) as { mode: string };

/** What the screen showed, the command's exit code, and the terminal's settings before and after it. */
type Shown = { screen: string; code: number; before: string; after: string };

/**
 * Runs `fleetd vault <args>` in a shell at a pseudo-terminal. `steps` are what the screen must show, each followed by
 * the keys typed once it does. The shell prints `stty -g` before and after: the terminal's settings, whole.
 */
async function atTerminal(args: string[], steps: [shows: string, keys: string][]): Promise<Shown> {
  let screen = "";
  const decoder = new TextDecoder();
  const proc = Bun.spawn(["/bin/sh", "-c", 'echo "before=$(stty -g)"; "$@"; echo "code=$?"; echo "after=$(stty -g)"', "sh", process.execPath, MAIN, "vault", ...args, "--home", home], {
    env: { ...process.env, FLEETD_HOME: home, NO_COLOR: "1", TERM: "dumb" },
    terminal: { cols: 200, rows: 40, data: (_t, data) => void (screen += decoder.decode(data, { stream: true })) },
  });
  const until = Date.now() + 60_000;
  const shows = async (text: string, from: number) => {
    while (!screen.includes(text, from)) {
      if (Date.now() > until || proc.exitCode !== null) throw new Error(`the screen never showed ${JSON.stringify(text)}: ${JSON.stringify(screen)}`);
      await Bun.sleep(20);
    }
    return screen.indexOf(text, from) + text.length;
  };
  let from = 0;
  for (const [text, keys] of steps) {
    from = await shows(text, from);
    // The keys go in the moment the prompt shows, as a paste does: the terminal has stopped echoing by then.
    proc.terminal!.write(keys);
  }
  await shows("after=", from);
  await proc.exited;
  proc.terminal!.close();
  const line = (name: string) => new RegExp(`^${name}=(.*?)\\r?$`, "m").exec(screen)?.[1] ?? "";
  return { screen, code: Number(line("code")), before: line("before"), after: line("after") };
}

/** The command with `stdin` as a pipe: no terminal anywhere. */
function piped(args: string[], stdin: string) {
  const run = Bun.spawnSync([process.execPath, MAIN, "vault", ...args, "--home", home], { stdin: new TextEncoder().encode(stdin), env: { ...process.env, FLEETD_HOME: home } });
  return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
}

/** The terminal is as it was, echo and line editing included, and nothing of `typed` was on the screen. */
function unchanged(shown: Shown, ...typed: string[]) {
  expect(shown.before).not.toBe("");
  expect(shown.after).toBe(shown.before);
  for (const text of typed) expect(shown.screen).not.toContain(text);
}

test("a new passphrase typed twice never shows, and the terminal is as it was after Enter", async () => {
  const shown = await atTerminal(["key", "--store", "passphrase"], [
    ["New passphrase (12 characters or more): ", `${PASS}\r`],
    ["Again: ", `${PASS}\r`],
  ]);
  expect(shown.screen).toContain("The vault key is now kept in a passphrase-locked file.");
  expect(shown.code).toBe(0);
  unchanged(shown, PASS, PASS.slice(0, 7));
  expect(kept().mode).toBe("passphrase");

  // Two that differ change nothing, and show neither. A key taken back with backspace was never typed.
  const differ = await atTerminal(["key", "--store", "passphrase"], [
    ["Vault passphrase: ", `${PASS}x\x7f\r`],
    ["New passphrase (12 characters or more): ", `${OTHER}\r`],
    ["Again: ", `${PASS}\r`],
  ]);
  expect(differ.screen).toContain("fleetd: the two passphrases differ");
  expect(differ.code).toBe(1);
  unchanged(differ, PASS, OTHER, OTHER.slice(0, 7));
});

test("the passphrase that opens the key never shows, a wrong one is refused, and the recovery code typed back never shows", async () => {
  const opened = await atTerminal(["recovery-code"], [["Vault passphrase: ", `${PASS}\r`]]);
  // The code is what this command is asked to show.
  expect(opened.screen).toContain(code);
  expect(opened.code).toBe(0);
  unchanged(opened, PASS);

  const wrong = await atTerminal(["recovery-code"], [["Vault passphrase: ", `${OTHER}\r`]]);
  expect(wrong.screen).toContain("fleetd: that passphrase doesn't open the vault key");
  expect(wrong.code).toBe(1);
  unchanged(wrong, OTHER, code);

  const back = await atTerminal(["restore-key"], [["Recovery code: ", `${code}\r`]]);
  // The code is the right one; the key in place is locked, so nothing is put over it.
  expect(back.screen).toContain("holds another key: move it aside or run with --force to replace it");
  expect(back.code).toBe(1);
  unchanged(back, code, code.slice(0, 9));
  expect(kept().mode).toBe("passphrase");
});

test("Ctrl-C and Ctrl-D at a prompt change nothing, say so, and leave the terminal as it was", async () => {
  const before = readFileSync(join(keyDir(home), "root.key"), "utf8");
  for (const [args, steps] of [
    [["key", "--store", "file"], [["Vault passphrase: ", `${PASS.slice(0, 9)}\x03`]]],
    [["key", "--store", "passphrase"], [["Vault passphrase: ", `${PASS}\r`], ["New passphrase (12 characters or more): ", `${OTHER}\r`], ["Again: ", "\x03"]]],
    [["restore-key"], [["Recovery code: ", `${code.slice(0, 9)}\x04`]]],
  ] as [string[], [string, string][]][]) {
    const shown = await atTerminal(args, steps);
    expect(shown.screen, args.join(" ")).toContain("fleetd: cancelled; nothing was changed");
    expect(shown.code, args.join(" ")).toBe(1);
    unchanged(shown, PASS.slice(0, 9), OTHER, code.slice(0, 9));
    expect(readFileSync(join(keyDir(home), "root.key"), "utf8")).toBe(before);
  }
});

test("from a pipe each is still stdin's next line, with no prompt", () => {
  expect(piped(["recovery-code"], `${PASS}\n`)).toMatchObject({ code: 0, out: expect.stringContaining(code), err: "" });
  expect(piped(["recovery-code"], `${OTHER}\n`)).toEqual({ code: 1, out: "", err: "fleetd: that passphrase doesn't open the vault key\n" });
  // A pipe that ends early is no passphrase, as before.
  expect(piped(["recovery-code"], "")).toEqual({ code: 1, out: "", err: "fleetd: that passphrase doesn't open the vault key\n" });
  expect(piped(["key", "--store", "passphrase"], `${PASS}\n${OTHER}\n${PASS}\n`)).toEqual({ code: 1, out: "", err: "fleetd: the two passphrases differ\n" });
  expect(piped(["key", "--store", "passphrase"], `${PASS}\r\n${OTHER}\r\n${OTHER}\r\n`)).toMatchObject({ code: 0, out: expect.stringContaining("in a passphrase-locked file"), err: "" });
  expect(piped(["key", "--store", "file"], `${OTHER}\n`)).toMatchObject({ code: 0, out: expect.stringContaining("The vault key is now kept in "), err: "" });
  expect(kept().mode).toBe("file");
  expect(piped(["restore-key"], `${code}\n`)).toEqual({ code: 0, out: "The vault key k1 is already in place.\n", err: "" });
  expect(piped(["restore-key"], "")).toEqual({ code: 1, out: "", err: "fleetd: that isn't a recovery code: check it and type it again\n" });
});

test("what goes in the moment the prompt shows is never on the screen", async () => {
  // Each run is a paste that arrives with the prompt; nothing of it may show in any of them.
  const marker = "PASTED-WITH-THE-PROMPT";
  for (let run = 0; run < 16; run++) {
    const shown = await atTerminal(["restore-key"], [["Recovery code: ", `${marker}\r`]]);
    expect(shown.screen, `run ${run}`).toContain("fleetd: that isn't a recovery code: check it and type it again");
    unchanged(shown, marker, marker.slice(0, 6));
  }
});

test("a passphrase is the same pasted at the terminal as piped: letters of several bytes whole, and a tab kept", async () => {
  // 72 bytes, more than one read of the terminal takes: a letter's bytes come in two reads. And one with a tab in it.
  for (const pass of ["正".repeat(24), "zebra quartz\twith a tab in it"]) {
    // Set from a pipe, it opens when pasted at the terminal.
    expect(piped(["key", "--store", "passphrase"], `${pass}\n${pass}\n`)).toMatchObject({ code: 0, err: "" });
    const opened = await atTerminal(["key", "--store", "file"], [["Vault passphrase: ", `${pass}\r`]]);
    expect(opened.screen).toContain("The vault key is now kept in ");
    expect(opened.code).toBe(0);
    unchanged(opened, pass, pass.slice(0, 4));
    expect(kept().mode).toBe("file");
    // Set at the terminal, it opens from a pipe.
    const set = await atTerminal(["key", "--store", "passphrase"], [
      ["New passphrase (12 characters or more): ", `${pass}\r`],
      ["Again: ", `${pass}\r`],
    ]);
    expect(set.code).toBe(0);
    unchanged(set, pass, pass.slice(0, 4));
    expect(kept().mode).toBe("passphrase");
    expect(piped(["key", "--store", "file"], `${pass}\n`)).toMatchObject({ code: 0, err: "" });
    expect(kept().mode).toBe("file");
  }
});
