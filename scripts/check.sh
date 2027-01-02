#!/usr/bin/env bash
# CI's quick Linux checks, run before a push, for what changed since origin/main (committed or not):
#
#   scripts/check.sh              what the changes reach, less what an earlier pass still covers
#   scripts/check.sh <check>...   these in full, changed or not: fleetd engine site desktop mobile qa
#   scripts/check.sh --background [<check>...]   the same, detached, its output in the git dir's fleetd-check.log
#   scripts/check.sh --wait       waits for the background run to end, and prints its last line
#
# It gives an agent what a change most likely broke in under five minutes on a fleetd computer (4 CPUs, 8 GB); CI's
# required checks run everything on every pull request before it merges, on many computers at once. With none named,
# fleetd/scripts/check_scope.ts picks the parts from the files the worktree changes against its merge base with
# origin/main, as CI's jobs scope themselves, and what each part runs. A part named runs its CI job's commands in full,
# which takes 10 minutes and more there for fleetd and desktop, and far longer for qa: leave that to CI.
# - fleetd, for a change under .github/fleetd-scope.sh's paths: in fleetd/, the generated files (migrations, docs
#   pages, setup steps: bun run gen:check), the hub migrations check (the worktree, untracked files too, merged onto
#   origin/main, fetched fresh, as CI checks its merge commit), every migration on the oldest SQLite fleetd supports,
#   the type check, and the changed tests with those nearest the change by what they import or name, as many as fit in a
#   minute (nearly every hub file reaches some 430 of the 540 test files, 8 minutes there). It says how many more the
#   change reaches. As many files run at once as the computer really has processor time and
#   memory for, and one that failed only because tests ran past their time limit runs again by itself at the end, with
#   nothing beside it: it passes if it passes there, and is named (fleetd/scripts/run_tests.ts). Any other failure, or
#   a limit passed again alone, fails the check. CI's `fleetd` job runs every test, builds the binary and runs the
#   black-box tests and the lab scenarios on it.
# - engine, for a change under engine/: its type checks (tsc-rs and tsc --incremental), beside fleetd's. Not its tests: run
#   those near the change by hand (engine/README.md); CI runs them all.
# - site: a build of docs/site, the site's pages and links, and (for a change to the site's own files, not only to
#   fleetd's paths, which `fleetd help` and the generated docs pages read) that the landing page fits every width.
#   No personal identifiers and no supplier name of fleetd's computers where a person reads it run on every call; they
#   read every tracked file, and the untracked ones not ignored.
# - desktop, for app/desktop, ci.yml and the hub files the app's tests read (ci.yml's scope): its case clashes, the
#   whole app's typecheck, ESLint on the changed files, the unit tests that import them and the web app's bundle.
# - mobile, for app/mobile and every file outside it that app/mobile imports or reads (app/desktop/src/shared, fleetd,
#   site/cloudflare, mobile-release.yml, .github/release/minor): its type check (tsc-rs and tsc --incremental) and unit
#   tests (vitest), run beside the other parts so the whole check takes no longer. The Metro start-budget bundle (~31 s),
#   Android APK and iOS builds stay with CI.
# - reverts: on every call, whether HEAD would undo work already on origin/main (scripts/reverts.sh, the merge train's
#   own check before review): a commit made on a fresh main while its files were an older tree's.
# - qa: a change to app/desktop's renderer, fixtures or QA screens runs a few of the screens it shows, the nearest
#   (app/desktop/qa/touched.ts picks them, qa_most of them), on just the fixtures they load: a screen that asks the hub
#   something new fails there when its fixture has no answer for it, and one that moved to another page fails there
#   when its steps don't hold on it. Named, it is desktop-qa.yml's every screen, all shards in one run: over an hour on
#   4 CPUs, 4 minutes in CI.
#
# It runs them all, then names each one that failed, with its command, and exits 1. Its last line is one of:
#   check.sh: pushable <tree>                                  every check the changes touch passed on the tree
#   check.sh: passed <check>...; still to pass on <tree>: ...  the checks named passed, others are still to pass
#   check.sh: failed <check>...                                these failed (their commands are listed above it)
# It fetches origin/main first, and doesn't install toolchains: bun, node 24 and pnpm. On a fleetd machine (an agent's
# PATH has fleetd-heavy) a run waits its turn for one of the machine's heavy-run slots, saying so in one line, so ten
# writers' checks at once can't load the machine until each other's timing tests fail.
#
# A fleetd writer's push of a branch is refused unless its tree passed (.fleetd/pre-push.json): it records the tree it
# checked (the worktree's, committed or not) in the git dir's fleetd-checked once every check the changes touch has
# passed on it, in one run or in several (run again after a fix, it runs only what that fix reaches of the checks that passed). Each check's pass is
# recorded there too, as "<tree> <base> <check>": the change it covered is the tree's difference from the base. A pass
# still counts for a later tree that is its tree merged cleanly onto a newer main whose new commits touch none of the
# change's files: a check it covers doesn't run, and says so. Otherwise a check runs only for what its pass hasn't
# seen: the change's own edits since, and its files main touched too. So a desktop fix on a branch whose fleetd passed
# doesn't run fleetd again, and a rebase onto a main that moved elsewhere runs nothing but the checks on every call.
# So run it on the tree you push, and commit exactly what it checked: a main that moved since but merges cleanly needs
# no rebase, as the merge train rebases and runs CI itself. One too long for a command's time limit runs with
# --background, and --wait, run with Claude's Monitor tool, says how it ended (never a sleep loop): it records its pass
# when it ends either way.
set -uo pipefail
cd "$(git rev-parse --show-toplevel)" || exit 1

