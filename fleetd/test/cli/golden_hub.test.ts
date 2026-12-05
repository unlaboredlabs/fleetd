// The Bun CLI against the Rust one, case by case (test/cli/golden.ts says how): the cases against a running hub, one
// hub for them all, in order. A file of its own beside golden.test.ts's cases that need none, so the two run side by side.
import { afterAll, beforeAll, describe, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Case, CASE_MS, Fleet, golden, WEEK_AGO } from "./golden.ts";

/** Against a running hub. */
const ONLINE: Case[] = [
  { name: "project-list-empty", argv: ["project", "list"] },
  { name: "project-list-archived", argv: ["project", "list", "--archived", "--machine", "devbox"] },
  { name: "project-add-none", argv: ["project", "add"] },
  { name: "project-add-bad", argv: ["project", "add", "not a path"] },
  { name: "project-archive-none", argv: ["project", "archive"] },
  { name: "project-archive-noslash", argv: ["project", "archive", "devbox"] },
  { name: "project-archive-missing", argv: ["project", "archive", "devbox/nope"] },
  { name: "project-set-none", argv: ["project", "set"] },
  { name: "project-set-bad-max", argv: ["project", "set", "devbox/p", "--max-agents", "0"] },
  { name: "project-set-max-no-project", argv: ["project", "set", "--max-agents", "3"] },
  { name: "project-set-fleet-cap", argv: ["project", "set", "--fleet-cap", "12"] },
  { name: "project-profiles", argv: ["project", "profiles"] },
  { name: "project-profile-no-key", argv: ["project", "profile", "fast"] },
  { name: "project-stop-no-key", argv: ["project", "stop", "devbox/p"] },
  { name: "project-key-file-elsewhere", argv: ["project", "list", "--key-file", "k"] },
  { name: "project-new-relative-dest", argv: ["project", "add", "--new", "x", "--dest", "rel"] },
  { name: "project-repo-none", argv: ["project", "repo"] },
  { name: "project-repo-list-missing", argv: ["project", "repo", "list", "devbox/nope"] },
  { name: "machine-set-none", argv: ["machine", "set"] },
  { name: "machine-set-nothing", argv: ["machine", "set", "devbox"] },
  { name: "machine-set-bad-roles", argv: ["machine", "set", "devbox", "--roles", "agents,cats"] },
  { name: "machine-set-bad-sessions", argv: ["machine", "set", "devbox", "--max-sessions", "65"] },
  { name: "machine-set-unknown", argv: ["machine", "set", "devbox", "--max-agents", "4"] },
  { name: "time-fleet", argv: ["time", "--since", WEEK_AGO] },
  { name: "time-fleet-json", argv: ["time", "--json", "--since", `${WEEK_AGO}T00:00:00Z`] },
  { name: "time-order", argv: ["time", "W9", "--since", "2d"] },
  { name: "time-project-unknown", argv: ["time", "nope"] },
  { name: "init-step-address", argv: ["init", "--step", "address"] },
  { name: "init-step-people", argv: ["init", "--step", "people"] },
  { name: "init-step-machines", argv: ["init", "--step", "machines"] },
  { name: "init-step-mac", argv: ["init", "--step", "mac"] },
  { name: "push-relay-off", argv: ["push-relay", "set", "off"] },
  { name: "push-relay-default", argv: ["push-relay", "set", "https://push.fleetd.sh"] },
  { name: "push-relay-own-key", argv: ["push-relay", "set", "https://relay.devbox.example", "--relay-key-file", "bad.key"] },
  { name: "push-relay-key-missing", argv: ["push-relay", "set", "https://relay.devbox.example", "--relay-key-file", "nope.key"] },
  { name: "status", argv: ["status"] },
  { name: "status-json", argv: ["status", "--json"] },
  { name: "status-unknown", argv: ["status", "nope"] },
  { name: "usage", argv: ["usage"] },
  { name: "usage-json", argv: ["usage", "--json"] },
  { name: "usage-machine", argv: ["usage", "devbox"] },
  { name: "usage-resume", argv: ["usage", "resume", "devbox"] },
  { name: "metrics", argv: ["metrics", "--days", "7"] },
  { name: "metrics-json", argv: ["metrics", "--json"] },
  { name: "metrics-project-unknown", argv: ["metrics", "--project", "nope"] },
  { name: "doctor-arg", argv: ["doctor", "x"] },
];

/** Cases that need a human key in the scratch home's `human.key`. */
const KEYED: Case[] = [
  { name: "steers-order", argv: ["steers", "W1", "--key-file", "human.key"] },
  { name: "steer-task-missing", argv: ["steer", "T999", "hello", "--key-file", "human.key"] },
  { name: "steer-withdraw-missing", argv: ["steer", "withdraw", "S77", "--key-file", "human.key"] },
  { name: "chat-history-none", argv: ["chat", "history", "devbox/nope", "--key-file", "human.key"] },
  { name: "chat-send-none", argv: ["chat", "devbox/nope", "hello", "--key-file", "human.key"] },
  { name: "chat-bad-key", argv: ["chat", "history", "p", "--key-file", "bad.key"] },
  { name: "project-profile-new-missing", argv: ["project", "profile", "turbo", "--key-file", "human.key"] },
  { name: "project-profile-bad-effort", argv: ["project", "profile", "turbo", "--model", "m", "--effort", "lots", "--key-file", "human.key"] },
  { name: "project-stop-missing", argv: ["project", "stop", "devbox/nope", "--key-file", "human.key"] },
  { name: "work-list", argv: ["work", "--key-file", "../human.key"], cwd: "repo" },
  { name: "work-claim", argv: ["work", "claim", "the cart page", "--paths", "app/cart.ts", "--key-file", "../human.key"], cwd: "repo" },
  { name: "work-done-none", argv: ["work", "done", "--key-file", "../human.key"], cwd: "repo" },
  { name: "work-drop-missing", argv: ["work", "drop", "C99", "--key-file", "../human.key"], cwd: "repo" },
  { name: "time-remote", argv: ["time", "--hub", "HUBURL", "--key-file", "human.key"] },
  { name: "status-remote-bad-key", argv: ["status", "--hub", "HUBURL", "--key-file", "bad.key"] },
];

describe("against a hub", () => {
  let fleet: Fleet;
  beforeAll(async () => {
    fleet = new Fleet("online");
    await fleet.startHub();
    const made = await fleet.run(["hub", "key", "create", "--human", "--name", "golden", "--out", join(fleet.cwd, "human.key")]);
    if (made.code !== 0) throw new Error(made.stderr);
    writeFileSync(join(fleet.cwd, "bad.key"), "fld_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n");
    // A checkout for `fleetd work`: an origin remote, a branch and a change.
    const repo = join(fleet.cwd, "repo");
    for (const cmd of [["init", "-q", "-b", "main", repo], ["-C", repo, "remote", "add", "origin", "https://github.com/acme/shop.git"],
      ["-C", repo, "config", "user.email", "dev@example.com"], ["-C", repo, "checkout", "-q", "-b", "cart"]]) {
      Bun.spawnSync(["git", ...cmd]);
    }
    writeFileSync(join(repo, "cart.ts"), "export {};\n");
  }, CASE_MS);
  afterAll(async () => {
    await fleet?.stop();
  });
  for (const c of [...ONLINE, ...KEYED]) {
    test(c.name, async () => {
      const argv = c.argv.map((a) => (a === "HUBURL" ? fleet.hubUrl : a));
      golden(`hub-${c.name}`, fleet.normalize(await fleet.run(argv, c)));
    }, CASE_MS);
  }
});
