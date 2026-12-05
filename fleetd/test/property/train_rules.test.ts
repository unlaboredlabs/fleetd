// The merge train's pure rules hold for any input: how a head's checks read (green only when every check finished
// green, a cancelled check never red while another runs), the newest run of each check, the checks the train waits
// on, the batch PR's member line, a PR's link, and who merges a PR. Quick: each property runs in milliseconds.
import { expect, test } from "bun:test";
import fc from "fast-check";
import type { CheckRun } from "../../src/hub/train/checks.ts";
import { latest } from "../../src/hub/train/github.ts";
import { decide, matches } from "../../src/hub/train/merge_rules.ts";
import { cancelledRequired, checks, Fast, gated, isRed } from "../../src/hub/train/rules.ts";
import { parsePrUrl } from "../../src/hub/train/states.ts";
import { BATCH_MARKER, batchHeads } from "../../src/hub/train/text.ts";
import { check } from "./fc.ts";

const GREEN = ["success", "neutral", "skipped"];
const done = (r: CheckRun) => r.status === "completed";

/** A check run as GitHub lists it: a few names and workflow runs, so they repeat, each id its own. */
const runs: fc.Arbitrary<CheckRun[]> = fc
  .array(
    fc.record({
      name: fc.constantFrom("ci", "lint", "e2e", "deploy"),
      status: fc.constantFrom("completed", "completed", "in_progress", "queued"),
      conclusion: fc.constantFrom("success", "failure", "cancelled", "skipped", "neutral", "timed_out", "action_required"),
      run: fc.integer({ min: 1, max: 3 }),
    }),
    { maxLength: 8 },
  )
  .chain((rs) =>
    fc.shuffledSubarray(
      Array.from({ length: 64 }, (_, i) => i + 1),
      { minLength: rs.length, maxLength: rs.length },
    ).map((ids) =>
      rs.map((r, i) => ({
        id: ids[i]!,
        name: r.name,
        status: r.status,
        conclusion: r.status === "completed" ? r.conclusion : null,
        html_url: `https://github.com/acme/storefront/actions/runs/${r.run}/job/${ids[i]}`,
      })),
    ),
  );

test("a head's checks read green only when every one finished green, red only for a finished failure", () => {
  check(
    fc.property(runs, (rs) => {
      const read = checks(rs);
      const running = rs.some((r) => !done(r));
      if (rs.length === 0) return read.kind === "none";
      if (read.kind === "green") return rs.every((r) => done(r) && GREEN.includes(r.conclusion ?? ""));
      if (read.kind === "pending") return running && rs.filter(isRed).every((r) => r.conclusion === "cancelled");
      if (read.kind === "red") {
        // Each red one finished and failed; a cancelled one only once nothing else runs.
        return read.runs.length > 0 && read.runs.every((r) => rs.includes(r) && isRed(r) && !(running && r.conclusion === "cancelled"));
      }
      return false;
    }),
    { runs: 500 },
  );
});

test("how a head's checks read doesn't depend on the order GitHub lists them", () => {
  check(
    fc.property(
      runs.chain((rs) => fc.tuple(fc.constant(rs), fc.shuffledSubarray(rs, { minLength: rs.length, maxLength: rs.length }))),
      ([rs, shuffled]) => checks(rs).kind === checks(shuffled).kind,
    ),
    { runs: 500 },
  );
});

test("the newest run of each check: one per name, in first-seen order, each one of the runs", () => {
  check(
    fc.property(runs, (rs) => {
      const out = latest(rs);
      const names = [...new Set(rs.map((r) => r.name))];
      expect(out.map((r) => r.name)).toEqual(names);
      for (const r of out) expect(rs).toContain(r);
      // With no cancelled, skipped or running attempt in the way, the newest is the highest id.
      for (const name of names) {
        const mine = rs.filter((r) => r.name === name);
        if (mine.every((r) => done(r) && r.conclusion !== "cancelled" && r.conclusion !== "skipped")) {
          expect(out.find((r) => r.name === name)!.id).toBe(Math.max(...mine.map((r) => r.id)));
        }
      }
    }),
    { runs: 500 },
  );
});

test("the newest run of each check doesn't depend on the order GitHub lists them", () => {
  check(
    fc.property(
      runs.chain((rs) => fc.tuple(fc.constant(rs), fc.shuffledSubarray(rs, { minLength: rs.length, maxLength: rs.length }))),
      ([rs, shuffled]) => {
        const ids = (out: CheckRun[]) => out.map((r) => `${r.name}:${r.id}`).sort();
        expect(ids(latest(shuffled))).toEqual(ids(latest(rs)));
      },
    ),
    { runs: 500 },
  );
});