log=$(git rev-parse --path-format=absolute --git-path fleetd-check.log)
pid_file=$(git rev-parse --path-format=absolute --git-path fleetd-check.pid)
last_line='^check\.sh: (pushable|passed|failed) '
if [ "${1:-}" = --background ]; then
  shift
  detach=(nohup)
  command -v setsid >/dev/null && detach=(setsid nohup)
  # The detached run takes a slot of its own: one started under fleetd-heavy mustn't take its slot along for free.
  env -u FLEETD_HEAVY_SLOT -u FLEETD_CHECK_SLOT "${detach[@]}" "$PWD/scripts/check.sh" "$@" >"$log" 2>&1 </dev/null &
  echo $! >"$pid_file"
  echo "check.sh: running in the background (pid $!), its output in $log."
  echo "Wait for it with the Monitor tool running \`scripts/check.sh --wait\` (never a sleep loop): it prints the run's last"
  echo "line when it ends (check.sh: pushable <tree>, or failed <checks>). A Monitor that times out first: start it again."
  exit 0
fi
if [ "${1:-}" = --wait ]; then
  pid=$(cat "$pid_file" 2>/dev/null)
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    # GNU tail returns once the run ends; elsewhere, a check each second.
    tail --pid="$pid" -f /dev/null 2>/dev/null || while kill -0 "$pid" 2>/dev/null; do sleep 1; done
  fi
  end=$(grep -E "$last_line" "$log" 2>/dev/null | tail -n 1)
  echo "${end:-check.sh: failed (the background run ended before its last line; its output is in $log)}"
  [[ $end == "check.sh: pushable "* || $end == "check.sh: passed "* ]]
  exit
fi
# On a fleetd machine, a run takes one of its heavy-run slots first (fleetd/src/node/heavy_slots.ts): with every slot
# in use it prints that it is waiting for one and starts by itself once one frees, its time counted from then. A node
# from before Nov 23 has only fleetd-check-slot, and sets only FLEETD_CHECK_SLOT.
if [ -z "${FLEETD_HEAVY_SLOT:-}${FLEETD_CHECK_SLOT:-}" ]; then
  heavy=$(command -v fleetd-heavy || command -v fleetd-check-slot) && exec "$heavy" "$PWD/scripts/check.sh" "$@"
fi

all=(fleetd engine site desktop mobile qa)
for name in "$@"; do
  [[ " ${all[*]} " == *" $name "* ]] || { echo "unknown check: $name (checks: ${all[*]})" >&2; exit 2; }
