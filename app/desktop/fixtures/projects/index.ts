// F8: New bot and Machines. The shared fixtures get acme-only discovery (checkouts on the snapshot's machines,
// the snapshot's projects marked as added), the add/inspect/remove answers the sheet's states need, and the hub's own
// problem wording; the group adds a fixture per sheet state and one for the machine states.

import { Fixture } from "../kit/fixture.ts";
import { defineGroup } from "../kit/group.ts";
import { at } from "../kit/ids.ts";
import { asText, isObject, type JsonObject, type JsonValue } from "../kit/json.ts";
import { LONG_TITLE } from "../kit/text.ts";

const objects = (v: JsonValue | undefined): Array<JsonObject> => (Array.isArray(v) ? v.filter(isObject) : []);

const projectsOf = (f: Fixture) => objects(f.snapshot?.["projects"]);
const machinesOf = (f: Fixture) => objects(f.snapshot?.["machines"]);

const baseName = (path: string) => path.split("/").pop() ?? path;

const inspect = (repo: string | null, ci: boolean): JsonObject => ({
  ...(repo === null ? {} : { repo }),
  defaultBranch: "main",
  ci: ci ? { workflows: ["ci", "e2e"], requiredChecks: ["ci"] } : { workflows: [], requiredChecks: [] },
  merge: ci ? { protected: true, rulesets: ["main"], squashAllowed: true, requiredReviews: 1, strict: true } : { protected: false, rulesets: [], squashAllowed: true },
  leadNeeds: ci ? "CI runs on pull requests; the merge train waits for ci" : "no CI found: the merge train merges its PRs on their review alone until the repo has CI",
  notes: [],
});

/** Where a new project's folder goes on every machine (node/repos.rs projects_root). */
const PROJECTS_ROOT = "/home/dev/fleetd/projects";

/** A plain folder's inspect, as the hub words it (hub/projects/inspect.rs folder). */
const folderInspect: JsonObject = {
  ci: { workflows: [], requiredChecks: [] },
  merge: { protected: false, rulesets: [] },
  leadNeeds: "a plain folder with no git: its lead chats, remembers and uses screens here; agents that change code need a git repo",
  notes: [],
};

/** What project_discover finds: the snapshot's projects as added checkouts, a few more to add, and gh's list. */
const discover = (f: Fixture, extra: { longName?: string; offline?: string } = {}): JsonObject => {
  const machines = machinesOf(f);
  const projects = projectsOf(f);
  const out: Array<JsonObject> = machines.map((m) => {
    const id = asText(m["machineId"]);
    const root = "/home/dev/src";
    const added = projects
      .filter((p) => asText(p["machineId"]) === id)
      .map((p): JsonObject => {
        const path = asText(p["workspaceRoot"]);
        return { path, name: baseName(path), remote: `github.com/acme/${baseName(path)}`, repo: `acme/${baseName(path)}`, projectId: asText(p["projectId"]) };
      });
    const more: Array<JsonObject> =
      id === "devbox"
        ? [
            { path: `${root}/ledger-ui`, name: "ledger-ui", remote: "github.com/acme/ledger-ui", repo: "acme/ledger-ui" },
            { path: `${root}/pricing`, name: "pricing", remote: "github.com/acme/pricing", repo: "acme/pricing" },
            { path: "/home/dev/code/notes-cli", name: "notes-cli" },
            ...(extra.longName ? [{ path: `${root}/${extra.longName}`, name: extra.longName, remote: `github.com/acme/${extra.longName}`, repo: `acme/${extra.longName}` }] : []),
          ]
        : [{ path: `${root}/ci-images`, name: "ci-images", remote: "github.com/acme/ci-images", repo: "acme/ci-images" }];
    if (extra.offline === id) {
      return {
        machineId: id,
        online: false,
        repos: [],
        problem: { code: "machine_offline", message: `${id} is offline`, fix: `Start fleetd on ${id} (fleetd node run) or check its network, then try again` },
      };
    }
    return { machineId: id, online: true, cloneRoot: root, projectsRoot: PROJECTS_ROOT, repos: [...added, ...more] };
  });
  const checkout = (repo: string): Array<JsonObject> =>
    out.flatMap((m) =>
      objects(m["repos"])
        .filter((r) => r["repo"] === repo)
        .map((r): JsonObject => ({ machineId: asText(m["machineId"]), path: asText(r["path"]), ...(r["projectId"] === undefined ? {} : { projectId: r["projectId"] }) })),
    );
  const gh = (repo: string, description: string | null, priv: boolean): JsonObject => ({
    repo,
    url: `https://github.com/${repo}`,
    private: priv,
    ...(description === null ? {} : { description }),
    pushedAt: at(f.now, -3_600_000),
    checkouts: checkout(repo),
  });
  return {
    machines: out,
    github: {
      ghOn: "hub",
      owners: ["acme"],
      repos: [
        ...projects.map((p) => gh(`acme/${baseName(asText(p["workspaceRoot"]))}`, null, false)),
        gh("acme/ledger-ui", "Ledger front end", true),
        gh("acme/checkout-v2", "Checkout rewrite", true),
        gh("acme/brand-site", extra.longName ? LONG_TITLE : "Marketing site", false),
        gh("acme/edge-cache", "CDN worker", false),
      ],
    },
    best: machines.find((m) => m["status"] === "online" && asText(m["machineId"]) !== extra.offline)?.["machineId"] ?? "devbox",
  };
};

