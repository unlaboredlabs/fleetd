import { expect, test } from "bun:test";
import { gitcafe } from "../src/hosts/gitcafe.ts";
import { origin } from "../src/hosts/origin.ts";
import { mergesOf } from "../src/hub/project_lead/store.ts";
import { decodeInput, decodeOutput } from "../src/hub/api/decode.ts";
import { type PrPages, readDetail } from "../src/hub/prs/shapes.ts";
import { ensureOwn } from "../src/hub/repos/store.ts";
import { taskPrUrl } from "../src/hub/tasks/pr.ts";
import { trainArea } from "../src/hub/train/index.ts";
import { AT, key, kit, project } from "./work-kit.ts";

const person = key("operate", { human: true, person: { personId: "p-ada", name: "Ada" } });
const other = key("operate", { machines: ["elsewhere"] });
const projectRef = { machineId: "devbox", projectId: "shop" };
const unused = async () => { throw new Error("unexpected request"); };

for (const [id, repo, url] of [
  ["gitcafe", "git.cafe/acme/shop", "https://git.cafe/acme/shop/pull/7"],
  ["origin", "origin.cursor.com/acme/shop", "https://cursor.com/codebase/acme/shop/pull/7"],
] as const) {
  test(`${id} repo settings, PR page, links and files use the project's own host after checking access`, async () => {
    const k = kit();
    const db = k.hub.db.conn;
    project(k.hub, projectRef);
    db.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p-ada', 'Ada', 'admin', 0)");
    db.run("INSERT INTO work_projects (machine_id, project_id, repo_key, base, updated_ms) VALUES ('devbox', 'shop', ?, 'main', 0)", [repo]);
    const own = ensureOwn(db, projectRef)!;
    expect(own.repoKey).toBe(repo);
    const settings = { ...projectRef, repo: own.name };
    const saved = await k.ok(person, "project_settings_set", { ...settings, merges: "people" });
    expect(saved.next).toContain(id === "gitcafe" ? "be merged on GitCafe too." : "be merged on Origin too.");
    const got = await k.ok(person, "project_settings_get", { ...settings, machine: false });
    expect(got.settings.repo).toBe(own.name);
    expect(mergesOf(db, projectRef)).toBe("people");
    expect(await k.refused(other, "project_settings_get", settings)).toBe("forbidden");
    expect(await k.refused(other, "project_settings_set", { ...settings, merges: "fleetd" })).toBe("forbidden");

    const detail = readDetail({ number: 7, state: "OPEN", title: "Pricing", headRefOid: "a".repeat(40), changedFiles: 1, createdAt: AT, updatedAt: AT })!;
    const reads: string[] = [];
    const pages: PrPages = {
      async page(r, closed) { reads.push(r); return { value: { pulls: closed ? [] : [detail.pull] } }; },
      async detail(r) { reads.push(r); return { value: detail }; },
      async files(r) {
        reads.push(r);
        return { value: [{ filename: "price", status: "added", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+42" }] };
      },
    };
    const { train } = trainArea(k.hub);
    const client = Object.assign(id === "gitcafe" ? gitcafe(unused) : origin(unused), pages);
    train.connect(id, client);
    train.records.ensureTrain(repo, projectRef, 0);
    const pr = { repo, number: 7 };
    expect(await k.refused(other, "pr_list", { projectRef })).toBe("forbidden");
    for (const tool of ["pr_get", "pr_files", "pr_diff"]) {
      expect(await k.refused(other, tool, tool === "pr_diff" ? { ...pr, path: "price" } : pr)).toBe("forbidden");
    }
    expect(reads).toEqual([]);
    const list = await k.ok(person, "pr_list", { projectRef });
    expect(decodeOutput("pr_list", list)).toMatchObject({ prs: [{ ...pr, url }] });
    const answer = await k.ok(person, "pr_get", pr);
    expect(decodeOutput("pr_get", answer)).toMatchObject({ pr: { ...pr, url }, links: { pr: url } });
    for (const bad of [url.replace("https://", "https://unknown.example/"), url.replace("shop", ".."), url.replace("/7", "/0")]) {
      expect(() => decodeOutput("pr_get", { ...answer, links: { ...answer.links, pr: bad } })).toThrow();
    }
    expect((await k.ok(person, "pr_files", pr)).files[0].path).toBe("price");
    expect((await k.ok(person, "pr_diff", { ...pr, path: "price" })).total).toBeGreaterThan(0);
    expect(new Set(reads)).toEqual(new Set([repo]));

    Reflect.deleteProperty(client, "files");
    expect(await k.call(person, "pr_files", pr)).toMatchObject({ error: { error: { code: "failed", reason: "unsupported" } } });
  });
}

test("PR calls accept only known repo names and GitHub's branch setting stays GitHub-only", () => {
  for (const repo of ["unknown.example/acme/shop", "git.cafe/acme/..", "origin.cursor.com/-bad/shop", "git.cafe/acme/shop/extra"]) {
    expect(() => decodeInput("pr_get", { repo, number: 7 })).toThrow();
  }
  for (const repo of ["git.cafe/acme/shop", "origin.cursor.com/acme/shop"]) {
    expect(() => decodeInput("project_settings_set", { ...projectRef, upToDateOff: repo })).toThrow();
  }
  const input = { ...projectRef, upToDateOff: "acme/shop" };
  expect(decodeInput("project_settings_set", input)).toEqual(input);
});

test("a report's link to Origin's page is kept at the address the train stores", () => {
  const report = ["Opened https://cursor.com/origin/acme/shop/pull/7."];
  expect(taskPrUrl(new Error("not read"), "origin.cursor.com/acme/shop", report)).toBe("https://cursor.com/codebase/acme/shop/pull/7");
});