done
named=("$@")
# The checks' temp files, its own and the tests', in memory on Linux where a quarter of it and 1 GB of /dev/shm are free.
# The tests make thousands of small databases and Git repositories, and sync them: on a fleetd computer whose disk takes
# 0.15 to 0.7 s for one synced write, 103 of them ran out of time that way and 4 did in memory. A run that was killed
# outright leaves its folder, so the next one drops those whose run is gone. It looks in /proc: an agent may not signal
# another agent's run (fleetd/src/node/runner/host/fence.ts), so `kill -0` fails on a live one too.
memory_tmp() {
  local dir
  [ -w /dev/shm ] && [ -r /proc/meminfo ] || return 1
  for dir in /dev/shm/fleetd-check.*; do
    [ -O "$dir" ] && [ ! -d "/proc/${dir##*.}" ] && rm -rf "$dir"
  done
  awk '/^MemTotal/ { all = $2 } /^MemAvailable/ { free = $2 } END { exit !(free * 4 >= all) }' /proc/meminfo || return 1
  [ "$(df -Pk /dev/shm | awk 'NR == 2 { print $4 }')" -ge 1048576 ] || return 1
  tmp=/dev/shm/fleetd-check.$$
  # The tests write programs there and run them, which a noexec mount refuses.
  mkdir -m 700 "$tmp" && printf '#!/bin/sh\n' >"$tmp/runs" && chmod +x "$tmp/runs" && "$tmp/runs" 2>/dev/null && return
  rm -rf "$tmp"
  return 1
}
memory_tmp && export TMPDIR="$tmp" || tmp=$(mktemp -d "${TMPDIR:-/tmp}/check.XXXXXX")
mobile_pid=''
trap '[ -n "$mobile_pid" ] && kill "$mobile_pid" 2>/dev/null || true; kill $(jobs -p) 2>/dev/null; rm -rf "$tmp"' EXIT

# The processor time asked for and got so far, to tell after the static checks how much of it this computer gets.
cat /proc/stat >"$tmp/stat" 2>/dev/null

git fetch -q origin main || echo "check.sh: couldn't fetch origin/main; comparing with the one fetched before" >&2
base=$(git merge-base origin/main HEAD) || exit 1
marks=$(git rev-parse --git-path fleetd-checked)

failed=()
missing=''
# step <check> <command>...: runs it, and on failure keeps the check and the command for the summary.
step() {
  local check=$1
  shift
  echo "==> $check: $*"
  if ! "$@"; then
    failed+=("$check: $*")
    echo "==> FAILED $check: $*"
  fi
}
# beside <check> <command>...: starts one that waits on no other, its output kept; settle waits for those started, prints
# each one's output in order, and keeps a failure for the summary as step does.
beside_labels=() beside_pids=()
beside() {
  local check=$1 log=$tmp/beside-${#beside_pids[@]}.log
  shift
  beside_labels+=("$check: $*")
  "$@" >"$log" 2>&1 &
  beside_pids+=($!)
}
settle() {
  local i
  for i in "${!beside_pids[@]}"; do
    echo "==> ${beside_labels[$i]}"
    if wait "${beside_pids[$i]}"; then
      cat "$tmp/beside-$i.log"
    else
      cat "$tmp/beside-$i.log"
      failed+=("${beside_labels[$i]}")
      echo "==> FAILED ${beside_labels[$i]}"
    fi
  done
  beside_labels=() beside_pids=()
}
# npm ci, unless its node_modules is already newer than its lockfile.
npm_ci() {
  [ "$1/node_modules/.package-lock.json" -nt "$1/package-lock.json" ] || npm ci --prefix "$1" --no-audit --no-fund
}

# The worktree's tree: committed or not, untracked files too, but not ignored ones. What it checks, read before any
# check runs.
worktree_tree() {
  local index=$tmp/index
  cp "$(git rev-parse --git-path index)" "$index" && GIT_INDEX_FILE=$index git add -A && GIT_INDEX_FILE=$index git write-tree
}
checked_tree=$(worktree_tree) || exit 1
echo "check.sh: checking tree ${checked_tree:0:12} (past a command's time limit: scripts/check.sh --background, or one check at a time)"

# The worktree as CI's merge commit would hold it, merged onto origin/main. A merge that conflicts still writes its
# tree, the conflicts marked.
merged() {
  local commit out
  commit=$(git commit-tree "$checked_tree" -p HEAD -m check.sh) || return
  out=$(git merge-tree --write-tree origin/main "$commit")
  [ -n "$out" ] && echo "${out%%$'\n'*}"
}

# The plan (fleetd/scripts/check_scope.ts): needed, the checks the changes touch, which a tree must pass to be pushed;
# covered, those an earlier pass still covers whole; run_<check> with its fleetd_tests and qa_files, what to run of the
# others; notes, what it skips and why.
needed=() covered=() notes=() fleetd_tests=() fleetd_left=0 desktop_files=() desktop_tests='' qa_files=() run_fleetd='' run_engine='' run_site='' run_desktop='' run_mobile='' run_qa=''
plan=$(cd fleetd && bun scripts/check_scope.ts plan "$checked_tree" "$base" "$marks") || {
  echo "check.sh: failed (fleetd/scripts/check_scope.ts couldn't plan the run)"
  exit 1
}
eval "$plan"
if [ ${#named[@]} -gt 0 ]; then
  run_fleetd='' run_engine='' run_site='' run_desktop='' run_mobile='' run_qa=''
  for name in "${named[@]}"; do
    case $name in
      fleetd) run_fleetd=1 fleetd_tests=(all) ;;
      engine) run_engine=1 ;;
      site) run_site=full ;;
      desktop) run_desktop=all ;;
      mobile) run_mobile=1 ;;
      qa) run_qa=all ;;
    esac
  done