/** The adds the registry's open steps make: a folder (ready at once), a clone (starts), a clone into an existing folder. */
const addAnswers = (f: Fixture) => {
  f.drop("project_discover");
  f.answer("project_add", { path: "/home/dev/src/pricing" }, {
    machineId: "devbox",
    path: "/home/dev/src/pricing",
    projectId: "pricing",
    created: true,
    inspect: inspect("acme/pricing", false),
  });
  f.answer("project_add", { url: "acme/checkout-v2" }, { machineId: "devbox", path: "/home/dev/src/checkout-v2", created: true, addId: "add-1" });
  f.fail("project_add", { url: "acme/ledger-ui" }, {
    code: "invalid",
    message: "/home/dev/src/ledger-ui already exists on devbox",
    fix: "Add the existing checkout at /home/dev/src/ledger-ui on devbox instead, or clone into another folder",
  });
  f.answer("project_add", { url: "acme/ledger-ui", dryRun: true }, {
    machineId: "devbox",
    path: "/home/dev/src/ledger-ui",
    created: false,
    inspect: inspect("acme/ledger-ui", true),
    clone: { machineId: "devbox", path: "/home/dev/src/ledger-ui", exists: true, sameRemote: true },
  });
  f.answer("project_add", { url: "acme/ledger-ui", useExisting: true }, {
    machineId: "devbox",
    path: "/home/dev/src/ledger-ui",
    projectId: "ledger-ui",
    created: true,
    inspect: inspect("acme/ledger-ui", true),
  });
  // A new bot: made in a folder the machine makes for it, or refused because that folder holds files.
  const made = (id: string): JsonObject => ({ machineId: "devbox", path: `${PROJECTS_ROOT}/${id}`, projectId: id, created: true, inspect: folderInspect });
  f.answer("project_add", { create: true, title: "Field notes" }, made("field-notes"));
  f.answer("project_add", { create: true, title: "Checkout" }, made("checkout-bot"));
  f.fail("project_add", { create: true, title: "Old notes" }, {
    code: "invalid",
    message: `${PROJECTS_ROOT}/old-notes on devbox already holds files`,
    fix: "Give the bot another name, or add that folder to it as a repo",
  });
  // Its repos: a clone that starts, one whose folder already holds that repo, a folder that isn't a git checkout.
  f.answer("project_repo_add", { url: "acme/checkout-v2" }, { path: "/home/dev/src/checkout-v2", addId: "add-1" });
  f.fail("project_repo_add", { url: "acme/ledger-ui" }, {
    code: "invalid",
    reason: "same_repo_there",
    message: "devbox already has a copy of acme/ledger-ui at /home/dev/src/ledger-ui",
    fix: "Use the same copy, or make a separate one",
  });
  f.answer("project_repo_add", { url: "acme/ledger-ui", copy: true }, { path: "/home/dev/src/ledger-ui-2", addId: "add-2" });
  f.answer("project_repo_add", { url: "acme/ledger-ui", useExisting: true }, {
    path: "/home/dev/src/ledger-ui",
    repo: { name: "ledger-ui", path: "/home/dev/src/ledger-ui", repoId: "R9", checkout: { machineId: "devbox", projectId: "ledger-ui" }, repoKey: "github.com/acme/ledger-ui" },
  });
  f.fail("project_repo_add", { path: "/home/dev/code/notes-cli" }, {
    code: "invalid",
    message: "/home/dev/code/notes-cli on devbox is not a git repository",
    fix: "Give the repository's root directory, or run `git init` there first",
  });
  f.answer("project_remove", undefined, { ok: true });
};

