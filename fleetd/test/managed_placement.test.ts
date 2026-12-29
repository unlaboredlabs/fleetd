import { expect, test } from "bun:test";
import { commandPlace } from "../src/shared/managed/placement.ts";

const programs = new Set("cd pwd echo cat head tail wc ls sed awk grep rg find sleep [ read git gh curl jq bun node python python3 bash command env timeout xargs".split(" "));
const none = new Set<string>();

test("the entire command fits, including waits and scripts supplied as text", () => {
  for (const command of [
    "grep -r pattern lib | head -10", "git status -s; git diff --stat", "ls > list; cat list 2>/dev/null",
    "bun -e 'console.log(42)'", "python3 - <<'PY'\nprint('hello')\nPY\nls", "python -c 'print(3)'",
    "for x in red blue; do echo $x; done", "N=2 node -e 'process.exit(0)'", "timeout 5 rg apple",
    "echo $(git rev-parse HEAD)", "find . -name '*.md' | xargs -n 2 wc -w", "cat <<END > build.sh\nbun test\nEND",
    "git commit -m 'fix bun test; update docs'", "if [ -f README ]; then cat README; else echo missing; fi",
    "sleep 3 && echo ready", "command -v bun", "echo ok # docker build", "while read item; do echo $item; done < list",
    "sed -n '2,9p' notes | awk '{print $2}'", "(cd docs && ls)", "{ pwd; } 2>&1", "bun --version",
    "gh run watch 123", "until curl -sf https://example.com | jq .ready; do sleep 2; done",
  ]) expect(commandPlace(command, programs, none, false), command).toBe("box");
});

test("one missing name, script file or uncertainty sends the whole command to the computer", () => {
  for (const command of [
    "cd app && bun test unit.ts 2>&1 | tail", "python3 build.py", "./check.sh", "for x in red blue; do bun x $x; done",
    "timeout 60 bun run lint", 'echo "$(npm test)"', "find . -exec tsc {} +", "cat <<END > build.sh\nbun test\nEND\nbash build.sh",
    "docker ps", "$TOOL check", "list() { ls; }; list", "make", "bun install", "bun run dev", "node script.js", "bun file.ts",
    "echo 'unclosed", "echo \"unfinished", "", "ls && env DEBUG=1 npm ci", "echo $(bun test)", "ls | xargs npm",
    "cat <<EOF\n$(make)\nEOF", "cat <<EOF\ncontent", "ls; git $ACTION", "echo ok & npm run build", "$(echo make)", "cat <<EOF; bun run x\nEOF",
  ]) expect(commandPlace(command, programs, none, false), command).toBe("computer");
});

test("only the relevant git hook matters, even with git options or earlier commands", () => {
  for (const action of ["commit", "push", "merge"]) {
    const command = `git status && git -C repo --no-pager ${action} | tail`;
    const hooks = new Set([action]);
    expect(commandPlace(command, programs, hooks, false)).toBe("computer");
    expect(commandPlace(command, programs, none, false)).toBe("box");
    expect(commandPlace("git log --grep=push", programs, hooks, false)).toBe("box");
  }
});

test("the inventory and ownership belong to the caller", () => {
  expect(commandPlace("ls", none, none, false)).toBe("computer");
  expect(commandPlace("ls", programs, none, true)).toBe("computer");
  expect(commandPlace("gh run watch 123", programs, none, true)).toBe("computer");
});

test("uncertain quoting or a fragment after a substitution cannot hide a later command", () => {
  for (const command of [
    "echo https://example.org/$(git rev-parse HEAD)#diff && bun test",
    "echo $'don\\'t break' && bun test # can't skip",
  ]) expect(commandPlace(command, programs, none, false), command).toBe("computer");
});

test("tool lookups need every target in the inventory", () => {
  const box = new Set([...programs, "which", "type", "hash"]);
  for (const lookup of ["command -v", "command -V", "type", "hash", "which"]) {
    expect(commandPlace(lookup + " git bun", box, none, false)).toBe("box");
    for (const target of ["cargo", "git docker", "$TOOL", ""]) {
      expect(commandPlace(lookup + " " + target, box, none, false)).toBe("computer");
    }
  }
});