else
  for n in "${notes[@]}"; do echo "==> $n"; done
fi

# bun install in fleetd/, unless its node_modules is already newer than its lockfile.
bun_install() {
  [ fleetd/node_modules/.bun-tag -nt fleetd/bun.lock ] || { (cd fleetd && bun install --frozen-lockfile) && touch fleetd/node_modules/.bun-tag; }
}
in_fleetd() { (cd fleetd && "$@"); }
in_mobile() { (cd app/mobile && "$@"); }

# npm ci in app/mobile/, unless its node_modules is already newer than its lockfile and patches/.
mobile_install() {
  local stamp=app/mobile/node_modules/.package-lock.json
  if [ -f "$stamp" ] && [ -x app/mobile/node_modules/.bin/tsc ] && [ -x app/mobile/node_modules/.bin/tsc-rs ] && [ -x app/mobile/node_modules/.bin/vitest ] && [ "$stamp" -nt app/mobile/package-lock.json ]; then
    local p stale=''
    for p in app/mobile/patches/*; do
      [ -e "$p" ] && [ "$p" -nt "$stamp" ] && { stale=1; break; }
    done
    [ -z "$stale" ] && return 0
  fi
  (cd app/mobile && npm ci --no-audit --no-fund)
}

# Phone app type check (tsc-rs + tsc --incremental) and unit tests (vitest), run beside the other parts.
run_mobile_check() {
  local fail_file=$tmp/mobile.failed
  local tsbuildinfo
  tsbuildinfo=$(git rev-parse --path-format=absolute --git-path mobile-tsc.tsbuildinfo)
  echo "==> mobile: mobile_install"
  if ! mobile_install; then
    echo "mobile: mobile_install" >>"$fail_file"
    echo "==> FAILED mobile: mobile_install"
    return 1
  fi
  local m_labels=() m_pids=() m_logs=()
  m_start() {
    local label=$1 idx=${#m_pids[@]}
    shift
    local out="$tmp/mobile-par-$idx.log"
    m_labels+=("$label")
    m_logs+=("$out")
    "$@" >"$out" 2>&1 &
    m_pids+=($!)
  }
  trap 'kill ${m_pids[@]+"${m_pids[@]}"} 2>/dev/null || true' INT TERM EXIT
  local vitest_args=()
  # Leave cores for other parts running alongside mobile; alone, use the full pool.
  if [ -n "$run_fleetd$run_engine$run_site$run_desktop$run_qa" ]; then
    vitest_args=(--maxWorkers=2)
  fi
  m_start "in_mobile tsc-rs --noEmit -p ." in_mobile ./node_modules/.bin/tsc-rs --noEmit -p .
  m_start "in_mobile tsc --noEmit -p . --incremental" in_mobile ./node_modules/.bin/tsc --noEmit -p . --incremental --tsBuildInfoFile "$tsbuildinfo"
  m_start "in_mobile vitest run" in_mobile ./node_modules/.bin/vitest run "${vitest_args[@]}"
  local ok=0 i
  for i in "${!m_pids[@]}"; do
    echo "==> mobile: ${m_labels[$i]}"
    if wait "${m_pids[$i]}"; then
      cat "${m_logs[$i]}"
    else
      cat "${m_logs[$i]}"
      echo "mobile: ${m_labels[$i]}" >>"$fail_file"
      echo "==> FAILED mobile: ${m_labels[$i]}"
      ok=1
    fi
  done
  trap - INT TERM EXIT
  return $ok
}

if [ -n "$run_mobile" ]; then
  [ -n "$run_fleetd$run_engine$run_site$run_desktop$run_qa" ] && echo "==> mobile: running beside the other checks"
  run_mobile_check >"$tmp/mobile.log" 2>&1 &
  mobile_pid=$!
fi

# The engine's type checks, by the tools and packages fleetd/ has installed.
in_engine() { (cd engine && "$@"); }
if [ -n "$run_engine" ]; then
  step engine bun_install
  beside engine in_engine ../fleetd/node_modules/.bin/tsc-rs -p tsconfig.json
  beside engine in_engine ../fleetd/node_modules/.bin/tsc -p tsconfig.json --incremental --tsBuildInfoFile "$(git rev-parse --path-format=absolute --git-path engine-tsc.tsbuildinfo)"
  # With fleetd's own checks to run too, those start beside them and both are waited for there.
  [ -n "$run_fleetd" ] || settle
fi

if [ -n "$run_fleetd" ]; then
  step fleetd bun_install
  # Run independent static checks in parallel; cache tsc's incremental build info inside this worktree's git dir.
  head=$(merged) || { echo "check.sh: couldn't merge the worktree onto origin/main; checking HEAD's migrations" >&2; head=HEAD; }
  tsbuildinfo=$(git rev-parse --path-format=absolute --git-path fleetd-tsc.tsbuildinfo)
  # Fix: cd fleetd && bun run gen, and commit what it wrote.
  beside fleetd in_fleetd bun run gen:check
  # Fix: rename a new migration to the current UTC time (date -u +%Y%m%d%H%M), after main's newest; drop one that
  # repeats another (a copy of a migration main has, or a table or column one already adds).
  beside fleetd node .github/migrations-check.mjs origin/main "$head"
  # Fix: write the migration it names in SQL the oldest supported SQLite runs (OLDEST_SQLITE, hub/store/migrations.ts).
  beside fleetd in_fleetd bun scripts/old-sqlite-check.ts
  beside fleetd in_fleetd ./node_modules/.bin/tsc-rs -p tsconfig.json
  beside fleetd in_fleetd ./node_modules/.bin/tsc -p tsconfig.json --incremental --tsBuildInfoFile "$tsbuildinfo"
  settle
  workers=$(in_fleetd bun scripts/run_tests.ts workers "$tmp/stat") || workers=1
  echo "==> fleetd: $workers test files at once"
  bun_test() { in_fleetd bun scripts/run_tests.ts run "$tmp/late" "$@"; }
  # Slowest first, so no long one is left to run alone at the end. The files named are the ones to run; none: all of them.
  # SQLite's temp files (a big sort's spill) in /var/tmp, on the machine's disk: never /tmp, which may be held in memory.
  all_tests() { SQLITE_TMPDIR=${SQLITE_TMPDIR:-/var/tmp} bun_test --parallel="$workers" --timings=test/timings.json "$@"; }
  picked_tests() { all_tests "${fleetd_tests[@]}"; }
  if [ "${fleetd_tests[*]}" = all ]; then
    step fleetd all_tests
  elif [ ${#fleetd_tests[@]} -eq 0 ]; then
    echo "==> fleetd: no test reaches the change (scripts/check.sh fleetd runs them all)"
  else
    echo "==> fleetd: the ${#fleetd_tests[@]} test files nearest the change; CI runs $fleetd_left more it reaches (scripts/check.sh fleetd runs every test here)"
    step fleetd picked_tests
  fi
fi

help=$tmp/fleetd-help.txt
if [ -n "$run_site" ]; then
  step site npm_ci docs/site
  step site npm run build --prefix docs/site
  if bun_install && (cd fleetd && bun src/main.ts help) >"$help"; then
    step site node .github/site-check.mjs "$help"
  else
    failed+=("site: bun fleetd/src/main.ts help")
  fi
  step site node .github/docs-links.mjs
  # The landing and pricing pages in Chrome at every width, about a minute: they change only with the site's own files.
  [ "$run_site" = help ] || step site node .github/site-layout-check.mjs
  # What a visit sends and stores, in Chrome, some seconds.
  [ "$run_site" = help ] || step site node .github/site-visit-check.mjs
fi
step site bun test ./scripts/settings-paths.test.ts
step site node .github/personal-check.mjs --untracked
step site node .github/supplier-check.mjs --untracked
step reverts scripts/reverts.sh origin/main

if [ -n "$run_desktop" ]; then
  # macOS checkouts are case-insensitive: Composer.tsx beside composer.ts breaks the Mac build.
  case_clashes() {
    local clashes
    clashes=$(git ls-files | sed -E 's/\.[^./]+$//' | awk '{ l = tolower($0) } (l in seen) && seen[l] != $0 { print seen[l] " / " $0; next } { seen[l] = $0 }')
    [ -z "$clashes" ] || { echo "Paths that differ only in case (rename one):"; echo "$clashes"; return 1; }
  }
  step desktop case_clashes
  step desktop pnpm -C app/desktop install --frozen-lockfile
  # The type check covers the whole app: a changed type breaks files that didn't change. ESLint, which works out every
  # type on one core (272 s here, 87 s in CI), reads the changed files, and the unit tests are those that import them.
  in_desktop() { (cd app/desktop && "$@"); }
  lint=(pnpm lint) unit=(pnpm test)
  if [ "$run_desktop" != all ]; then
    lint=() unit=(pnpm exec vitest related --run --passWithNoTests)
    for file in "${desktop_files[@]}"; do
      unit+=("$file")
      [[ $file =~ \.(ts|tsx|js|mjs|cjs)$ && -f app/desktop/$file ]] && lint+=("$file")
    done
    [ ${#lint[@]} -eq 0 ] || lint=(pnpm exec eslint --max-warnings 0 --no-warn-ignored "${lint[@]}")
    [ -z "$desktop_tests" ] || unit=(pnpm test)
  fi
  beside desktop in_desktop pnpm typecheck
  [ ${#lint[@]} -eq 0 ] || beside desktop in_desktop "${lint[@]}"
  settle
  beside desktop in_desktop "${unit[@]}"
  beside desktop in_desktop pnpm build:web
  settle
fi

# fixtures [<name>...]: builds those named, or all of them (47 s on 4 CPUs).
fixtures() { pnpm -C app/desktop fixtures "$@"; }
[ -n "$run_qa" ] && export FLEETD_CHECK_FIXTURES="$tmp/fixtures"
# A push waits for this many screens' tests, one takes 8 s with 4 at once on 4 CPUs: enough to see a changed file's
# screens open and find a fixture's answer to all they ask. CI's qa jobs, required too, run every screen in 4 minutes.
qa_most=8
# touched <var> <arg>...: app/desktop/qa/touched.ts on the changed files, into <var>; a failure of its own fails qa.
touched() {
  local -n into=$1
  shift
  # shellcheck disable=SC2034 # a nameref: it sets the caller's <var>.
  into=$(cd app/desktop && node qa/touched.ts --base="$base" "$@" "${qa_files[@]}") && return
  failed+=("qa: node app/desktop/qa/touched.ts $*")
  echo "==> FAILED qa: node app/desktop/qa/touched.ts $*"
  return 1
}
# The picked screens' tests: pnpm -C app/desktop qa --grep <touched.ts's regex>.
qa_picked() { pnpm -C app/desktop qa --grep "$grep"; }
if [ "$run_qa" = all ]; then
  step qa pnpm -C app/desktop install --frozen-lockfile
  step qa pnpm -C app/desktop exec install-electron
  step qa fixtures
  step qa pnpm -C app/desktop qa:build
  step qa pnpm -C app/desktop qa
elif [ -n "$run_qa" ]; then
  tests=0 near=0 pick=() grep='' loads=''
  # Past that many, the nearest of them; any of them for a change with no screen of its own.
  if touched tests --count && { [ "$tests" -le $qa_most ] || touched near --near --most=$qa_most --count; }; then
    [ "$near" -eq 0 ] || pick=(--near --most=$qa_most)
    touched grep "${pick[@]}" --few=$qa_most && touched loads "${pick[@]}" --few=$qa_most --fixtures || grep=''
    if [ -z "$grep" ]; then
      echo "==> qa: no screen shows the change; if one shows something new, name it: pnpm -C app/desktop qa --grep '<screen>'"
    else
      read -ra loads <<<"$loads"
      echo "==> qa: at most $qa_most of the $tests screens' tests that show the change, the nearest; CI runs them all"
      step qa pnpm -C app/desktop exec install-electron
      # Only what the picked tests load.
      beside qa fixtures "${loads[@]}"
      beside qa pnpm -C app/desktop qa:build
      settle
      step qa qa_picked
    fi
  fi
elif [ ${#named[@]} -eq 0 ] && [[ " ${needed[*]} " == *" desktop "* && " ${needed[*]} " != *" qa "* ]]; then
  echo "==> qa: app/desktop changed; CI runs every screen"
fi

if [ -n "$mobile_pid" ]; then
  mobile_rc=0
  wait "$mobile_pid" || mobile_rc=$?
  mobile_pid=''
  cat "$tmp/mobile.log"
  if [ -s "$tmp/mobile.failed" ]; then
    while IFS= read -r line; do failed+=("$line"); done <"$tmp/mobile.failed"
  elif [ "$mobile_rc" -ne 0 ]; then
    failed+=("mobile: exit $mobile_rc")
  fi
fi

# The test files that failed only on the time limit, now that nothing runs beside them: here every failure counts.
if [ -s "$tmp/late" ]; then
  late=$(sort -u "$tmp/late" | tr '\n' ' ')
  for file in $late; do
    SQLITE_TMPDIR=${SQLITE_TMPDIR:-/var/tmp} step fleetd in_fleetd bun test "./$file"
  done
  echo "==> fleetd: ran past the time limit beside other tests, so again alone: $late"
fi

# For fleetd's pre-push gate, newest last: "<tree> <base> <check>" for each check that passed on the tree, or that an
# earlier pass covers (the plan's notes), and "<tree>" once every check the tree needs has. A check run on every call
# (reverts, the identifier check) that fails records none, and a run that fails anything never marks its tree whole: a
# later run that passes does.
ran=()
[ -n "$run_fleetd" ] && ran+=(fleetd)
[ -n "$run_engine" ] && ran+=(engine)
[ -n "$run_site" ] && ran+=(site)
[ -n "$run_desktop" ] && ran+=(desktop)
[ -n "$run_mobile" ] && ran+=(mobile)
[ -n "$run_qa" ] && ran+=(qa)
passed=()
for c in "${covered[@]}" "${ran[@]}"; do
  [[ " ${passed[*]} " == *" $c "* ]] || printf '%s\n' "${failed[@]}" | grep -q "^$c:" || passed+=("$c")
done
for f in "${failed[@]}"; do
  [[ " ${ran[*]} " == *" ${f%%:*} "* ]] || passed=()
done
{
  tail -n 199 "$marks" 2>/dev/null
  for c in "${passed[@]}"; do echo "$checked_tree $base $c"; done
} >"$tmp/checked"
whole=true
[ ${#failed[@]} -eq 0 ] || whole=false
for c in "${needed[@]}"; do grep -qxF "$checked_tree $base $c" "$tmp/checked" || { whole=false; missing+=" $c"; }; done
$whole && echo "$checked_tree" >>"$tmp/checked"
mv "$tmp/checked" "$marks"

took="in $((SECONDS / 60))m$((SECONDS % 60))s"
if [ ${#failed[@]} -gt 0 ]; then
  echo
  echo "${#failed[@]} failed:"
  printf '  %s\n' "${failed[@]}"
  echo "Not pushable yet: fix it and run scripts/check.sh again; what passed runs only for what the fix touches."
  echo "check.sh: failed $(printf '%s\n' "${failed[@]%%:*}" | awk '!seen[$0]++' | tr '\n' ' ')($took)"
  exit 1
fi
echo
if $whole; then
  echo "check.sh: pushable $checked_tree ($took)"
else
  echo "check.sh: passed ${ran[*]}; still to pass on $checked_tree:$missing ($took)"
fi
