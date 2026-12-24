// Moves the repository's Actions secrets into environments only main's jobs reach, and back
// (.github/workflows/environment-secrets.yml, started by hand on main). GitHub never shows a secret, so the only way
// to move one is a job that reads it and writes it again: this is that job's script. It needs only Node's own modules
// and the runner's `gh`, and prints names, never a value.
//
//   node environment-secrets.mjs copy       ACTION=check: says what is where and what a copy would do, writes nothing.
//                                           ACTION=move: writes each repository secret the environment lacks into it,
//                                           and hands the next jobs a keyed hash of what it wrote (`proofs`).
//   node environment-secrets.mjs prove      In a job of its own that names ENVIRONMENT: what GitHub now gives it under
//                                           each name hashes to the same. A secret that didn't arrive byte for byte
//                                           fails here, before anything is deleted.
//   node environment-secrets.mjs delete     Deletes each repository secret this same run wrote every copy of, once
//                                           the proof jobs read them back. A copy from an earlier run was never read
//                                           back against the repository's, so its name is left and named.
//   node environment-secrets.mjs copy-back  The undo: every secret of the main environment back to the repository.
//
// A job that names an environment gets the environment's value where both hold a name, so a name's value here is the
// repository's only while the environment has none of that name, or has a copy made after the repository's last
// change (`updated_at`). A copy older than that is neither overwritten nor trusted: the run stops and names it.
//
// Env: GH_TOKEN (the SETTINGS_TOKEN secret: a person's short-lived token with Secrets and Environments write on this
// repository), OWN_TOKEN (the workflow's, to read an environment's branch limit), GITHUB_REPOSITORY, SECRETS
// (`toJSON(secrets)`), MAIN_ENVIRONMENT (gets every secret), ALSO ({"<environment>": ["<NAME>", ...]}: environments
// that get those names as well), ENVIRONMENT_ONLY (names that never go back to the repository), ACTION, ENVIRONMENT
// (prove) and PROOFS (prove, delete).
import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import { pathToFileURL } from "node:url";

/** The secret this job's own token sits in: never copied, never deleted, never sent back. */
export const TOKEN_NAME = "SETTINGS_TOKEN";

/** The keyed hash two jobs compare: of the name and the value, so equal values under two names don't match. */
export function proof(key, name, value) {
  return createHmac("sha256", key).update(`${name}\0${value}`).digest("hex").slice(0, 32);
}

/**
 * The copy job's hashes as one line for the next jobs, written in two letters that no secret's value, and no line of
 * one, is made of alone: GitHub drops a job's output that holds a value. "" when no two letters do.
 */
export function handOver(proofs, values) {
  const held = values.flatMap((value) => [value, ...value.split("\n").map((line) => line.trim())]).filter(Boolean);
  const letters = [..."abcdefghijklmnopqrstuvwxyz"];
  for (const zero of letters) {
    for (const one of letters) {
      if (zero === one || held.some((part) => [...part].every((letter) => letter === zero || letter === one))) continue;
      const bits = [...Buffer.from(JSON.stringify(proofs))].map((byte) => byte.toString(2).padStart(8, "0")).join("");
      return zero + one + bits.replaceAll("0", zero).replaceAll("1", one);
    }
  }
  return "";
}