// Found by the property above: an older run still going, a newer one passed and a cancelled one after it read red
// listed one way and pending the other, where the passed one stands for the check.
test("a cancelled run never stands in for one still going, whatever order they come in", () => {
  const job = (id: number, status: string, conclusion: string | null): CheckRun => ({ id, name: "ci", status, conclusion });
  const going = job(1, "in_progress", null);
  const passed = job(2, "completed", "success");
  const cancelled = job(3, "completed", "cancelled");
  for (const order of [
    [going, passed, cancelled],
    [passed, cancelled, going],
    [cancelled, passed, going],
  ]) {
    expect(latest(order)).toEqual([passed]);
    expect(checks(latest(order)).kind).toBe("green");
  }
});

test("the train never stops waiting on a required check that failed, nor on any failure it isn't told to leave for later", () => {
  const names = fc.subarray(["ci", "lint", "e2e", "deploy"]);
  check(
    fc.property(runs, names, names, names, (rs, required, fastChecks, afterMerge) => {
      const fast = new Fast(required, { fastChecks, afterMerge });
      const kept = gated(rs, fast);
      for (const r of kept) expect(rs).toContain(r);
      for (const r of rs) {
        const redOne = isRed(r) && r.conclusion !== "cancelled";
        if (redOne && (fast.holds(r.name) || !afterMerge.includes(r.name))) expect(kept).toContain(r);
        if (required.includes(r.name)) expect(kept).toContain(r);
      }
      expect(gated(rs, undefined)).toEqual(rs);
    }),
    { runs: 500 },
  );
});

test("the cancelled required checks: each the newest of its check in its workflow run, in id order", () => {
  check(
    fc.property(runs, fc.option(fc.subarray(["ci", "lint", "e2e", "deploy"]), { nil: undefined }), (rs, required) => {
      const out = cancelledRequired(rs, required);
      const run = (r: CheckRun) => r.html_url!.split("/")[7];
      for (const r of out) {
        expect(r.conclusion).toBe("cancelled");
        if (required) expect(required).toContain(r.name);
        expect(rs.filter((o) => o.name === r.name && run(o) === run(r) && o.id > r.id)).toEqual([]);
      }
      expect(out.map((r) => r.id)).toEqual(out.map((r) => r.id).sort((a, b) => a - b));
    }),
    { runs: 500 },
  );
});

test("a batch PR's member line reads back the members and heads it was written with", () => {
  const sha = fc.stringMatching(/^[0-9a-f]{40}$/);
  check(
    fc.property(fc.array(fc.tuple(fc.integer({ min: 1, max: 99_999 }), fc.option(sha, { nil: undefined })), { maxLength: 8 }), fc.string(), (heads, before) => {
      const words = heads.map(([n, s]) => (s === undefined ? `#${n}` : `#${n}@${s.toUpperCase()}`));
      const body = `${before.replaceAll(BATCH_MARKER, "")}\n\n${BATCH_MARKER} ${words.join(" ")}\n`;
      expect(batchHeads(body)).toEqual(heads);
    }),
    { runs: 300 },
  );
});

test("a PR's link reads back its repo and number, and nothing else reads as one", () => {
  const owner = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/);
  const name = fc.stringMatching(/^[A-Za-z0-9._-]{1,100}$/);
  check(
    fc.property(owner, name, fc.integer({ min: 1, max: 2 ** 31 }), fc.string(), (o, r, n, junk) => {
      expect(parsePrUrl(`https://github.com/${o}/${r}/pull/${n}`)).toEqual({ repo: `${o}/${r}`, number: n });
      const got = parsePrUrl(`https://github.com/${o}/${r}/pull/${n}${junk}`);
      if (got) expect(`https://github.com/${got.repo}/pull/${got.number}`).toBe(`https://github.com/${o}/${r}/pull/${n}${junk}`);
    }),
    { runs: 300 },
  );
});

test("who merges: fleetd's bot merges all; one file under an always-a-person rule holds any PR for a person", () => {
  const path = fc.array(fc.constantFrom("src", "docs", "person", "infra", "a.ts", "b.md", "x.txt"), { minLength: 1, maxLength: 3 }).map((p) => p.join("/"));
  const file = fc.record({ path, status: fc.constantFrom("added", "modified", "removed") });
  const rules = fc.subarray(["docs", "tests", "person/**", "**/*.md", "src/**", "*.txt", "infra"]);
  check(
    fc.property(fc.constantFrom("people" as const, "fleetd" as const), rules, rules, fc.option(fc.array(file, { maxLength: 5 }), { nil: undefined }), (merges, itself, person, files) => {
      const d = decide(merges, { itself, person }, files);
      if (merges === "fleetd") return d.by === "fleetd";
      if (d.by === "fleetd") return false;
      if (files === undefined) return d.by === "person";
      const touchesPerson = files.some((f) => person.some((r) => matches(r, f)));
      if (touchesPerson) return d.by === "person";
      // It merges itself only when every file matches a merges-itself rule.
      return d.by === "person" || (files.length > 0 && files.every((f) => itself.some((r) => matches(r, f))));
    }),
    { runs: 500 },
  );
});
