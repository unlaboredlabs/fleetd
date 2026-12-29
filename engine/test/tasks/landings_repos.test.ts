import { expect, test } from "bun:test";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { repos } from "../../src/projects/store.ts";
import { lockScope } from "../../src/tasks/work/store.ts";
import { project } from "../harness.ts";
import { clock } from "../link/fixtures.ts";
import { setup, a, archive, asks, bot, db, heard, hosted, logged, installGitHub, onGitHub, one, onlyShop, pass, privately, push, recorded } from "./landings_kit.ts";

setup();

installGitHub();

/** Has the bot hold the project's folder as a repo it added. */
const holds = (machineId: string, name: string, folder: string) =>
  one.service.db.transaction(a.id, (tx) => repos.attach(tx, { machineId, projectId: name }, folder, { machineId, projectId: folder }));

test("a repo bots added whose base can't be read: each bot is told once what to do, not the folder, whose own lead takes no turn", async () => {
  const github = onGitHub(["web"]);
  const line = expect.stringContaining("fleetd's GitHub App doesn't reach the repo. Merges and pushes made outside fleetd stay unseen until it does: add the repo to the App's installation on GitHub.");
  try {
    const own = await hosted("added", "added");
    await hosted("added-two", "added");
    for (const name of ["holder", "holder-two", "holder-late"]) await project(db, a.id, RUNNER_ID, name);
    for (const name of ["holder", "holder-two"]) await holds(RUNNER_ID, name, "added");
    await holds(RUNNER_ID, "holder", "added-two");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    const hours = async (n: number) => {
      for (let i = 0; i < n; i++) {
        await github.scan(own);
        clock.at += 3_600_000;
      }
    };
    await hours(24);
    expect([await heard("holder"), await heard("holder-two"), await heard("added"), await heard("added-two")]).toEqual([[line], [line], [], []]);
    // One that adds it while it fails is told too, and it alone.
    await holds(RUNNER_ID, "holder-late", "added");
    await hours(24);
    expect([await heard("holder-late"), await heard("holder"), await heard("holder-two"), await heard("added")]).toEqual([[line], [line], [line], []]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a repo whose line went to its folder alone, from before its bots were told, is told to them, though GitHub limits fleetd all along", async () => {
  const github = onGitHub(["web", "limited-on"]);
  try {
    const own = await hosted("limited-on", "limited-on");
    await project(db, a.id, RUNNER_ID, "limited-holder");
    await holds(RUNNER_ID, "limited-holder", "limited-on");
    await db.admin`update work_projects set scan_failing = true, scan_why = 'rate_limited', scan_failed_ms = ${clock.at}, scan_told = null where team_id = ${a.id} and project_id = 'limited-on'`;
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    for (let i = 0; i < 3; i++) {
      clock.at += 2 * 3_600_000;
      await db.admin`update github_installations set read_ms = null, failed_ms = null, repos = '[]' where team_id = ${a.id}`;
      github.gh.failNext = Array.from({ length: 20 }, () => ({ status: 429, headers: { "retry-after": "3600" }, body: { message: "API rate limit exceeded" } }));
      await github.scan(own);
    }
    expect(await heard("limited-holder")).toEqual([expect.stringContaining("fleetd has spent the requests GitHub allows it for now")]);
    expect(await heard("limited-on")).toEqual([]);
  } finally {
    github.gh.failNext = [];
    github.gh.stop();
    await onlyShop();
  }
});

/** Why GitHub gives no base, as `onGitHub`'s state has it, by the scanner's kind of it; what a lead hears of it, and what one hears after a passing trouble that hides it. */
const FAILS: Record<string, { says: string; earlier?: string; down?: boolean; branch?: boolean; status?: number }> = {
  no_branch: { says: "the repo has no branch main now. Merges and pushes made outside fleetd stay unseen until it is back.", earlier: " When it was last checked, the repo had no branch main.", branch: false },
  refused: { says: "GitHub refused (403): Not now. Merges and pushes made outside fleetd stay unseen until it lets fleetd's GitHub App read the repo.", earlier: " When it was last checked, GitHub refused fleetd's GitHub App.", down: true, status: 403 },
  unanswered: { says: "GitHub doesn't answer fleetd. Merges and pushes made outside fleetd stay unseen until it does.", down: true, status: 503 },
  rate_limited: { says: "fleetd has spent the requests GitHub allows it for now. Merges and pushes made outside fleetd stay unseen until GitHub allows more.", down: true, status: 429 },
};
for (const first of Object.keys(FAILS)) {
  for (const later of Object.keys(FAILS)) for (const end of ["back to the first", "read again"]) {
    test(`a bot takes over a repo failing as ${first}, then as ${later}, then ${end}: each bot is told once per outage, of the reason it has then, and of one that lasts as it was`, async () => {
      const name = `${first}-${later}-${end.length}`.replaceAll("_", "-");
      const [was, is] = [FAILS[first]!, FAILS[later]!];
      const github = onGitHub(["web", name]);
      const fails = (kind?: string) => {
        const { down = false, branch = true, status = 0 } = FAILS[kind ?? ""] ?? {};
        Object.assign(github.state, { down, branch, failure: () => Response.json({ message: "Not now" }, { status, headers: status === 429 ? { "retry-after": "3600" } : {} }) });
      };
      const told = async () => ({ one: await heard(`${name}-one`), two: await heard(`${name}-two`) });
      const line = (kind: string, after = "") => `fleetd can't see what lands on main of github.com/acme/${name}: ${FAILS[kind]!.says}${after}`;
      try {
        const own = await hosted(name, name);
        await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
        for (const bot of ["one", "two"]) await project(db, a.id, RUNNER_ID, `${name}-${bot}`);
        await db.admin`update github_installations set read_ms = null, failed_ms = null, repos = '[]' where team_id = ${a.id}`;
        clock.at += 86_400_000;
        const hours = async (n: number) => {
          for (let i = 0; i < n; i++) {
            clock.at += 3_600_000;
            await github.scan(own);
          }
        };
        await holds(RUNNER_ID, `${name}-one`, name);
        await hours(1);
        fails(first);
        await hours(2);
        const holder = [line(first)];
        expect(await told()).toEqual({ one: holder, two: [] });
        await holds(RUNNER_ID, `${name}-two`, name);
        await archive(`${name}-one`, true, RUNNER_ID);
        fails(later);
        await hours(4);
        const taker = [line(later, is.earlier ? "" : was.earlier)];
        expect(await told()).toEqual({ one: holder, two: taker });
        if (end === "back to the first") {
          fails(first);
          await hours(5);
          // Another reason that lasts than the one told is an outage of its own.
          if (was.earlier && is.earlier && first !== later) taker.push(line(first));
          expect(await told()).toEqual({ one: holder, two: taker });
        }
        // Read once, and failing again: another outage.
        fails();
        await hours(1);
        expect(await told()).toEqual({ one: holder, two: taker });
        fails(first);
        await hours(3);
        expect(await told()).toEqual({ one: holder, two: [...taker, line(first)] });
      } finally {
        github.gh.stop();
        await onlyShop();
      }
    });
  }
}

test("GitHub down as a new bot is told of a branch that isn't there: the branch is still asked for once an hour", async () => {
  const github = onGitHub(["web", "gone-head"]);
  try {
    const own = await hosted("gone-head", "gone-head");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    await project(db, a.id, RUNNER_ID, "gone-holder");
    await holds(RUNNER_ID, "gone-holder", "gone-head");
    await db.admin`update github_installations set read_ms = null, failed_ms = null, repos = '[]' where team_id = ${a.id}`;
    github.state.branch = false;
    clock.at += 86_400_000;
    await db.admin`update work_projects set scan_failing = true, scan_why = 'no_branch', scan_failed_ms = ${clock.at - 3_600_000}, scan_told = null where team_id = ${a.id} and project_id = 'gone-head'`;
    github.state.down = true;
    await github.scan(own);
    github.state.down = false;
    github.gh.asked.length = 0;
    for (let i = 0; i < 59; i++) await github.scan(own);
    expect(github.gh.asked.filter((q) => q.path.includes("git/ref/heads"))).toHaveLength(1);
    expect(await heard("gone-holder")).toEqual([
      "fleetd can't see what lands on main of github.com/acme/gone-head: GitHub doesn't answer fleetd. Merges and pushes made outside fleetd stay unseen until it does. When it was last checked, the repo had no branch main.",
    ]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a bot takes over a repo whose branch is back, and GitHub's limit is spent right after it says so: that is the reason told, the branch only as it was", async () => {
  const github = onGitHub(["web", "back-head"]);
  try {
    const own = await hosted("back-head", "back-head");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    for (const name of ["back-one", "back-two"]) await project(db, a.id, RUNNER_ID, name);
    await holds(RUNNER_ID, "back-one", "back-head");
    await db.admin`update github_installations set read_ms = null, failed_ms = null, repos = '[]' where team_id = ${a.id}`;
    await github.scan(own);
    github.state.branch = false;
    await github.scan(own);
    await holds(RUNNER_ID, "back-two", "back-head");
    await archive("back-one", true, RUNNER_ID);
    github.state.branch = true;
    const sha = await push("The branch is back", "back.txt");
    const answers = github.gh.extra!;
    let compared = 0;
    github.gh.extra = async (request, url) => {
      if (!url.pathname.includes("/compare/") || !url.pathname.endsWith(sha)) return await answers(request, url);
      compared++;
      return Response.json({ message: "API rate limit exceeded" }, { status: 429, headers: { "retry-after": "3600" } });
    };
    clock.at += 3_600_000;
    await github.scan(own);
    expect(compared).toBe(1);
    expect(await heard("back-two")).toEqual([
      "fleetd can't see what lands on main of github.com/acme/back-head: fleetd has spent the requests GitHub allows it for now. Merges and pushes made outside fleetd stay unseen until GitHub allows more. When it was last checked, the repo had no branch main.",
    ]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a bot that takes over an archived bot's folder already failing is told why within the hour, and what lands is read as soon as it can be", async () => {
  const { root, scope: own } = await bot("no-login");
  privately.add(root);
  await pass();
  expect(await heard("no-login")).toEqual([expect.stringContaining("origin doesn't show the repo to git on devbox")]);
  await archive("no-login", true);
  await project(db, a.id, "devbox", "heir");
  await holds("devbox", "heir", "no-login");
  for (let i = 0; i < 3; i++) {
    clock.at += 3_600_000;
    await pass();
  }
  expect(await heard("heir")).toEqual([expect.stringContaining("origin doesn't show the repo to git on devbox")]);
  expect(await heard("no-login")).toHaveLength(1);
  // Back a minute after its last failed try: no hour to wait.
  privately.delete(root);
  const sha = await push("Pushed for the heir", "no-login.txt");
  clock.at += 60_000;
  await pass();
  expect(await recorded(own.repoKey)).toEqual([sha]);
  await onlyShop();
});

test("an archived bot's folder that another bot added as its repo is read for as long as a bot that holds it isn't archived", async () => {
  const { root, scope: own } = await bot("taken-over");
  await project(db, a.id, "devbox", "taker");
  await archive("taken-over", true);
  await holds("devbox", "taker", "taken-over");
  const first = await push("Pushed for the taker", "taken-over.txt");
  await pass();
  expect(await recorded(own.repoKey)).toEqual([first]);
  expect(await heard("taker")).toEqual([expect.stringContaining(first.slice(0, 7))]);

  await archive("taken-over", false);
  await archive("taker", true);
  asks.length = 0;
  await push("Pushed for nobody", "taken-over.txt");
  await pass();
  expect(asks.filter((ask) => ask.cwd === root && ask.git === "ls-remote")).toEqual([]);
  expect(await recorded(own.repoKey)).toEqual([first]);
  await onlyShop();
});

test("a repo on fleetd's own computers that fleetd's GitHub App doesn't reach: said once, and tried once an hour; so is that one on another host isn't read", async () => {
  const github = onGitHub(["web"]);
  try {
    const own = await hosted("apart", "apart");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    const lines = await logged(async () => {
      for (let i = 0; i < 5; i++) await github.scan(own);
    });
    expect(lines).toEqual(["landings: the base was not read project=apart: no_app"]);
    expect(await heard("apart")).toEqual(["fleetd can't see what lands on main of github.com/acme/apart: fleetd's GitHub App doesn't reach the repo. Merges and pushes made outside fleetd stay unseen until it does: add the repo to the App's installation on GitHub."]);
    clock.at += 3_600_000;
    expect(await logged(() => github.scan(own))).toHaveLength(1);
    expect(await heard("apart")).toHaveLength(1);

    for (const [name, host] of [["cafe-hosted", "git.cafe"], ["cursor-hosted", "origin.cursor.com"]] as const) {
      await hosted(name, name);
      const other = { repoKey: `${host}/acme/${name}`, base: "main" };
      await db.admin`update work_projects set repo_key = ${other.repoKey} where team_id = ${a.id} and project_id = ${name}`;
      await one.service.db.transaction(a.id, (tx) => lockScope(tx, other));
      const said = await logged(async () => {
        for (let i = 0; i < 5; i++) await github.scan(other);
      });
      expect(said).toEqual([`landings: the base was not read project=${name}: not_read`]);
      clock.at += 3_600_000;
      expect(await logged(() => github.scan(other))).toHaveLength(1);
      expect(await heard(name)).toEqual([`fleetd can't see what lands on main of ${other.repoKey}: fleetd reads the branch itself only on GitHub, or from a checkout on a computer of yours. Merges and pushes made outside fleetd stay unseen until a bot on a computer of yours works in the repo too.`]);
    }
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});
