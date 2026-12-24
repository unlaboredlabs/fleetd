// Which jobs reach the keys that sign, publish and deploy (.github/workflows). The keys are secrets of environments
// that take jobs from main only (`release`; the site's deploy token also in `site-production` and `site-preview`), so
// a workflow file on any other branch, however it is started, gets none of them. That holds only while every job that
// reads a secret names such an environment, so these tests read every workflow and fail on a job that doesn't.
//
// A job that names a main-only environment on another branch fails rather than skips, so each also says in its own
// `if` that it runs on main, or names the environment only there (a branch's run of a build then goes on without the
// keys, as a fork's does). The site's preview is the one job that handles a pull request's files beside a key: it
// runs main's own workflow file and takes the built site as data (site-preview.yml). And the job that moves the
// secrets into the environments (environment-secrets.mjs) prints names, never a value, and deletes a repository
// secret only once its copy is read back equal.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const DIR = join(ROOT, ".github/workflows");
/** The environments whose settings take jobs from main only. */
const MAIN_ONLY = ["release", "site-production", "site-preview"];
const ON_MAIN = "github.ref == 'refs/heads/main'";

type Step = { id?: string; name?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown> };
type Job = { if?: string; uses?: string; secrets?: unknown; permissions?: unknown; environment?: string | { name?: string }; strategy?: { matrix?: Record<string, unknown> }; steps?: Step[] };
type Workflow = { on?: unknown; env?: unknown; permissions?: unknown; jobs?: Record<string, Job> };

const WORKFLOWS: [string, Workflow][] = readdirSync(DIR)
  .filter((name) => /\.ya?ml$/u.test(name))
  .sort()
  .map((name) => [name, Bun.YAML.parse(readFileSync(join(DIR, name), "utf8")) as Workflow]);

/** Every expression in a value: what stands in `${{ }}`, and an `if`, which may leave the braces out. */
function expressions(value: unknown, key = ""): string[] {
  if (typeof value === "string") return [...(key === "if" ? [value] : []), ...[...value.matchAll(/\$\{\{([\s\S]*?)\}\}/gu)].map((m) => m[1] ?? "")];
  if (Array.isArray(value)) return value.flatMap((v) => expressions(v, key));
  if (value !== null && typeof value === "object") return Object.entries(value).flatMap(([k, v]) => expressions(v, k));
  return [];
}

/** Whether an expression reads the `secrets` context, other than the workflow's own token (`steps.secrets` is a step). */
const readsSecret = (expr: string): boolean => /(?<![\w.-])secrets(?![\w-])/iu.test(expr.replace(/(?<![\w.-])secrets\.GITHUB_TOKEN\b/giu, ""));

/** The top-level `&&` parts of a condition, or none when it has a top-level `||` (then no part must hold). */
function conjuncts(condition: string): string[] {
  const text = condition.trim().replace(/^\$\{\{([\s\S]*)\}\}$/u, "$1");
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "'") quoted = !quoted;
    if (quoted) continue;
    if (c === "(") depth++;
    if (c === ")") depth--;
    if (depth !== 0) continue;
    if (text.startsWith("||", i)) return [];
    if (text.startsWith("&&", i)) {
      parts.push(text.slice(from, i));
      from = i + 2;
    }
  }
  return [...parts, text.slice(from)].map((part) => part.trim().replace(/\s+/gu, " "));
}

/** What is wrong with a workflow's jobs, as lines; none when every key stays with main. */
function problems(file: string, workflow: Workflow): string[] {
  const out: string[] = [];
  const triggers = typeof workflow.on === "string" ? [workflow.on] : Array.isArray(workflow.on) ? workflow.on : Object.keys(workflow.on ?? {});
  if (triggers.includes("pull_request_target")) out.push(`${file}: pull_request_target runs with this repository's secrets beside a pull request's files`);
  const shared = expressions(workflow.env).some(readsSecret);
  for (const [id, job] of Object.entries(workflow.jobs ?? {})) {
    const at = `${file}: ${id}`;
    if (workflow.permissions === undefined && job.permissions === undefined) out.push(`${at} leaves its token's permissions to the repository's default`);
    if (job.uses !== undefined) {
      // A called workflow's jobs name their own environment; the caller hands over nothing by name.
      if (job.secrets !== undefined && (job.secrets !== "inherit" || !job.uses.startsWith("./.github/workflows/"))) out.push(`${at} hands secrets to ${job.uses}`);
      if (expressions({ ...job, secrets: undefined }).some(readsSecret)) out.push(`${at} reads a secret for a called workflow`);
      continue;
    }
    const name = typeof job.environment === "string" ? job.environment : job.environment?.name;
    const reads = shared || expressions(job).some(readsSecret);
    if (name === undefined) {
      if (reads) out.push(`${at} reads a secret without naming a main-only environment`);
      continue;
    }
    // Only on main, else none: the job runs on a branch too, without the environment and so without its secrets.
    if (MAIN_ONLY.some((e) => name === `\${{ ${ON_MAIN} && '${e}' || '' }}`)) continue;
    const matrix = /^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/u.exec(name);
    const names = matrix ? job.strategy?.matrix?.[matrix[1]!] : [name];
    if (!Array.isArray(names) || names.length === 0 || !names.every((n) => MAIN_ONLY.includes(n as string))) {
      out.push(`${at} names the environment ${name}, which these tests don't know as main-only`);
      continue;
    }
    if (!conjuncts(job.if ?? "").includes(ON_MAIN)) out.push(`${at} names a main-only environment without \`${ON_MAIN}\` in its own if, so another branch's run fails there`);
  }
  return out;
}