test("an installed command can still run another program or a script file", () => {
  const box = new Set([...programs, "dash", "rbash", "ash", "ksh", "trap", "enable", "fc"]);
  for (const command of [
    "git bisect run bun test", "git -C lib rebase -x 'make' main", "git rebase --exec=make main",
    "git submodule foreach git push", "rg --pre pdftotext hello", "rg --pre=convert pattern",
    "sed -f clean.sed file", "awk -f lint.awk file", "jq -f filter.jq data", "sed -nfclean.sed",
    "echo 'bun test' | xargs env", "echo push | xargs git", "echo make | xargs timeout 5",
    "echo make | xargs command", "echo -exec make {} + | xargs find .",
    "dash build.sh", "rbash run.sh", "ash -c make", "ksh check", "trap 'bun test' EXIT", "enable -f file name", "fc",
  ]) expect(commandPlace(command, box, new Set(["push"]), false), command).toBe("computer");
});

test("search and editing options must be literal and known", () => {
  for (const command of [
    'opt=--pre; rg "$opt" convert text', 'opt=-f; sed "$opt" a.sed file', 'opt=-f; awk "$opt" a.awk file',
    'opt=-f; jq "$opt" a.jq file', "sed --fi=a.sed file", "jq --from-file=filter.jq input",
    "awk -E lint.awk", "awk -i helpers '{print}'", "awk --include=helpers '{print}'",
    "rg --unknown text", "sed '-f' file", "jq \"-f\" file", "rg --p''re convert", "sed -\\f file",
    "rg $flags text", "rg ${opt} text", "rg $(echo --pre) convert", "rg * text", "rg -? text",
    'find . "$opt" make', "find . -e''xec make {} +", "find . -delete",
    "sed 'e make' file", "sed 's/a/b/e' file", "sed -n 'w result' file", "sed -e '1p' -e 'e make' file",
    "awk '{system($0)}'", "awk '{print | cmd}'", "awk 'cmd | getline'", "awk '{print > file}'",
  ]) expect(commandPlace(command, programs, none, false), command).toBe("computer");
  for (const command of [
    "rg -n -g '*.ts' 'a|b' src", "sed -n '45,80p' file", "awk '{print $NF}' file", "jq -r '.[] | .name' data",
    "find . -maxdepth 2 -type f -name '*.ts'",
  ]) expect(commandPlace(command, programs, none, false), command).toBe("box");
});

test("light work stays in the box however its time is taken and its text is given", () => {
  const box = new Set([...programs, "date", "printf", "diff", "mkdir", "test"]);
  for (const command of [
    'echo "$(date +%T) start"; cat README.md', "echo \"[$(date '+%H:%M:%S')]\"; git status", 'echo "$(date +"%T")"; ls',
    's=$(date +%s%N); cat a; e=$(date +%s%N); echo "$(( (e-s)/1000000 )) ms"', "cat a; echo $(( ($(date +%s%N)-s)/1000000 ))",
    "time git log -5", "git status; time git log", "! time git log", "bun -v", "{ time cat a; } 2>&1", "2>&1 git log", "time 2>&1 git log", "(cat a) 2>&1\ntime git log", "echo $(date) > a.txt", "git log \\\n  --oneline -5", "[[ -f a ]] && cat a",
    "git status &> out", "diff <(ls a) <(ls b)", 'cat "$(git rev-parse --show-toplevel)/README.md"', "wc -l $(git ls-files $(ls))",
    "cat > a.txt << 'EOF'\nit's $(make)\nEOF\ngit status", "mkdir -p docs && printf 'hi\\n' > docs/a.md",
    "git add -A && git commit -m \"$(cat <<'EOF'\nfix: it's (now) `ok`; \"yes\" $(make)\n\nmore\nEOF\n)\" && git status",
    "node -v; python3 -V", "awk '{s+=$1} END {print s/1000 \"s\"}' times", "awk 'NR<=5' a",
    "sed -i 's/make/test/g' a", "sed -i \"s|a/b|c|\" a", "sed '3,$d' a",
  ]) expect(commandPlace(command, box, none, false), command).toBe("box");
});

