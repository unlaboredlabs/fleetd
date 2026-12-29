// Claude Code installed by the node at the first Claude session of a machine that joined without it (a workspace that
// connected Claude after the join): once, however many sessions wait, never a command for the person to copy.
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeAt, ensureClaude, installedClaude, type Installer } from "../../src/node/runner/claude_first.ts";
import { TESTED } from "../../src/node/runner/claude_pins.ts";

const home = () => mkdtempSync(join(tmpdir(), "claude-first-"));
const put = (path: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "#!/bin/sh\n");
  chmodSync(path, 0o755);
};

test("none: Anthropic's installer once at the tested version, for every session waiting on it", async () => {
  const h = home();
  const versions: string[] = [];
  const install: Installer = async (version) => {
    versions.push(version);
    await Bun.sleep(5);
    put(installedClaude(h));
    return { ok: true, said: "" };
  };
  const missing = join(h, "nowhere", "claude");
  expect(claudeAt(missing, h)).toBeUndefined();
  const got = await Promise.all([ensureClaude(missing, install, h), ensureClaude(missing, install, h)]);
  expect(got).toEqual([installedClaude(h), installedClaude(h)]);
  expect(versions).toEqual([TESTED]);
  expect(claudeAt(missing, h)).toBe(installedClaude(h));
});

test("an installer that fails says so in a person's words, and the next session tries again", async () => {
  const h = home();
  const missing = join(h, "nowhere", "claude");
  await expect(ensureClaude(missing, async () => ({ ok: false, said: "curl: (6) Could not resolve host" }), h)).rejects.toThrow(
    "Claude Code isn't installed on this machine and fleetd couldn't install it: curl: (6) Could not resolve host",
  );
  const install: Installer = async () => (put(installedClaude(h)), { ok: true, said: "" });
  expect(await ensureClaude(missing, install, h)).toBe(installedClaude(h));
});

/** A node with no Claude Code on its computer, in a process of its own: its answer to a sign-in from the app and to a
 * person's own, with `curl` standing in for Anthropic's download. */
async function signIns(curl: string | undefined) {
  const h = home();
  mkdirSync(join(h, "bin"));
  if (curl !== undefined) {
    put(join(h, "bin/curl"));
    writeFileSync(join(h, "bin/curl"), `#!/bin/sh\n${curl}\n`);
  }
  const src = join(import.meta.dir, "../../src/node");
  const code = `
    const { SessionService } = await import(${JSON.stringify(join(src, "sessions/index.ts"))});
    const { runNodeAction } = await import(${JSON.stringify(join(src, "actions/index.ts"))});
    const { Logins } = await import(${JSON.stringify(join(src, "runner/login.ts"))});
    const env = { HOME: ${JSON.stringify(h)}, PATH: process.env.PATH };
    const service = await SessionService.start({ home: ${JSON.stringify(join(h, "node"))}, claudeEnv: ${JSON.stringify(join(h, "claude.env"))}, baseEnv: env, claudeBin: "claude", fleetd: ["/bin/true"] });
    service.attach(() => {});
    const logins = new Logins();
    const app = await runNodeAction({ id: "1", action: "claude_login" }, { claude: { binary: () => service.claude(), env: () => env, logins, reprobe: () => service.reprobe() } });
    logins.end();
    const own = await service.handle({ id: "2", call: { op: "claude_signin", personId: "p_aaaaaaaa" } });
    console.log(JSON.stringify({ app, own: own.result }));
    process.exit(0);`;
  const run = Bun.spawn([process.execPath, "-e", code], { env: { HOME: h, PATH: curl === undefined ? join(h, "bin") : `${join(h, "bin")}:/usr/bin:/bin` }, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  try {
    return JSON.parse(out.trim().split("\n").at(-1)!) as { app: { ok: boolean; message: string; login_url?: string }; own: { ok?: { loginUrl?: string }; err?: { message: string } } };
  } catch {
    throw new Error(out + err);
  }
}

test("signing in to Claude installs Claude Code first where there is none, from the app and as a person's own", async () => {
  const page = "https://claude.ai/oauth/authorize?code=true&client_id=x&state=s";
  const { app, own } = await signIns(`cat <<'INSTALLER'
mkdir -p "$HOME/.local/bin"
printf '#!/bin/sh\necho "Open ${page}"\nsleep 20\n' > "$HOME/.local/bin/claude"
chmod +x "$HOME/.local/bin/claude"
INSTALLER`);
  expect(app).toMatchObject({ ok: true, login_url: page });
  expect(own.ok).toMatchObject({ loginUrl: page });
}, 30_000);

test("a sign-in where Claude Code can't be installed says why, and what to do", async () => {
  const { app, own } = await signIns("echo 'curl: (6) Could not resolve host: claude.ai' >&2; exit 6");
  const why =
    "Claude Code isn't installed on this machine and fleetd couldn't install it: curl: (6) Could not resolve host: claude.ai. Fix: check that this machine reaches https://claude.ai and has free disk space, then try again";
  expect(app).toMatchObject({ ok: false, message: why });
  expect(own.err?.message).toBe(why);
  // A web filter's page in the installer's place: bash repeats its one long line, and what to do still fits behind it.
  const page = await signIns(`echo '<html><style>${"p{color:red}".repeat(80)}</style></html>'`);
  expect(page.app.message).toStartWith("Claude Code isn't installed on this machine and fleetd couldn't install it: bash: ");
  expect(page.app.message).toEndWith(". Fix: check that this machine reaches https://claude.ai and has free disk space, then try again");
  const without = await signIns(undefined);
  const missing = "Claude Code isn't installed on this machine, and fleetd can't install it without curl and bash. Fix: install curl and bash there, then try again";
  expect(without.app).toMatchObject({ ok: false, message: missing });
  expect(without.own.err?.message).toBe(missing);
}, 30_000);