/** What handOver wrote, read again: undefined when the line isn't that. */
export function takeOver(line) {
  const one = line[1];
  const bytes = (line.slice(2).match(/.{8}/gu) ?? []).map((byte) => Number.parseInt([...byte].map((letter) => (letter === one ? 1 : 0)).join(""), 2));
  try {
    const proofs = JSON.parse(Buffer.from(bytes).toString());
    return proofs && typeof proofs === "object" ? proofs : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What a copy does with each name in each environment: "copy" (the environment has none), "copied" (it has one made
 * after the repository's last change) or "stale" (it has one from before that change).
 */
export function plan(repository, environments, targets) {
  const rows = [];
  for (const [environment, names] of Object.entries(targets)) {
    const held = environments[environment] ?? {};
    for (const name of names ?? Object.keys(repository)) {
      if (name === TOKEN_NAME || !(name in repository)) continue;
      const state = !(name in held) ? "copy" : Date.parse(held[name]) >= Date.parse(repository[name]) ? "copied" : "stale";
      rows.push({ environment, name, state });
    }
  }
  return rows;
}

/** Whether an environment takes jobs from main and no other branch. */
export function mainOnly(environment, policies) {
  const policy = environment?.deployment_branch_policy;
  if (!policy || policy.custom_branch_policies !== true || policy.protected_branches !== false) return false;
  const list = policies?.branch_policies ?? [];
  return list.length === 1 && list[0].name === "main" && (list[0].type ?? "branch") === "branch";
}

function main() {
  const { GH_TOKEN = "", OWN_TOKEN = "", GITHUB_REPOSITORY: repo, MAIN_ENVIRONMENT: mainEnvironment } = process.env;
  const action = process.env.ACTION || "check";
  const secrets = Object.fromEntries(Object.entries(JSON.parse(process.env.SECRETS || "{}")).map(([name, value]) => [name.toUpperCase(), String(value)]));
  const also = JSON.parse(process.env.ALSO || "{}");
  const environmentOnly = new Set([TOKEN_NAME, ...(process.env.ENVIRONMENT_ONLY || "").split(/\s+/u).filter(Boolean)]);
  const targets = { [mainEnvironment]: undefined, ...also };

  // Nothing this script prints may hold a value: every line goes through here.
  const values = [...new Set([GH_TOKEN, OWN_TOKEN, ...Object.values(secrets)])].filter((v) => v.length > 0).sort((a, b) => b.length - a.length);
  const clean = (text) => values.reduce((out, value) => out.split(value).join("***"), String(text));
  const say = (text) => console.log(clean(text));
  const summary = (text) => {
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${clean(text)}\n`);
  };
  const fail = (text) => {
    say(`::error::${text}`);
    summary(`**Stopped:** ${text}`);
    process.exit(1);
  };
  const gh = (args, token = GH_TOKEN) => {
    const run = spawnSync("gh", args, { env: { ...process.env, GH_TOKEN: token, SECRETS: "" }, encoding: "utf8", maxBuffer: 64 << 20 });
    return { ok: run.status === 0, out: run.stdout ?? "", err: (run.stderr ?? "").trim() || `exit ${run.status}` };
  };
  /** name -> updated_at of the secrets at an API path. A list GitHub refuses stops the run. */
  const names = (path, what) => {
    const run = gh(["api", "--paginate", path, "--jq", ".secrets[] | [.name, .updated_at] | @tsv"]);
    if (!run.ok) fail(`Couldn't list ${what} (${run.err}): does it exist, and does ${TOKEN_NAME} still hold with Secrets and Environments write on ${repo}? Nothing was changed.`);
    return Object.fromEntries(run.out.split("\n").filter(Boolean).map((line) => line.split("\t")));
  };

  if (!repo || !mainEnvironment) fail("GITHUB_REPOSITORY and MAIN_ENVIRONMENT must be set.");
  if (!GH_TOKEN) fail(`This job's environment has no ${TOKEN_NAME} secret (a person's short-lived token with Secrets and Environments write on ${repo}). Nothing was read or changed.`);

  const command = process.argv[2];
  if (command === "prove") {
    const environment = process.env.ENVIRONMENT;
    const proofs = takeOver(process.env.PROOFS || "");
    if (!proofs) fail(`The copy job's hashes didn't arrive (GitHub drops a job's output that holds a secret's value). Nothing is deleted. The copies this run wrote were not read back: delete them from ${environment} (the copy job's log names them) and start again.`);
    const expected = proofs[environment] ?? {};
    const wrong = Object.entries(expected).filter(([name, hash]) => !secrets[name] || proof(GH_TOKEN, name, secrets[name]) !== hash).map(([name]) => name);
    if (wrong.length > 0) {
      fail(`${environment}: ${wrong.join(", ")} didn't arrive as written (or ${TOKEN_NAME} isn't the same token in ${environment} as in ${mainEnvironment}). Nothing is deleted. Delete the environment's copy of each and start the run again.`);
    }
    say(`${environment}: ${Object.keys(expected).length} copied in this run, each read back equal`);
    summary(`- \`${environment}\`: ${Object.keys(expected).length} copied in this run, each read back equal`);
    return;
  }

  const repository = names(`repos/${repo}/actions/secrets`, "the repository's secrets");
  const environments = {};
  for (const environment of Object.keys(targets)) {
    environments[environment] = names(`repos/${repo}/environments/${environment}/secrets`, `the secrets of the environment ${environment}`);
  }

  if (command === "copy-back") {
    const back = Object.keys(environments[mainEnvironment]).filter((name) => !environmentOnly.has(name)).sort();
    for (const name of back) {
      if (!secrets[name]) fail(`GitHub gave this job no value for ${name}: not sent back. Sent back so far: the names above.`);
      const run = gh(["secret", "set", name, "--repo", repo, `--body=${secrets[name]}`]);
      if (!run.ok) fail(`Couldn't write ${name} to the repository's secrets: ${run.err}`);
      say(`${name}: ${mainEnvironment} -> repository`);
    }
    summary(`Copied back from \`${mainEnvironment}\` to the repository's secrets (${back.length}): ${back.join(", ") || "none"}`);
    return;
  }

  const rows = plan(repository, environments, targets);
  const stale = rows.filter((row) => row.state === "stale");

  if (command === "delete") {
    // Only a name this same run wrote every copy of: those the proof jobs, which this one waits for, have read back.
    // A copy from an earlier run is in place by its date alone, and nothing here can compare it with the repository's.
    const proofs = takeOver(process.env.PROOFS || "");
    if (!proofs) fail("The copy job's hashes didn't arrive. Nothing is deleted.");
    const proved = (row) => row.state === "copied" && proofs[row.environment]?.[row.name] !== undefined;
    const done = Object.keys(repository).filter((name) => name !== TOKEN_NAME && rows.some((row) => row.name === name) && rows.every((row) => row.name !== name || proved(row))).sort();
    for (const name of done) {
      const run = gh(["api", "-X", "DELETE", `repos/${repo}/actions/secrets/${name}`]);
      if (!run.ok) fail(`Couldn't delete the repository's ${name}: ${run.err}`);
      say(`${name}: deleted from the repository's secrets`);
    }
    const left = Object.keys(repository).filter((name) => !done.includes(name)).sort();
    summary(`Deleted from the repository's secrets (${done.length}): ${done.join(", ") || "none"}`);
    if (left.length > 0) fail(`Still among the repository's secrets, because this run didn't write and read back every copy: ${left.join(", ")}. For each, delete the environment's copy and start again; or, where the environment's is the one to keep, delete the repository's.`);
    return;
  }

  if (command !== "copy" || !["check", "move"].includes(action)) fail("usage: [ACTION=check|move] node environment-secrets.mjs copy|prove|delete|copy-back");

  // What is where, by name.
  const places = [...Object.keys(targets)];
  summary(`### ${repo}: ${action}\n\n| secret | repository | ${places.map((p) => `\`${p}\``).join(" | ")} |\n|---|---|${places.map(() => "---").join("|")}|`);
  const all = [...new Set([...Object.keys(repository), ...places.flatMap((p) => Object.keys(environments[p]))])].sort();
  for (const name of all) {
    const cells = places.map((p) => {
      const row = rows.find((r) => r.environment === p && r.name === name);
      if (row?.state === "copy") return action === "check" ? "to copy" : "copied now";
      if (row?.state === "stale") return "older than the repository's";
      return name in environments[p] ? "yes" : "";
    });
    summary(`| ${name} | ${name in repository ? "yes" : ""} | ${cells.join(" | ")} |`);
  }
  say(`repository: ${Object.keys(repository).length} secrets; ${places.map((p) => `${p}: ${Object.keys(environments[p]).length}`).join("; ")}`);

  const limits = {};
  for (const environment of places) {
    for (const token of [OWN_TOKEN, GH_TOKEN]) {
      if (!token) continue;
      const settings = gh(["api", `repos/${repo}/environments/${environment}`], token);
      const policies = gh(["api", `repos/${repo}/environments/${environment}/deployment-branch-policies`], token);
      if (!settings.ok || !policies.ok) continue;
      limits[environment] = mainOnly(JSON.parse(settings.out), JSON.parse(policies.out));
      break;
    }
    const limit = limits[environment];
    say(`${environment}: ${limit === true ? "main only" : limit === false ? "NOT limited to main" : "its branch limit couldn't be read"}`);
    summary(`- \`${environment}\`: ${limit === true ? "main only" : limit === false ? "**not limited to main**" : "its branch limit couldn't be read"}`);
  }
  const shared = gh(["api", "--paginate", `repos/${repo}/actions/organization-secrets`, "--jq", ".secrets[].name"]);
  const organization = shared.ok ? shared.out.split("\n").filter(Boolean) : [];
  if (organization.length > 0) {
    say(`::warning::Organization secrets this repository's jobs read from any branch (not moved by this job): ${organization.join(", ")}`);
    summary(`- Organization secrets readable from any branch here (not moved): ${organization.join(", ")}`);
  }

  const earlier = [...new Set(rows.filter((row) => row.state === "copied").map((row) => row.name))].sort();
  if (earlier.length > 0) {
    say(`::warning::A move leaves these among the repository's secrets, because an environment already holds a copy that this run can't read back against the repository's: ${earlier.join(", ")}. For each, delete the environment's copy first; or, where the environment's is the one to keep, delete the repository's.`);
    summary(`- Already in an environment, so a move leaves the repository's: ${earlier.join(", ")}`);
  }

  const problems = [];
  if (TOKEN_NAME in repository) problems.push(`${TOKEN_NAME} is among the repository's secrets, where every branch's jobs read it: delete it there (it belongs in the environments only).`);
  for (const environment of places) if (limits[environment] !== true) problems.push(`${environment} isn't limited to main (a custom branch limit with only \`main\`), or that couldn't be read.`);
  for (const row of stale) problems.push(`${row.environment} holds a ${row.name} from before the repository's was last changed: delete the environment's copy and start again.`);
  const todo = rows.filter((row) => row.state === "copy");
  for (const name of new Set(todo.map((row) => row.name))) if (!secrets[name]) problems.push(`GitHub gave this job no value for ${name}.`);

  if (action === "check") {
    for (const problem of problems) say(`::warning::${problem}`);
    summary(problems.length > 0 ? `\nBefore a copy:\n${problems.map((p) => `- ${p}`).join("\n")}` : `\nA copy would write ${todo.length}; nothing stands in its way.`);
    say(`check: a copy would write ${todo.length} (${rows.filter((row) => row.state === "copied").length} already copied); nothing was changed`);
    return;
  }
  if (problems.length > 0) fail(`Nothing was copied. ${problems.join(" ")}`);

  const proofs = {};
  for (const { environment, name } of todo) (proofs[environment] ??= {})[name] = proof(GH_TOKEN, name, secrets[name]);
  const line = handOver(proofs, values);
  if (!line) fail("Nothing was copied: the hashes can't be handed to the next job in letters that no secret's value is made of.");
  for (const { environment, name } of todo) {
    const run = gh(["secret", "set", name, "--repo", repo, "--env", environment, `--body=${secrets[name]}`]);
    if (!run.ok) fail(`Couldn't write ${name} to ${environment}: ${run.err}. Copied so far: the names above. Nothing was deleted.`);
    say(`${name}: repository -> ${environment}`);
  }
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `proofs=${line}\n`);
  say(todo.length > 0 ? `copied ${todo.length}; the next job reads each back` : "nothing to copy: every repository secret has its copies");
  summary(`\nCopied now: ${todo.length}. Already in place: ${rows.length - todo.length}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