/** The recorded checks predate the hub saying claude's login method in words (hub/doctor/checks.rs). */
const loginInWords = (f: Fixture) =>
  f.update("doctor_list", (out) =>
    isObject(out)
      ? {
          ...out,
          checks: objects(out["checks"]).map((c) =>
            typeof c["message"] === "string" ? { ...c, message: c["message"].replace(" (oauth_token);", " with a long-lived login token;") } : c,
          ),
        }
      : out,
  );

const typical = (f: Fixture) => {
  loginInWords(f);
  addAnswers(f);
  f.answer("project_discover", undefined, discover(f));
};

export default defineGroup({
  extend: {
    typical,
    "many-agents": typical,
    "long-text": (f) => {
      loginInWords(f);
      addAnswers(f);
      f.answer("project_discover", undefined, discover(f, { longName: "receipts-and-invoices-date-formatting-service-with-a-very-long-repository-name" }));
    },
    empty: (f) => {
      loginInWords(f);
      f.drop("project_discover");
      f.answer("project_discover", undefined, {
        machines: machinesOf(f).map((m) => ({ machineId: asText(m["machineId"]), online: true, cloneRoot: "/home/dev/src", repos: [] })),
        github: { owners: [], repos: [], problem: { code: "gh_unavailable", message: "gh isn't logged in on the workspace or any worker", fix: "Run gh auth login on the workspace, then reopen New bot" } },
        ...(machinesOf(f)[0] ? { best: asText(machinesOf(f)[0]?.["machineId"]) } : {}),
      });
    },
    "node-too-old": (f) => {
      loginInWords(f);
      f.drop("project_discover");
      const d = discover(f);
      const machines = objects(d["machines"]).map((m, i) =>
        i === 0
          ? m
          : {
              machineId: asText(m["machineId"]),
              online: true,
              repos: [],
              problem: { code: "node_too_old", message: `${asText(m["machineId"])}'s node is too old to find, inspect or clone repos`, fix: `Run fleetd update on ${asText(m["machineId"])}, then retry` },
            },
      );
      f.answer("project_discover", undefined, { ...d, machines });
    },
  },
  fixtures: (base) => [
    (() => {
      // A new bot's clone part way through, beside a repo whose folder already holds it. Calls are static, so the
      // clone's progress comes as timed events from launch. They must land after the QA step has made the bot, so the
      // harness doesn't wait for them before the step (settle 0); the step itself waits for the bar at 42%.
      const f = Fixture.from(base("typical"), "projects-cloning", "New bot: a clone receiving objects, 42% in");
      // Past every event the fixture already plays: the store drops an event older than the last it applied.
      const seqs = [f.snapshot?.["cursor"], ...f.events.map((e) => e["seq"])].filter((n): n is number => typeof n === "number");
      const cursor = Math.max(0, ...seqs, ...f.timeline.map((t) => (typeof t.payload["seq"] === "number" ? t.payload["seq"] : 0)));
      const progress = (n: number, phase: string, percent: number | null, detail: string | null): JsonObject => ({
        seq: cursor + n,
        at: f.now,
        type: "project.clone_progress",
        machineId: "devbox",
        summary: "cloning acme/checkout-v2",
        data: {
          addId: "add-1",
          repo: "acme/checkout-v2",
          path: "/home/dev/src/checkout-v2",
          phase,
          ...(percent === null ? {} : { percent }),
          ...(detail === null ? {} : { detail }),
        },
      });
      f.later(6_000, "event", progress(1, "starting", null, null));
      f.later(6_300, "event", progress(2, "receiving", 12, "1.20 MiB | 2.31 MiB/s"));
      f.later(6_600, "event", progress(3, "receiving", 42, "4.10 MiB | 2.31 MiB/s"));
      f.settleAt(0);
      return f;
    })(),
  ],
});