const bad = (job: Job, workflow: Workflow = {}): string[] => problems("x.yml", { permissions: {}, ...workflow, jobs: { job } });

test("the workflows are read, and the jobs that sign and publish are among those that name `release`", () => {
  expect(WORKFLOWS.length).toBeGreaterThan(15);
  const release = WORKFLOWS.flatMap(([file, w]) => Object.entries(w.jobs ?? {}).filter(([, job]) => JSON.stringify(job.environment ?? "").includes("release")).map(([id]) => `${file}: ${id}`));
  for (const job of ["build-release.yml: publish", "build-release.yml: desktop-macos", "desktop-renderer.yml: publish", "web-bundle.yml: publish", "mobile-release.yml: update", "native-release.yml: publish", "rollout.yml: ticker", "staple.yml: staple", "cloud-pin.yml: dispatch"]) {
    expect(release).toContain(job);
  }
});

test("every job that reads a secret names a main-only environment, and says it runs on main", () => {
  expect(WORKFLOWS.flatMap(([file, workflow]) => problems(file, workflow))).toEqual([]);
});

test("the check sees a job that another branch's run could read a secret from", () => {
  const env = { KEY: "${{ secrets.UPDATES_PRIVATE_KEY_PEM }}" };
  const release = { name: "release", deployment: false };
  // As the jobs are written: fine.
  expect(bad({ if: `always() && ${ON_MAIN} && inputs.publish`, environment: release, steps: [{ run: "sign", env } as Step] })).toEqual([]);
  expect(bad({ environment: { name: `\${{ ${ON_MAIN} && 'release' || '' }}` }, steps: [{ run: "sign", env } as Step] })).toEqual([]);
  expect(bad({ steps: [{ run: "gh release view", env: { GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}" } } as Step, { id: "secrets", run: "true" }, { if: "steps.secrets.outputs.sign == 'true'", run: "true" } as Step] })).toEqual([]);
  expect(bad({ uses: "./.github/workflows/build-release.yml", secrets: "inherit" })).toEqual([]);
  // No environment: the repository's secret of that name, which every branch reads.
  expect(bad({ steps: [{ run: "sign", env } as Step] })).toHaveLength(1);
  expect(bad({ steps: [{ run: "sign", env: { ALL: "${{ toJSON(secrets) }}" } } as Step] })).toHaveLength(1);
  expect(bad({ steps: [{ if: "secrets.KEY != ''", run: "sign" } as Step] })).toHaveLength(1);
  expect(bad({ steps: [{ run: "sign", env: { KEY: "${{ secrets['KEY'] }}" } } as Step] })).toHaveLength(1);
  expect(bad({ steps: [{ run: "sign" }] }, { env })).toHaveLength(1);
  // An environment nobody limited to main.
  expect(bad({ if: ON_MAIN, environment: "staging", steps: [{ run: "sign", env } as Step] })).toHaveLength(1);
  expect(bad({ if: ON_MAIN, environment: { name: "${{ inputs.environment }}" }, steps: [{ run: "sign", env } as Step] })).toHaveLength(1);
  expect(bad({ if: ON_MAIN, environment: { name: "${{ matrix.environment }}" }, strategy: { matrix: { environment: ["release", "staging"] } }, steps: [{ run: "sign", env } as Step] })).toHaveLength(1);
  expect(bad({ environment: { name: "${{ github.ref == 'refs/heads/main' && 'release' || 'staging' }}" }, steps: [{ run: "sign", env } as Step] })).toHaveLength(1);
  // On main only in name: another branch's run fails at the environment, or an `||` lets it through.
  expect(bad({ environment: release, steps: [{ run: "sign", env } as Step] })).toHaveLength(1);
  expect(bad({ if: `${ON_MAIN} || github.event_name == 'workflow_dispatch'`, environment: release, steps: [{ run: "sign", env } as Step] })).toHaveLength(1);
  expect(bad({ if: `inputs.publish && (${ON_MAIN} || inputs.force)`, environment: release, steps: [{ run: "sign", env } as Step] })).toHaveLength(1);
  // Handed on by name, or to someone else's workflow.
  expect(bad({ uses: "./.github/workflows/build-release.yml", secrets: { KEY: "${{ secrets.KEY }}" } })).toHaveLength(1);
  expect(bad({ uses: "someone/else/.github/workflows/x.yml@v1", secrets: "inherit" })).toHaveLength(1);
  expect(problems("x.yml", { on: { pull_request_target: {} }, permissions: {}, jobs: {} })).toHaveLength(1);
  expect(problems("x.yml", { jobs: { job: { steps: [] } } })).toHaveLength(1);
});

test("a stable release starts by hand and runs on main: no pushed tag starts a job that publishes", () => {
  const pushed = WORKFLOWS.filter(([, w]) => typeof w.on === "object" && w.on !== null && (w.on as { push?: { tags?: unknown } }).push?.tags !== undefined).map(([file]) => file);
  expect(pushed).toEqual([]);
  const release = WORKFLOWS.find(([file]) => file === "release.yml")![1];
  expect(Object.keys(release.on as object)).toEqual(["workflow_dispatch"]);
  for (const job of Object.values(release.jobs!)) expect(conjuncts(job.if ?? "")).toContain(ON_MAIN);
});

// --- The site's preview: main's workflow, the pull request's built site as data ---

const PREVIEW = WORKFLOWS.find(([file]) => file === "site-preview.yml")![1];

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "fleetd-workflow-secrets-"));
  dirs.push(dir);
  return dir;
}

test("the preview runs main's own files: it starts from the site's run, checks out no pull request, and never fails main's CI", () => {
  expect(PREVIEW.on).toEqual({ workflow_run: { workflows: ["Cloudflare site"], types: ["completed"] } });
  const site = WORKFLOWS.find(([file]) => file === "site-cloudflare.yml")![1] as Workflow & { name: string };
  expect(site.name).toBe("Cloudflare site");
  const job = PREVIEW.jobs!.preview!;
  const when = conjuncts(job.if!);
  expect(when).toContain("github.event.workflow_run.event == 'pull_request'");
  // A fork's pull request builds the site too.
  expect(when).toContain("github.event.workflow_run.head_repository.full_name == github.repository");
  const steps = job.steps!;
  // Main's commit, never the run's head: the scripts and the Wrangler configuration beside the token are main's.
  for (const step of steps.filter((s) => s.uses?.startsWith("actions/checkout"))) expect(step.with?.ref).toBeUndefined();
  expect(steps.filter((s) => s.uses !== undefined && !s.uses.startsWith("actions/"))).toEqual([]);
  // Only the upload gets the token.
  const holders = steps.filter((s) => expressions(s).some(readsSecret)).map((s) => s.id);
  expect(holders).toEqual(["preview"]);
  // The train reads a workflow_run's jobs on main as main's CI: a failed step leaves a warning and a status on the
  // pull request, never a failed job.
  for (const step of steps.slice(0, -1)) expect((step as { "continue-on-error"?: boolean })["continue-on-error"]).toBe(true);
  expect(steps.at(-1)!.run).not.toMatch(/exit [1-9]/u);
  // The site's own workflow no longer deploys anything for a pull request.
  for (const [id, j] of Object.entries(site.jobs!)) if (j.environment !== undefined) expect([id, conjuncts(j.if ?? "")]).toEqual([id, expect.arrayContaining([ON_MAIN])]);
});

/** Runs the step that takes the built site out of a run's artifact, over a stand-in checkout of main. */
function place(artifact: (dir: string) => void): { status: number; out: string; site: string } {
  const dir = scratch();
  const site = join(dir, "work/site");
  mkdirSync(join(site, "cloudflare"), { recursive: true });
  mkdirSync(join(site, "dist"));
  writeFileSync(join(site, "cloudflare/preview.mjs"), "main's preview.mjs");
  writeFileSync(join(site, "cloudflare/wrangler.json"), "main's wrangler.json");
  writeFileSync(join(site, "cloudflare/worker.mjs"), "main's worker source");
  writeFileSync(join(site, "dist/stale.html"), "left from before");
  mkdirSync(join(dir, "temp/artifact"), { recursive: true });
  artifact(join(dir, "temp/artifact"));
  const run = PREVIEW.jobs!.preview!.steps!.find((s) => s.id === "place")!.run!;
  const proc = Bun.spawnSync(["bash", "-c", run], { cwd: join(dir, "work"), env: { PATH: process.env.PATH ?? "", RUNNER_TEMP: join(dir, "temp") }, stdout: "pipe", stderr: "pipe" });
  return { status: proc.exitCode, out: proc.stdout.toString() + proc.stderr.toString(), site };
}

function built(dir: string): void {
  mkdirSync(join(dir, "dist/docs"), { recursive: true });
  mkdirSync(join(dir, "cloudflare"));
  writeFileSync(join(dir, "dist/index.html"), "the pull request's page");
  writeFileSync(join(dir, "dist/docs/index.html"), "the pull request's docs");
  writeFileSync(join(dir, "cloudflare/worker.mjs"), "the pull request's bundled worker");
}

test("the preview takes only dist/ and the bundled worker from the artifact, never a script or a configuration", () => {
  const taken = place((dir) => {
    built(dir);
    // What a pull request might add to its artifact to run beside the token.
    writeFileSync(join(dir, "cloudflare/preview.mjs"), "theirs");
    writeFileSync(join(dir, "cloudflare/wrangler.json"), "theirs");
    writeFileSync(join(dir, "package.json"), "theirs");
    mkdirSync(join(dir, "cloudflare/node_modules/wrangler"), { recursive: true });
    writeFileSync(join(dir, "cloudflare/node_modules/wrangler/index.js"), "theirs");
  });
  expect([taken.status, taken.out]).toEqual([0, ""]);
  expect(readFileSync(join(taken.site, "cloudflare/preview.mjs"), "utf8")).toBe("main's preview.mjs");
  expect(readFileSync(join(taken.site, "cloudflare/wrangler.json"), "utf8")).toBe("main's wrangler.json");
  expect(readFileSync(join(taken.site, "cloudflare/worker.mjs"), "utf8")).toBe("the pull request's bundled worker");
  expect(readFileSync(join(taken.site, "dist/docs/index.html"), "utf8")).toBe("the pull request's docs");
  expect(existsSync(join(taken.site, "dist/stale.html"))).toBe(false);
  expect(existsSync(join(taken.site, "cloudflare/node_modules"))).toBe(false);
  expect(existsSync(join(taken.site, "../package.json"))).toBe(false);
});

test("an artifact with a link in it, or without a built site, is refused whole and main's files stay", () => {
  const refused = [
    place((dir) => (built(dir), symlinkSync("/etc/hostname", join(dir, "dist/link.html")))),
    place((dir) => (built(dir), rmSync(join(dir, "cloudflare/worker.mjs")), symlinkSync("../dist/index.html", join(dir, "cloudflare/worker.mjs")))),
    place((dir) => (built(dir), rmSync(join(dir, "dist"), { recursive: true }), symlinkSync("/etc", join(dir, "dist")))),
    place((dir) => (built(dir), rmSync(join(dir, "dist"), { recursive: true }))),
    place((dir) => (built(dir), rmSync(join(dir, "cloudflare/worker.mjs")))),
  ];
  for (const r of refused) {
    expect(r.status).toBe(1);
    expect(r.out).toContain("::error::");
    expect(readFileSync(join(r.site, "cloudflare/worker.mjs"), "utf8")).toBe("main's worker source");
    expect(existsSync(join(r.site, "dist/stale.html"))).toBe(true);
  }
});

// --- Moving the secrets into the environments (environment-secrets.mjs), against a stand-in `gh` ---

const SCRIPT = join(ROOT, ".github/release/environment-secrets.mjs");
const TOKEN = "github_pat_the-one-day-token";
const SITE = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"];
const ALSO = JSON.stringify({ "site-production": SITE, "site-preview": SITE });
/** A key that ends in a newline, one that doesn't, and short ones a plain hash would give away. */
const VALUES: Record<string, string> = {
  UPDATES_PRIVATE_KEY_PEM: "-----BEGIN PRIVATE KEY-----\nMIIEvQ\n-----END PRIVATE KEY-----\n",
  ANDROID_KEYSTORE_BASE64: "/u3+7QAAAAIAAAABAAAAAQ==",
  MACOS_CERT_PASSWORD: "hunter2 --body=x",
  CLOUDFLARE_API_TOKEN: "cf-token-value",
  CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
};

type Held = Record<string, { value: string; at: number }>;
type State = { clock: number; repository: Held; environments: Record<string, Held>; limits: Record<string, string[] | null>; calls: string[]; refuse?: string };

/** A `gh` that keeps the secrets in a file: the lists, the writes and the deletes the script makes, nothing more. */
const GH = `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
const file = process.env.FAKE_GH_STATE;
const state = JSON.parse(readFileSync(file, "utf8"));
const args = process.argv.slice(2);
const save = () => writeFileSync(file, JSON.stringify(state));
const stamp = (at) => new Date(at * 1000).toISOString();
const list = (held) => Object.entries(held).map(([name, s]) => name + "\\t" + stamp(s.at)).join("\\n");
state.calls.push(args.map((a) => a.replace(/^--body=.*/su, "--body=<value>")).join(" "));
save();
if (state.refuse && args.join(" ").includes(state.refuse)) { console.error("gh: refused: " + args.join(" ")); process.exit(1); }
if (process.env.GH_TOKEN !== ${JSON.stringify(TOKEN)} && process.env.GH_TOKEN !== "the-workflow-token") { console.error("gh: Bad credentials (HTTP 401)"); process.exit(1); }
const path = args.find((a) => a.startsWith("repos/")) ?? "";
let m;
if (args[0] === "secret" && args[1] === "set") {
  const env = args.includes("--env") ? args[args.indexOf("--env") + 1] : undefined;
  const value = args.find((a) => a.startsWith("--body=")).slice("--body=".length);
  const held = env === undefined ? state.repository : state.environments[env];
  if (!held) { console.error("gh: Not Found (HTTP 404)"); process.exit(1); }
  held[args[2]] = { value, at: ++state.clock };
  save();
} else if (args.includes("DELETE") && (m = /^repos\\/o\\/r\\/actions\\/secrets\\/(\\w+)$/u.exec(path))) {
  delete state.repository[m[1]];
  save();
} else if (path === "repos/o/r/actions/secrets") console.log(list(state.repository));
else if (path === "repos/o/r/actions/organization-secrets") console.log("");
else if ((m = /^repos\\/o\\/r\\/environments\\/([\\w-]+)\\/secrets$/u.exec(path))) {
  if (!state.environments[m[1]]) { console.error("gh: Not Found (HTTP 404)"); process.exit(1); }
  console.log(list(state.environments[m[1]]));
} else if ((m = /^repos\\/o\\/r\\/environments\\/([\\w-]+)$/u.exec(path))) {
  console.log(JSON.stringify({ name: m[1], deployment_branch_policy: state.limits[m[1]] ? { protected_branches: false, custom_branch_policies: true } : null }));
} else if ((m = /^repos\\/o\\/r\\/environments\\/([\\w-]+)\\/deployment-branch-policies$/u.exec(path))) {
  console.log(JSON.stringify({ branch_policies: (state.limits[m[1]] ?? []).map((name) => ({ name, type: "branch" })) }));
} else { console.error("gh: unexpected " + args.join(" ")); process.exit(1); }
`;

/** A repository with its secrets, and the three environments, limited to main and holding only the token. */
function world(change: (state: State) => void = () => {}): { dir: string; read: () => State; run: (command: string, env?: Record<string, string>) => { status: number; out: string; summary: string; proofs: string } } {
  const dir = scratch();
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin/gh"), GH);
  chmodSync(join(dir, "bin/gh"), 0o755);
  const token = (): Held => ({ SETTINGS_TOKEN: { value: TOKEN, at: 2 } });
  const state: State = {
    clock: 10,
    repository: Object.fromEntries(Object.entries(VALUES).map(([name, value]) => [name, { value, at: 1 }])),
    environments: { release: token(), "site-production": token(), "site-preview": token() },
    limits: { release: ["main"], "site-production": ["main"], "site-preview": ["main"] },
    calls: [],
  };
  change(state);
  const file = join(dir, "state.json");
  writeFileSync(file, JSON.stringify(state));
  const read = (): State => JSON.parse(readFileSync(file, "utf8")) as State;
  const run = (command: string, env: Record<string, string> = {}) => {
    const now = read();
    // What GitHub gives a job that names the environment: the environment's value where both hold a name.
    const environment = env.ENVIRONMENT ?? "release";
    const secrets = { github_token: "the-workflow-token", ...Object.fromEntries(Object.entries({ ...now.repository, ...now.environments[environment] }).map(([name, s]) => [name, s.value])) };
    for (const name of ["out", "summary"]) writeFileSync(join(dir, name), "");
    const proc = Bun.spawnSync([process.execPath, SCRIPT, command], {
      env: {
        PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}`,
        FAKE_GH_STATE: file,
        GITHUB_REPOSITORY: "o/r",
        MAIN_ENVIRONMENT: "release",
        ALSO,
        GH_TOKEN: (secrets as Record<string, string>).SETTINGS_TOKEN ?? "",
        OWN_TOKEN: "the-workflow-token",
        SECRETS: JSON.stringify(secrets),
        GITHUB_OUTPUT: join(dir, "out"),
        GITHUB_STEP_SUMMARY: join(dir, "summary"),
        ...env,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = readFileSync(join(dir, "out"), "utf8");
    return { status: proc.exitCode, out: proc.stdout.toString() + proc.stderr.toString(), summary: readFileSync(join(dir, "summary"), "utf8"), proofs: /^proofs=(.*)$/mu.exec(output)?.[1] ?? "" };
  };
  return { dir, read, run };
}

type HandOver = { handOver: (proofs: unknown, values: string[]) => string; takeOver: (line: string) => unknown };
const script = async (): Promise<HandOver> => (await import(SCRIPT)) as HandOver;

const valuesOf = (held: Held): Record<string, string> => Object.fromEntries(Object.entries(held).map(([name, s]) => [name, s.value]));
/** Nothing a person or a log reader sees holds a value, the token's included. */
function expectNoValue(...texts: string[]): void {
  for (const text of texts) for (const value of [TOKEN, ...Object.values(VALUES)]) expect(text.includes(value)).toBe(false);
}

test("the delete job runs only once every proof job passed, and gets the hashes they read", () => {
  const workflow = WORKFLOWS.find(([file]) => file === "environment-secrets.yml")![1];
  const jobs = workflow.jobs as Record<string, Job & { needs?: unknown; steps: Step[] }>;
  expect([jobs.prove!.if, jobs.delete!.if, jobs.delete!.needs]).toEqual([`${ON_MAIN} && inputs.action == 'move'`, `${ON_MAIN} && inputs.action == 'move'`, ["copy", "prove"]]);
  expect(jobs.prove!.strategy!.matrix).toEqual({ environment: MAIN_ONLY });
  for (const id of ["prove", "delete"]) expect(jobs[id]!.steps.at(-1)!.env!.PROOFS).toBe("${{ needs.copy.outputs.proofs }}");
  expect((workflow.on as { workflow_dispatch: { inputs: { action: { options: string[] } } } }).workflow_dispatch.inputs.action.options).toEqual(["check", "move", "copy-back"]);
});

test("move: every repository secret arrives in its environments byte for byte, is read back, and only then deleted", async () => {
  const w = world();
  const copy = w.run("copy", { ACTION: "move" });
  expect([copy.status, copy.out.includes("::error::")]).toEqual([0, false]);
  let state = w.read();
  expect(valuesOf(state.environments.release!)).toEqual({ SETTINGS_TOKEN: TOKEN, ...VALUES });
  for (const site of ["site-production", "site-preview"]) {
    expect(valuesOf(state.environments[site]!)).toEqual({ SETTINGS_TOKEN: TOKEN, CLOUDFLARE_API_TOKEN: VALUES.CLOUDFLARE_API_TOKEN!, CLOUDFLARE_ACCOUNT_ID: VALUES.CLOUDFLARE_ACCOUNT_ID! });
  }
  // Nothing is deleted by the copy; the repository's copies stay until each is read back.
  expect(Object.keys(state.repository).sort()).toEqual(Object.keys(VALUES).sort());
  const texts = [copy.out, copy.summary, copy.proofs];
  for (const environment of ["release", "site-production", "site-preview"]) {
    const prove = w.run("prove", { ENVIRONMENT: environment, PROOFS: copy.proofs });
    expect([environment, prove.status]).toEqual([environment, 0]);
    texts.push(prove.out, prove.summary);
  }
  // Without the hashes of this run the delete job deletes nothing.
  expect(w.run("delete").status).toBe(1);
  expect(Object.keys(w.read().repository)).toHaveLength(5);
  const gone = w.run("delete", { PROOFS: copy.proofs });
  expect(gone.status).toBe(0);
  state = w.read();
  expect(state.repository).toEqual({});
  expect(valuesOf(state.environments.release!)).toEqual({ SETTINGS_TOKEN: TOKEN, ...VALUES });
  // Names, never a value; and the hashes handed to the next job are keyed, not the values' own.
  expectNoValue(...texts, gone.out, gone.summary, state.calls.join("\n"));
  for (const name of Object.keys(VALUES)) expect(copy.summary + gone.summary).toContain(name);
  const { takeOver } = await script();
  const hashes = takeOver(copy.proofs) as Record<string, Record<string, string>>;
  expect(Object.keys(hashes.release!).sort()).toEqual(Object.keys(VALUES).sort());
  expect(JSON.stringify(hashes)).not.toContain(new Bun.CryptoHasher("sha256").update(VALUES.MACOS_CERT_PASSWORD!).digest("hex").slice(0, 16));
  // They travel in two letters only, so no value can be part of the line.
  expect(new Set(copy.proofs).size).toBe(2);

  // A second start finds nothing to move, changes nothing and passes.
  const calls = w.read().calls.length;
  const again = w.run("copy", { ACTION: "move" });
  expect([again.status, takeOver(again.proofs)]).toEqual([0, {}]);
  expect(w.run("prove", { ENVIRONMENT: "release", PROOFS: again.proofs }).status).toBe(0);
  expect(w.run("delete", { PROOFS: again.proofs }).status).toBe(0);
  expect(w.read().calls.slice(calls).filter((c) => c.startsWith("secret set") || c.includes("DELETE"))).toEqual([]);
});

test("a copy that didn't arrive as written fails the proof, and nothing is deleted", () => {
  const w = world();
  const copy = w.run("copy", { ACTION: "move" });
  // As a write that trims the key's last newline would leave it.
  const state = w.read();
  state.environments.release!.UPDATES_PRIVATE_KEY_PEM!.value = VALUES.UPDATES_PRIVATE_KEY_PEM!.trimEnd();
  writeFileSync(join(w.dir, "state.json"), JSON.stringify(state));
  const prove = w.run("prove", { ENVIRONMENT: "release", PROOFS: copy.proofs });
  expect(prove.status).toBe(1);
  expect(prove.out).toContain("UPDATES_PRIVATE_KEY_PEM didn't arrive as written");
  expect(prove.out).not.toContain("ANDROID_KEYSTORE_BASE64,");
  expectNoValue(prove.out, prove.summary);
  // The hashes lost on the way (GitHub drops an output that holds a secret) prove nothing either.
  expect(w.run("prove", { ENVIRONMENT: "release", PROOFS: "" }).status).toBe(1);
  expect(w.run("delete", { PROOFS: "" }).status).toBe(1);
  expect(Object.keys(w.read().repository)).toHaveLength(Object.keys(VALUES).length);
});

test("check writes nothing, and says what a move would write", () => {
  const w = world();
  const check = w.run("copy", { ACTION: "check" });
  expect(check.status).toBe(0);
  expect(check.out).toContain("a copy would write 9");
  expect(check.proofs).toBe("");
  expect(w.read().calls.filter((c) => c.startsWith("secret set") || c.includes("DELETE"))).toEqual([]);
  // Only check and move start the copy job.
  expect(w.run("copy", { ACTION: "copy" }).status).toBe(1);
  expect(w.read().calls.filter((c) => c.startsWith("secret set") || c.includes("DELETE"))).toEqual([]);
});

test("a run that copied and stopped before the proof: the next move deletes none of those names, and says which", async () => {
  const { takeOver } = await script();
  const w = world();
  // The first run: its copy job wrote every copy, and no job read one back.
  expect(w.run("copy", { ACTION: "move" }).status).toBe(0);
  // The second: nothing left to write, so nothing it could read back against the repository's.
  let calls = w.read().calls.length;
  const second = w.run("copy", { ACTION: "move" });
  expect([second.status, takeOver(second.proofs)]).toEqual([0, {}]);
  expect(second.out).toContain("::warning::A move leaves these among the repository's secrets");
  for (const environment of ["release", "site-production", "site-preview"]) expect(w.run("prove", { ENVIRONMENT: environment, PROOFS: second.proofs }).status).toBe(0);
  const kept = w.run("delete", { PROOFS: second.proofs });
  expect(kept.status).toBe(1);
  for (const name of Object.keys(VALUES)) expect(kept.out).toContain(name);
  expect(kept.out).toContain("delete the environment's copy and start again");
  expect(Object.keys(w.read().repository).sort()).toEqual(Object.keys(VALUES).sort());
  expect(w.read().calls.slice(calls).filter((c) => c.startsWith("secret set") || c.includes("DELETE"))).toEqual([]);
  expectNoValue(second.out, second.summary, kept.out, kept.summary);

  // One name's copy taken out of the environment, as the message says: the next run writes, reads back and deletes
  // that one, and still leaves the others.
  let state = w.read();
  delete state.environments.release!.MACOS_CERT_PASSWORD;
  writeFileSync(join(w.dir, "state.json"), JSON.stringify(state));
  const third = w.run("copy", { ACTION: "move" });
  expect([third.status, takeOver(third.proofs)]).toEqual([0, { release: { MACOS_CERT_PASSWORD: expect.any(String) } }]);
  for (const environment of ["release", "site-production", "site-preview"]) expect(w.run("prove", { ENVIRONMENT: environment, PROOFS: third.proofs }).status).toBe(0);
  expect(w.run("delete", { PROOFS: third.proofs }).status).toBe(1);
  expect(Object.keys(w.read().repository).sort()).toEqual(Object.keys(VALUES).filter((name) => name !== "MACOS_CERT_PASSWORD").sort());

  // The others' copies taken out too: the run moves the rest and passes.
  state = w.read();
  for (const held of Object.values(state.environments)) for (const name of Object.keys(state.repository)) delete held[name];
  writeFileSync(join(w.dir, "state.json"), JSON.stringify(state));
  calls = w.read().calls.length;
  const last = w.run("copy", { ACTION: "move" });
  expect(last.status).toBe(0);
  for (const environment of ["release", "site-production", "site-preview"]) expect(w.run("prove", { ENVIRONMENT: environment, PROOFS: last.proofs }).status).toBe(0);
  expect(w.run("delete", { PROOFS: last.proofs }).status).toBe(0);
  expect(w.read().repository).toEqual({});
  expect(valuesOf(w.read().environments.release!)).toEqual({ SETTINGS_TOKEN: TOKEN, ...VALUES });
});

test("the hashes reach the next jobs in letters no secret's value, and no line of one, is made of", async () => {
  const { handOver, takeOver } = await script();
  const proofs = { release: { A_KEY: "0123456789abcdef", ANOTHER: "fedcba9876543210" } };
  // GitHub drops a job's output that holds a secret's value, or one line of a value of several.
  const values = ["a", "b", "abba", "bc", '{\n  "account": "x"\n}\n', "  c  \nd", "1", "release", "A_KEY"];
  const line = handOver(proofs, values);
  expect(takeOver(line)).toEqual(proofs);
  for (const part of values.flatMap((value) => [value, ...value.split("\n").map((l) => l.trim())]).filter(Boolean)) expect([part, line.includes(part)]).toEqual([part, false]);
  // As plain JSON it would hold three of them.
  expect(values.filter((value) => JSON.stringify(proofs).includes(value)).length).toBeGreaterThan(2);
  // No two letters left: the copy job stops before it writes anything.
  expect(handOver(proofs, [..."abcdefghijklmnopqrstuvwxyz"])).toBe("");
  for (const broken of ["", "{}", JSON.stringify(proofs), line.slice(0, 40)]) expect(takeOver(broken)).toBeUndefined();
  const w = world((state) => {
    for (const [i, letter] of [..."abcdefghijklmnopqrstuvwxyz"].entries()) state.repository[`LETTER_${i}`] = { value: letter, at: 1 };
  });
  const copy = w.run("copy", { ACTION: "move" });
  // (Its lines are all stars here: every letter is a value.)
  expect(copy.status).toBe(1);
  expect(w.read().calls.filter((c) => c.startsWith("secret set") || c.includes("DELETE"))).toEqual([]);
});

test("it stops before writing: an environment not limited to main, an older copy, the token in the wrong place, no token", async () => {
  const none = (await script()).handOver({}, []);
  const cases: [string, (state: State) => void, Record<string, string>][] = [
    ["site-preview isn't limited to main", (s) => void (s.limits["site-preview"] = null), {}],
    ["release isn't limited to main", (s) => void (s.limits.release = ["main", "release/*"]), {}],
    // The repository's was changed after the environment got its copy: which one is right can't be read from here.
    ["release holds a MACOS_CERT_PASSWORD from before", (s) => void ((s.environments.release!.MACOS_CERT_PASSWORD = { value: "an older password", at: 3 }), (s.repository.MACOS_CERT_PASSWORD!.at = 5)), {}],
    ["SETTINGS_TOKEN is among the repository's secrets", (s) => void (s.repository.SETTINGS_TOKEN = { value: TOKEN, at: 1 }), {}],
    ["no SETTINGS_TOKEN secret", () => {}, { GH_TOKEN: "" }],
    ["Couldn't list the secrets of the environment site-production", (s) => void delete s.environments["site-production"], {}],
  ];
  for (const [message, change, env] of cases) {
    const w = world(change);
    const copy = w.run("copy", { ACTION: "move", ...env });
    expect([message, copy.status]).toEqual([message, 1]);
    expect(copy.out).toContain(message);
    expect(w.read().calls.filter((c) => c.startsWith("secret set") || c.includes("DELETE"))).toEqual([]);
    expectNoValue(copy.out, copy.summary);
    // And the delete job leaves a name without its copies alone.
    if (env.GH_TOKEN === undefined && !message.startsWith("Couldn't")) {
      expect(w.run("delete", { PROOFS: none }).status).toBe(1);
      expect(Object.keys(w.read().repository).filter((name) => name !== "SETTINGS_TOKEN")).toHaveLength(5);
    }
  }
});

test("a write GitHub refuses stops the run without printing the value it was writing", () => {
  const w = world((s) => void (s.refuse = "secret set MACOS_CERT_PASSWORD"));
  const copy = w.run("copy", { ACTION: "move" });
  expect(copy.status).toBe(1);
  expect(copy.out).toContain("Couldn't write MACOS_CERT_PASSWORD to release");
  // The stand-in's error repeats its arguments, as a tool's might.
  expect(copy.out).toContain("--body=***");
  expectNoValue(copy.out, copy.summary);
  expect(copy.proofs).toBe("");
});

test("copy-back sends every secret of release to the repository again, but never the token or an environment's own", () => {
  const w = world((s) => {
    s.repository = {};
    s.environments.release = { ...s.environments.release, ...Object.fromEntries(Object.entries(VALUES).map(([name, value]) => [name, { value, at: 4 }])), HOSTS_DEPLOY_KEY: { value: "an environment's own key", at: 4 } };
  });
  const back = w.run("copy-back", { ENVIRONMENT_ONLY: "HOSTS_DEPLOY_KEY" });
  expect(back.status).toBe(0);
  expect(valuesOf(w.read().repository)).toEqual(VALUES);
  expectNoValue(back.out, back.summary);
  expect(back.out).not.toContain("an environment's own key");
});
