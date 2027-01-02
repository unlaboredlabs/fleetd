// Cases that a pull request and a direct change each go through.
import { expect } from "bun:test";
import { GithubError } from "../../src/github/index.ts";
import { GithubUnavailable } from "../../src/train/host.ts";
import { checkDirect, setup, trainCase } from "./landing_kit.ts";

setup();

for (const way of ["pr", "direct"] as const) {
  const base = "agent-base";
  for (const history of ["one direct change", "deleted branch", "only PRs"] as const) {
    trainCase(`${way} child moves to main after its parent lands (${history})`, async (w, start) => {
      if (history === "only PRs") {
        await w.write(base, { withdrawn: "old\n" });
        const old = await w.pr(base, "Withdrawn");
        await w.person(old, "withdraw");
        await w.until(async () => (await w.change(old)).state === "abandoned");
      }
      const tip = await w.write(base, { parent: "one\n" });
      const parent = await w[history === "only PRs" ? "pr" : "direct"](base, "Parent");
      await w.write("agent-child", { child: "two\n" }, tip);
      await w.until(async () => (await w.change(parent)).state === "merged");
      const child = await w[way]("agent-child", "Child", { base });
      if (history === "deleted branch") await w.host.git("update-ref", "-d", "refs/heads/" + base);
      await w.until(async () => (await w.change(child)).state === "merged");
      const c = await w.change(child);
      expect((await w.pull(child)).base.ref).toBe("main");
      expect(await w.host.git("rev-list", "--reverse", start + "..main")).toBe((await w.change(parent)).mergedSha + "\n" + c.mergedSha);
      expect(await w.host.git("diff", "--name-only", start, "main")).toBe("child\nparent");
      if (way === "direct") await checkDirect(w, c);
    });
  }

  // With direct history, reuse makes the parent ambiguous even if the child's own parent landed.
  for (const landed of [false, true]) trainCase(`${way} child stays held on a reused branch after its parent ${landed ? "landed with a lost reply" : "was withdrawn"}`, async (w, start) => {
    const original = await w.write(base, { original: "one\n" });
    const first = await w.direct(base, "Original");
    await w.write("agent-child", { child: "two\n" }, original);
    const reuse = () => w.write(base, { replacement: "three\n" }, start);
    let interrupted = false;
    if (landed) {
      w.onCall = async (at, server) => {
        if (at === "after advance" && server === "one") {
          // The write succeeded, but the reply was lost. By recovery even the writer ref has changed.
          await reuse();
          interrupted = true;
          w.die();
        }
      };
    } else await w.person(first, "withdraw");
    await w.until(async () => (await w.change(first)).state === (landed ? "merged" : "abandoned"));
    expect(interrupted).toBe(landed);
    if (!landed) await reuse();
    const second = await w.pr(base, "Replacement");
    if (landed) await w.person(second, "withdraw");
    await w.until(async () => (await w.change(second)).state === (landed ? "abandoned" : "merged"));
    const child = await w[way]("agent-child", "Child", { base });
    await w.pass(10 * 60_000);
    const record = await w.change(child);
    const parent = await w.change(landed ? first : second);
    expect(record.state).toBe("ready");
    expect((await w.pull(child)).base.ref).toBe(base);
    expect(record.lastError).toMatch(/held/i);
    expect(record.mergedSha).toBeUndefined();
    expect(await w.host.git("rev-list", start + "..main")).toBe(parent.mergedSha!);
    expect(await w.host.git("diff", "--name-only", start, "main")).toBe(landed ? "original" : "replacement");

    // The writer puts just the child's patch on main and changes its target explicitly.
    await w.write("agent-child", { child: "two\n" });
    await w.retarget(child, "main");
    await w.until(async () => (await w.change(child)).state === "merged");
    const updated = await w.change(child);
    expect(await w.host.git("rev-list", parent.mergedSha + "..main")).toBe(updated.mergedSha!);
    expect(await w.host.git("diff", "--name-only", parent.mergedSha!, "main")).toBe("child");
    if (way === "direct") await checkDirect(w, updated);
  });

  trainCase(`${way} sees an unrelated commit with the same contents before preparation`, async (w, start) => {
    const files = { a: "one\n" };
    const tip = await w.write("agent-a", files);
    const id = await w[way]("agent-a", "Add a");
    const outside = await w.write("main", files);
    expect(tip).not.toBe(outside);
    await w.pass(10 * 60_000);
    const c = await w.change(id);
    expect(await w.host.git("rev-list", start + "..main")).toBe(outside);
    expect(c.state).toBe("abandoned");
    expect(c.mergedSha).toBeUndefined();
    expect(c.lastError).toMatch(/already on main/i);
    if (way === "pr") expect(w.host.pulls.get(c.prNumber)?.closed).toBe(false);
    expect(w.told).toHaveLength(1);
    expect(w.told[0]).toMatch(/already on main/i);

    await w.write("agent-a", { b: "two\n" });
    const next = way === "pr" ? await w.enqueuePr(c.prNumber) : await w.direct("agent-a", "Add b");
    await w.until(async () => (await w.change(next)).state === "merged");
    const updated = await w.change(next);
    expect(updated.prNumber).toBe(c.prNumber);
    expect(await w.host.git("rev-list", outside + "..main")).toBe(updated.mergedSha!);
    expect(await w.host.git("show", "main:b")).toBe("two");
    if (way === "direct") await checkDirect(w, updated);
  });

  for (const permanent of [false, true]) {
    trainCase(`${way} preparation ${permanent ? "refusal goes to the writer" : "recovers after a transient failure"}`, async (w, start) => {
      await w.write("agent-a", { a: "one\n" });
      const id = await w[way]("agent-a", "Add a");
      // Losing three replies must not use up the three definite refusals that send a direct change back.
      let outages = 3;
      w.onCall = (at) => {
        if (at !== (way === "pr" ? "before rebase" : "before make")) return;
        if (permanent) throw new GithubError("refused", 403);
        if (outages > 0) {
          outages--;
          throw new GithubUnavailable("temporarily unavailable");
        }
      };
      await w.until(async () => ["needs_rebase", "merged"].includes((await w.change(id)).state), undefined, 60_000);
      const c = await w.change(id);
      if (permanent) {
        expect(c.state).toBe("needs_rebase");
        expect(c.lastError).toMatch(/refused/i);
        expect(w.told).toHaveLength(1);
        expect(await w.host.tip("main")).toBe(start);
      } else {
        expect(outages).toBe(0);
        expect(c.state).toBe("merged");
        expect(await w.host.git("rev-list", start + "..main")).toBe(c.mergedSha!);
        if (way === "direct") await checkDirect(w, c);
      }
    });
  }

  // A PR can still be labelled or closed on GitHub. A direct change cannot promise a stop
  // until the host has answered the outstanding write to main.
  for (const uncertain of [false, true]) for (const action of ["hold", "withdraw"] as const) {
    trainCase(`${way} ${action} after ${uncertain ? "a lost reply" : "a refused push"} to main`, async (w, start) => {
      await w.write("agent-a", { a: "one\n" });
      const id = await w[way]("agent-a", "Add a");
      let sent = false;
      w.onCall = (at) => {
        if (at !== (way === "direct" ? "before updateRefs" : "before merge")) return;
        sent = true;
        if (uncertain) throw new GithubUnavailable("lost reply");
        throw new GithubError("refused", 403);
      };
      await w.until(async () => sent);
      w.onCall = undefined;
      expect(await w.host.tip("main")).toBe(start);
      if (uncertain && way === "direct") {
        await expect(w.person(id, action)).rejects.toThrow(/confirmation|already have landed/i);
        await w.until(async () => (await w.change(id)).state === "merged");
        await checkDirect(w, await w.change(id));
        expect(await w.host.git("rev-list", start + "..main")).toBe((await w.change(id)).mergedSha!);
      } else {
        await w.person(id, action);
        await w.pass(5 * 60_000);
        expect(await w.host.tip("main")).toBe(start);
        expect((await w.change(id)).state).toBe(action === "hold" ? "ready" : "abandoned");
      }
    });
  }
}