test("the commands of a real agent: its tests and scripts run on the computer, the rest in the box", () => {
  const box = new Set([...programs, "date", "nproc", "mkdir", "cp", "wait", "sort", "diff"]);
  const place = (command: string) => commandPlace(command, box, none, false);
  for (const command of [
    "date +%T.%N; git status -sb; git log --oneline -3; git rev-parse origin/main; ls; cat package.json; cat CLAUDE.md README.md 2>/dev/null | head -80; node -v; nproc; git ls-files | grep -v node_modules | head -80; date +%T.%N",
    "date +%T.%N; wc -l src/core/*.ts test/*.ts; cat test/*.ts .github/workflows/check.yml; date +%T.%N",
    `grep -n "performance.now\\|Date.now" -r src test; node -e 'console.log(os.availableParallelism()+" MB free")'; gh run list --repo o/r --limit 5`,
    `gh run view 5 --repo o/r --log > "$TMPDIR/ci.log"; grep -oE "✔ .*\\(([0-9.]+)ms\\)" "$TMPDIR/ci.log" | sed -E 's/.*\\(([0-9.]+)ms\\)/\\1/' | awk '{s+=$1} END {print "sum of tests", s/1000 "s"}'; gh repo view o/r --json visibility -q .visibility`,
    `git add a b && git commit -q -F - <<'E'\nRun it's tests\n\nTwo \`now\` run.\nE\ncat > "$TMPDIR/pr.md" <<'E'\n\`npm test\` takes 36 s.\nE\ngit push -u origin HEAD 2>&1 | tail -3; gh pr create --draft --title "Make it 45% faster" --body-file "$TMPDIR/pr.md"; git status -sb | head`,
  ]) expect(place(command), command).toBe("box");
  for (const command of [
    `npm ci 2>&1 | tail -8; { time npm test; } > "$TMPDIR/before.log" 2>&1; echo "exit $?"`,
    `mkdir -p "$TMPDIR/p1"; node --cpu-prof --cpu-prof-dir="$TMPDIR/p1" test/maths.test.ts > "$TMPDIR/p1.log" 2>&1 & wait`,
    `for c in 2 3; do ( time node --test --test-concurrency=$c "test/*.test.ts" ) > "$TMPDIR/c$c.log" 2>&1; done`,
    `python3 - <<'E'\nprint(1)\nE\ncat > "$TMPDIR/cmp.ts" <<'E'\n1\nE\nfor i in 1 2; do node "$TMPDIR/cmp.ts" "$PWD/src"; done; git diff --stat`,
    `( time npm run check ) > "$TMPDIR/after.log" 2>&1; diff <(grep '^✔' a | sort) <(grep '^✔' b | sort) && echo same`,
    `one(){ ( cd "$2"; time node test/maths.test.ts >/dev/null ) 2>&1; }\none old "$TMPDIR/old" 0 & wait`,
    `cd "$TMPDIR/old" && ( node --test "test/*.test.ts" ) > "$TMPDIR/before2.log" 2>&1`,
  ]) expect(place(command), command).toBe("computer");
});

test("no quote, substitution or redirection hides a command that could run code of the repository", () => {
  for (const command of [
    'echo "$(date)" && npm test', "echo $(( $(make) ))", 'echo "$(( a[$(make)] ))"', "[[ $(make) ]]", "[[ -f a ]] && make", "time ./run.sh",
    "timeout 5 time git status --short", "TIMEFORMAT=%R time git status", "git ls-files | time head -n 10", "git ls-files |\ntime head", "2>&1 time git status --short", "! 2>&1 time git log", "time 2>&1 time git log",
    "bun -v x --no-install tsc --noEmit", "bun --version x tsc",
    "$(echo ./run.sh)", '"$(echo ./run.sh)" x', "env $(echo ./run.sh)", 'bash -c "$(cat run.sh)"', "cat <(make)", 'echo "$(echo "$(make)")"',
    "$(cat <<'EOF'\nmake\nEOF\n)", "echo '$(echo ' ; make ; echo ')'", "echo '$(ls' '' ; make '' ')'", "echo $(date)\nmake", "echo # $(ls\nmake\necho )",
    "echo '$(cat <<'EOF'\nx'\nmake\necho 'y\nEOF\n)'", "echo '\"$(cat <<'EOF'\nx'\nmake\necho 'y\nEOF\n)\"'", "echo \"$(cat <<'EOF'\nx\nEOF\nmake\nEOF\n)\"",
    "&> cat ./run.sh", "cat\\\n/../run.sh", "git log \\\n && make", "cat << EOF\n$(date) $(make)\nEOF", 'rg "$(echo --pre)" sh', 'find . "$(echo -delete)"', "git $(echo bisect) run make",
    "sed -i 's/a/b/e' a", "sed -i 's/a/b/w out' a", "sed 's/a/b/;e make' a", "sed -i \"s/a/$x/\" a", "sed -i -f edit.sed a",
    "python3 -v build.py", "awk 'BEGIN{system(\"make\")}'", "awk 'BEGIN{\"make\"|getline}'", "awk '@load \"make\"'", "awk 'BEGIN{sys\\\ntem(\"make\")}'",
  ]) expect(commandPlace(command, new Set([...programs, "date"]), none, false), command).toBe("computer");
  const commit = "git commit -m \"$(cat <<'EOF'\nfix\nEOF\n)\"";
  expect(commandPlace(commit, programs, new Set(["commit"]), false)).toBe("computer");
});
