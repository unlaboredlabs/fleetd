// Run mac.yml's report step with a stand-in gh. A timeout can come after GitHub has saved a post.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const workflow = Bun.YAML.parse(readFileSync(join(import.meta.dir, "../../.github/workflows/mac.yml"), "utf8")) as {
  jobs: { report: { steps: [{ run: string }] }; "ios-screens": { name: string } };
};
const screens = workflow.jobs["ios-screens"].name;

function report(options: { skipped?: string[]; manual?: boolean; failed?: boolean; open?: boolean; fault?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "nightly-report-"));
  const read = (file: string) => readFileSync(join(dir, file), "utf8");
  try {
    const jobs = [
      { name: "report", conclusion: null },
      { name: "desktop-macos", conclusion: options.failed ? "failure" : "success" },
      ...(options.skipped ?? []).map((name) => ({ name, conclusion: "skipped" })),
    ];
    writeFileSync(join(dir, "jobs"), JSON.stringify({ jobs }));
    writeFileSync(join(dir, "summary"), "");
    writeFileSync(join(dir, "sleep"), "#!/bin/sh\necho wait >> calls\n", { mode: 0o755 });
    writeFileSync(
      join(dir, "gh"),
      `#!/bin/bash
set -e
case "$1 $2" in
  api*/jobs*)
    echo jobs >> calls
    if [[ $FAULT == always || ( $FAULT == twice && $(grep -c jobs calls) -le 2 ) ]]; then
      echo 'dial tcp: i/o timeout' >&2
      exit 1
    fi
    jq -r "$4" jobs ;;
  "issue list") echo list >> calls; echo "$OPEN" ;;
  "label create") exit 0 ;;
  "issue create"|"issue comment")
    echo "$2" >> calls
    if [[ $FAULT == missed:* && ! -f missed ]]; then touch missed; echo "\${FAULT#missed:}" >&2; exit 1; fi
    printf '%s' "\${!#}" >> posted
    if [[ $FAULT == timeout* && ! -f lost ]]; then touch lost; echo timeout >&2; exit 1; fi ;;
  api*/issues*)
    if [[ -n $OPEN ]]; then
      [[ $2 == repos/o/r/issues/42/comments* ]]
    else
      [[ $2 == repos/o/r/issues?labels=macos-nightly-failed* ]]
    fi
    echo verify >> calls
    if [[ $FAULT == timeout-unreadable ]]; then exit 1; fi
    if [[ $FAULT == timeout-hidden || ( $FAULT == timeout-stale && $(grep -c verify calls) == 1 ) ]]; then echo '[]'; exit 0; fi
    if [[ -f posted ]]; then jq -Rs '[{id: 42, body: .}]' posted; else echo '[{"id": 41, "body": "another run"}]'; fi ;;
  "issue close") echo close >> calls ;;
  *) exit 2 ;;
esac
`,
      { mode: 0o755 },
    );
    const result = Bun.spawnSync(["bash", "-e", "-c", workflow.jobs.report.steps[0].run], {
      cwd: dir,
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        GITHUB_STEP_SUMMARY: join(dir, "summary"),
        GH_REPO: "o/r",
        RUN: "123",
        URL: "https://github.com/o/r/actions/runs/123",
        GITHUB_SHA: "123456789",
        EVENT: options.manual ? "workflow_dispatch" : "schedule",
        OPEN: options.open ? "42" : "",
        FAULT: options.fault ?? "",
      },
    });
    return {
      status: result.exitCode,
      error: result.stderr.toString(),
      summary: read("summary"),
      calls: read("calls").trim().split("\n"),
      posted: Bun.file(join(dir, "posted")).size ? read("posted") : "",
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("two network failures still let a green nightly close the issue, but a lasting outage fails the report", () => {
  const recovered = report({ fault: "twice", open: true, skipped: [screens] });
  expect(recovered.status).toBe(0);
  expect(recovered.calls).toEqual(["jobs", "wait", "jobs", "wait", "jobs", "list", "comment", "close"]);
  const outage = report({ fault: "always", open: true });
  expect(outage.status).not.toBe(0);
  expect(outage.error).toContain("::error::");
  expect(outage.calls).toEqual(["jobs", "wait", "jobs", "wait", "jobs"]);
});

test("a failed check opens or updates the issue once even if GitHub saves the post but times out", () => {
  for (const open of [false, true]) {
    const run = report({ failed: true, open, fault: "timeout", skipped: ["hosted-template"] });
    expect(run.status).toBe(0);
    expect(run.posted).toContain("desktop-macos: failure");
    expect(run.calls).toEqual(["jobs", "list", open ? "comment" : "create", "wait", "verify"]);
  }
});

test("after a lost reply, a stale listing triggers another lookup without another post", () => {
  for (const [failed, open] of [[true, false], [true, true], [false, true]]) {
    const run = report({ failed, open, fault: "timeout-stale" });
    expect(run.status).toBe(0);
    expect(run.calls).toEqual(["jobs", "list", open ? "comment" : "create", "wait", "verify", "wait", "verify", ...(failed ? [] : ["close"])]);
  }
  const hidden = report({ open: true, fault: "timeout-hidden" });
  expect(hidden.status).not.toBe(0);
  expect(hidden.calls).toEqual(["jobs", "list", "comment", "wait", "verify", "wait", "verify", "wait", "verify"]);
});

test("retry a missing comment, stop if the post cannot be checked, and avoid duplicate green comments", () => {
  const missed = report({ failed: true, open: true, fault: "missed:dial tcp: i/o timeout" });
  expect(missed.status).toBe(0);
  expect(missed.calls).toEqual(["jobs", "list", "comment", "wait", "verify", "comment"]);
  for (const error of ["dial tcp 192.0.2.1:443: connect: connection refused", "net/http: TLS handshake timeout"]) {
    const recovered = report({ open: true, fault: `missed:${error}` });
    expect(recovered.status).toBe(0);
    expect(recovered.calls).toEqual(["jobs", "list", "comment", "wait", "verify", "comment", "close"]);
  }
  const unknown = report({ failed: true, fault: "timeout-unreadable" });
  expect(unknown.status).not.toBe(0);
  expect(unknown.calls).toEqual(["jobs", "list", "create", "wait", "verify", "wait", "verify", "wait", "verify"]);
  const green = report({ open: true, fault: "timeout" });
  expect(green.status).toBe(0);
  expect(green.calls).toEqual(["jobs", "list", "comment", "wait", "verify", "close"]);
});

test("the summary names all five manual skips and only the screens placeholder is expected on a schedule", () => {
  const skipped = ["site-external-links", screens, "fleetd real time", "properties-deep", "hosted-template"];
  const manual = report({ skipped, manual: true });
  expect(manual.status).toBe(0);
  for (const name of skipped) expect(manual.summary).toContain(name);
  for (const name of ["site-external-links", "ios simulators"]) {
    const nightly = report({ skipped: [screens, name], open: true });
    expect(nightly.status).toBe(0);
    expect(nightly.summary).toContain(name);
    expect(nightly.calls).not.toContain("close");
    expect(nightly.calls).not.toContain("comment");
  }
});
