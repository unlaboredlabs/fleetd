import { expect, test } from "bun:test";
import { posix } from "node:path";
import { COMMAND_BUILTINS, COMMAND_PROGRAMS } from "../src/managed/vm/programs.ts";
import { commandPlace as placeOf, pathsNamed } from "../src/shared/managed/placement.ts";

const programs = new Set("cd pwd echo cat head tail wc ls sed awk grep rg find sleep [ read git gh curl jq bun node python python3 bash command env timeout xargs".split(" "));
const none = new Set<string>();
const WORK = "/home/fleetd/work/a1";
const commandPlace = (command: string, box: ReadonlySet<string>, hooked: ReadonlySet<string>, heavy: boolean, cwd = WORK) => placeOf(command, box, hooked, heavy, cwd);

test("the entire command fits, including waits and scripts supplied as text", () => {
  for (const command of [
    "grep -r pattern lib | head -10", "git status -s; git diff --stat", "ls > list; cat list 2>/dev/null",
    "bun -e 'console.log(42)'", "python3 - <<'PY'\nprint('hello')\nPY\nls", "python -c 'print(3)'",
    "for x in red blue; do echo $x; done", "N=2 node -e 'process.exit(0)'", "timeout 5 rg apple",
    "echo $(git rev-parse HEAD)", "find . -name '*.md' | xargs -n 2 wc -w", "cat <<END > build.sh\nbun test\nEND",
    "git commit -m 'fix bun test; update docs'", "if [ -f README ]; then cat README; else echo missing; fi",
    "sleep 3 && echo ready", "echo ok # docker build", "while read item; do echo $item; done < list",
    "sed -n '2,9p' notes | awk '{print $2}'", "(cd docs && ls)", "{ pwd; } 2>&1",
    "gh run watch 123", "until curl -sf https://example.com | jq .ready; do sleep 2; done",
  ]) expect(commandPlace(command, programs, none, false), command).toBe("box");
});

test("git's reads with an option that only shapes the answer wake no computer", () => {
  for (const command of [
    "git status --short --branch && git log -5 --oneline", "git status -b --show-stash --ignore-submodules", "git diff --exit-code --ignore-cr-at-eol",
    "git diff --stat --stat-width=200 --stat-count=9 --stat-name-width=90 a b", "git diff --inter-hunk-context=3 --src-prefix=x/ --dst-prefix=y/ --no-relative a b",
    "git log --full-history --no-show-signature --committer=ann -- a", "git log --left-only --oneline a...b", "git log --right-only --oneline a...b",
    "git blame --line-porcelain a", "git ls-files --error-unmatch a", "echo HEAD | git cat-file --batch-check", "echo HEAD | git cat-file --batch",
    "git grep --extended-regexp --word-regexp --only-matching 'a|b'", "git grep --files-without-match a",
  ]) expect(commandPlace(command, programs, none, false), command).toBe("box");
  // These start a program, or write where they are told to.
  for (const command of ["git diff --ext-diff", "git diff --textconv", "git log --show-signature", "git grep --open-files-in-pager a", "echo HEAD | git cat-file --batch --filters"])
    expect(commandPlace(command, programs, none, false), command).toBe("computer");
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
  for (const action of ["commit", "push"]) {
    const command = `git status && git -C repo --no-pager ${action} | tail`;
    const hooks = new Set([action]);
    expect(commandPlace(command, programs, hooks, false)).toBe("computer");
    expect(commandPlace(command, programs, none, false)).toBe("box");
    expect(commandPlace("git log --grep=push", programs, hooks, false)).toBe("box");
    for (const quoted of [`'${action}'`, `"${action}"`, `\\${action}`, `${action[0]}"${action.slice(1)}"`]) {
      expect(commandPlace(`git ${quoted}`, programs, hooks, false), quoted).toBe("computer");
      expect(commandPlace(`git ${quoted}`, programs, none, false), quoted).toBe("box");
    }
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
    "time git log -5", "git status; time git log", "! time git log", "{ time cat a; } 2>&1", "2>&1 git log", "time 2>&1 git log", "(cat a) 2>&1\ntime git log", "echo $(date) > a.txt", "git log \\\n  --oneline -5", "[[ -f a ]] && cat a",
    "git status &> out", "diff <(ls a) <(ls b)", 'cat "$(git rev-parse --show-toplevel)/README.md"', "wc -l $(git ls-files $(ls))",
    "cat > a.txt << 'EOF'\nit's $(make)\nEOF\ngit status", "mkdir -p docs && printf 'hi\\n' > docs/a.md",
    "git add -A && git commit -m \"$(cat <<'EOF'\nfix: it's (now) `ok`; \"yes\" $(make)\n\nmore\nEOF\n)\" && git status",
    "awk '{s+=$1} END {print s/1000 \"s\"}' times", "awk 'NR<=5' a",
    "sed -i 's/make/test/g' a", "sed -i \"s|a/b|c|\" a", "sed '3,$d' a",
  ]) expect(commandPlace(command, box, none, false), command).toBe("box");
});

test("the commands of a real agent: its tests and scripts run on the computer, the rest in the box", () => {
  const box = new Set([...programs, "date", "mkdir", "cp", "wait", "sort", "diff"]);
  const place = (command: string) => commandPlace(command, box, none, false);
  for (const command of [
    "date +%T.%N; git status -sb; git log --oneline -3; git rev-parse origin/main; ls; cat package.json; cat CLAUDE.md README.md 2>/dev/null | head -80; git ls-files | grep -v node_modules | head -80; date +%T.%N",
    "date +%T.%N; wc -l src/core/*.ts test/*.ts; cat test/*.ts .github/workflows/check.yml; date +%T.%N",
    `grep -n "performance.now\\|Date.now" -r src test; node -e 'console.log(performance.now()+" ms so far")'; gh run list --repo o/r --limit 5`,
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

// Seen in a real run: setup had put a newer Bun on the computer, the box answered with its own, and the agent reported
// that setup had failed.
test("a command whose answer differs between the box and the computer goes to the computer", () => {
  const box = new Set([...COMMAND_PROGRAMS, ...COMMAND_BUILTINS]);
  for (const command of [
    // Which tools there are.
    "command -v bun", "command -V git", "which node", "type python3", "hash git", "whereis bun", "if command -v jq > /dev/null; then echo yes; fi",
    "bun --version", "bun -v", "node -v", "node --version", "python3 -V", "python3 --version", "git --version", "git version", "gh --version", "curl -V", "ls --version",
    "command -v bun; bun --version; ls -l /usr/local/bin/bun", "git status && node -v", 'echo "$(node -v)"', "python3.12 build.py",
    // The machine.
    "ps aux", "ss -ltnp", "df -h", "df -h .", "free -m", "nproc", "id", "whoami", "uname -a", "hostname", "uptime", "env", "env | grep NODE", "printenv PATH", "export -p", "set | head",
    "pgrep -f vite", "curl -s localhost:3000/health", "curl http://127.0.0.1:8080", "curl -sf http://[::1]:80/", "echo $PATH", 'echo "$NODE_ENV"', "ls $CARGO_HOME", "cat <<EOF\n$NODE_ENV\nEOF",
    // Files outside the folders kept in step.
    "ls /usr/local/bin", "cat /etc/os-release", "ls ~/.cargo", "ls ~", "cat $HOME/.npmrc", 'cat "${HOME}/.npmrc"', "find / -name node", "cat ../../../../etc/hosts", "cat ../a2/README.md", "cd .. && ls", "cd && ls", "cd - && ls",
    "cd docs && cat ../../x", "ls docs/../..", "cat < /etc/hosts", "cat </etc/hosts", "echo x > ~/note", "echo x >> /etc/hosts", "cat <<'EOF' > ../note\nx\nEOF", "grep -rn port /etc", "grep -e port /etc/hosts", "rg port ~/.config",
    "d=/usr/local/bin; ls $d", "for f in /etc/*; do cat $f; done", "[ -f /etc/hosts ] && echo yes", "[[ -d ~/.cargo ]] && echo yes", "test -x /usr/bin/bun", "git -C ../other log", "git worktree add ../other", "tar -xf a.tar -C/opt", "curl -o ~/x https://example.com",
    "gh pr create --title a --body-file ~/pr.md", "echo /usr/local/bin/*", "cat /proc/cpuinfo", "ls /home/fleetd/work/a2", "ls /home/fleetd/work", "cd $d; cat ../x", "ls ~root", "diff a <(ls /etc)", "PATH=node_modules/.bin:$PATH git log",
    "ssh -T git@github.com", "ls 'docs/'../..", "ls /tmp/../etc", "xargs cat < /etc/hosts", "find .. -name '*.md'", "awk '{print $1}' /etc/passwd", "sed -n '1,3p' ~/.bashrc", "jq .version /usr/lib/x.json",
    // Scripts given as text that need more than their language, or ask about the machine.
    `node -e "require('typescript')"`, "node -e 'import(\"zod\").then(console.log)'", "bun -e 'import { z } from \"zod\"; z'", "bun -e 'console.log(Bun.version)'", "node -p 'process.version'", "node -p process.versions.node", "node -e 'console.log(process.env.HOME)'",
    "node -e 'console.log(os.cpus().length)'", "node -e 'require(\"./dist/index.js\")'", "node -e 'require(\"child_process\").execSync(\"ls\")'", "node -e 'require(name)'", "node -e 'fetch(\"http://localhost\")'", 'node -e "console.log($x)"',
    "node -p 'require(\"fs\").readFileSync(\"/etc/hosts\", \"utf8\")'", "python3 -c 'import yaml'", "python3 -c 'import json, requests'", "python3 -c 'from numpy import array'", "python3 -c 'import sys; print(sys.version)'", "python3 -c 'import os; print(os.environ)'",
    "python3 -c 'import subprocess'", "python3 - <<'PY'\nimport json\nimport yaml\nPY", "python3 - <<'PY'\nprint(open('/etc/hosts').read())\nPY", "python3 <<PY\nprint('$x')\nPY", "python3 -c 'print(open(\"../../x\").read())'",
  ]) expect(commandPlace(command, box, none, false), command).toBe("computer");
});

test("a command that asks only about the folders kept in step stays in the box, whatever its text looks like", () => {
  const box = new Set([...COMMAND_PROGRAMS, ...COMMAND_BUILTINS]);
  for (const command of [
    "ls /tmp", 'cat "$TMPDIR/ci.log"', "tail -n 50 ~/.claude/projects/x/tool-results/a.txt", "ls ${TMPDIR}/x > $TMPDIR/y 2>/dev/null", `cat ${WORK}/a.txt`, "cd docs && cat ../README.md", "(cd docs/api && ls ..) && ls", "cd docs; cd ..; ls", "cat docs/../a.txt", 'ls "$PWD/src"', `cd ${WORK} && git status`,
    "f=a.txt; cat $f ${f}.old", "for f in a b; do cat src/$f/x; done", "while read -r a b; do echo $a $b; done < list", "export X=1; echo $X", "echo $? $#", "env X=1 git log", "head -c 100 /dev/urandom | base64",
    "grep -rn '/api/users' src", "grep -rn -e /api src", "grep -v ../x a", "rg '~/x' docs", "git commit -m 'drop ../x and /etc/y'", "git commit -am '~/x'", "git log --format='%h:/%s' HEAD~2..HEAD", "git show HEAD:docs/a.md", "git diff main...HEAD -- src", "gh api /repos/o/r/pulls", "gh pr comment 5 --body '/retest ../x'",
    "curl -s https://example.com/a/../b?next=/home", "curl -s https://localhost.example.com", "echo /usr/local/bin", 'echo "~/x"', "cut -d/ -f2 a", "cut -d / -f2 a", "tr / - < a", "basename /usr/x", "sort -V tags", "GIT_PAGER=cat git log -3", "git tag | sort -V", "find . -path './node_modules/*' -prune -o -name '*.ts'",
    "node -e 'console.log(JSON.parse(require(\"fs\").readFileSync(\"package.json\", \"utf8\")).version)'", "node -p 'require(\"./package.json\").version'", "bun -e 'console.log(await Bun.file(\"a.json\").json())'", "node -e 'process.exit(0)'",
    "python3 -c 'import json, sys; print(json.load(sys.stdin)[\"a\"])' < a.json", "python3 - <<'PY'\nimport json, re\nfrom pathlib import Path\nprint(json.loads(Path('a.json').read_text()))\nPY", "python3 -c 'import os; print(os.path.join(\"a\", \"b\"))'",
    "cat <<EOF > a\n$PWD\nEOF",
  ]) expect(commandPlace(command, box, none, false), command).toBe("box");
});

test("one read of a saved output from home names the same file and runs where the plain read does", () => {
  const box = new Set([...COMMAND_PROGRAMS, ...COMMAND_BUILTINS]);
  const long = "/home/fleetd/.claude/projects/-work/one/tool-results/b7.txt";
  const short = "/home/fleetd/.claude/projects/-work/tool-results/b8.txt";
  const task = "/tmp/claude-1000/-work/one/tasks/b1.output";
  for (const [prefix, read, output] of [
    ["cd ~ && ", `grep -c 7 ${long}`, long],
    ["cd ~ && ", `grep -c out-of-memory ${long}`, long],
    ["cd ~ && ", `grep -m 1 error ${long}`, long],
    ["cd /home/fleetd && ", `grep -n "a b" '${task}'`, task],
    ["cd ~&&", `cat ${short.replace("/home/fleetd", "~")}`, short],
    ["cd ~ && ", `head -n 10 "${long}"`, long],
    ["cd ~ && ", `tail -3 ${task}`, task],
    ["cd ~ && ", `wc -l ${long}`, long],
    ["cd ~ && ", `rg -n error ${long}`, long],
    ["cd ~ && ", `ls -lh ${long}`, long],
    ["cd ~ && ", `jq -r .text ${long}`, long],
    ["cd ~ && ", `sed -n '2,9p' ${long}`, long],
  ] as const) {
    const command = prefix + read;
    expect(pathsNamed(command, box, WORK), command).toContain(output);
    expect(pathsNamed(command, box, WORK), command).toEqual(pathsNamed(read, box, WORK));
    expect(commandPlace(command, box, none, false), command).toBe("box");
  }
  const folder = posix.dirname(long);
  const relative = `cd ${folder} && grep -c 7 b7.txt`;
  expect(pathsNamed(relative, box, WORK)).toContain(long);
  expect(commandPlace(relative, box, none, false)).toBe("box");
});

test("starting in the home grants no other command or file to the box", () => {
  const box = new Set([...COMMAND_PROGRAMS, ...COMMAND_BUILTINS]);
  const output = "/home/fleetd/.claude/projects/-work/one/tool-results/b7.txt";
  const read = `grep -c 7 ${output}`;
  for (const prefix of [
    "cd ~ && cd /tmp &&", "cd . && cd ~ &&", "cd $HOME &&", 'cd "$HOME" &&', "cd $(pwd)/../.. &&",
    "cd ~ ||", "cd ~ ;", "cd ~ |", "cd ~/.cache &&", "cd /opt/tools &&", "cd ~/work/.. &&",
  ]) expect(commandPlace(`${prefix} ${read}`, box, none, false), prefix).toBe("computer");
  for (const command of [
    `grep -c 7 .claude/projects/-work/one/tool-results/b7.txt`, `cat ${output}/../../other`, "cat ~/.npmrc", "cat ~/.claude/projects/-work/one.jsonl",
    `grep -m count error ${output}`, `grep -fpatterns ${output}`, `grep -f patterns ${output}`, `grep '-fpatterns' ${output}`, `ls -I ${output}`, `cat -- -n ${output}`, `cat other ${output}`, `cat ${output} > copy`, `cat ${output} | head`, `${read} && ls`, `grep "$(pwd)" ${output}`,
    `rm ${output}`, `sed -i '1d' ${output}`, `make ${output}`, `grep -R x ${output}`, `rg --pre cat x ${output}`,
  ]) expect(commandPlace(`cd ~ && ${command}`, box, none, false), command).toBe("computer");
  expect(commandPlace(`cd ~ && git commit -F ${output}`, box, new Set(["commit"]), false)).toBe("computer");
  expect(commandPlace(`cd ~ && ${read}`, box, new Set(["links"]), false)).toBe("computer");
  expect(commandPlace(`cd ~ && ${read}`, box, none, true)).toBe("computer");
  for (const inventory of [["cd"], ["grep"]]) expect(commandPlace(`cd ~ && ${read}`, new Set(inventory), none, false)).toBe("computer");
});

test("a Python line that reads a file by its full path stays in the box, one that asks for the home doesn't", () => {
  const box = new Set([...COMMAND_PROGRAMS, ...COMMAND_BUILTINS]);
  for (const path of [`${WORK}/x`, "/home/fleetd/.claude/projects/p/tool-results/a.txt"]) {
    const command = `python3 -c "print(len(open('${path}').read()))"`;
    expect(commandPlace(command, box, none, false, WORK), command).toBe("box");
  }
  for (const command of ["python3 -c 'from pathlib import Path; print(Path.home())'", "python3 -c 'from pathlib import Path; h = Path.home; print(h())'", `python3 -c "print(open('/home/fleetd/.npmrc').read())"`]) expect(commandPlace(command, box, none, false, WORK), command).toBe("computer");
});

test("git runs in the box only with what is known to be the same there", () => {
  const box = new Set([...COMMAND_PROGRAMS, ...COMMAND_BUILTINS]);
  for (const command of [
    // The home's settings, keys and aliases, and programs that the box hasn't.
    "git config --global --get user.name", "git config --get user.email", "git config user.email", "git config --global user.name x", "git config -l", "git config --system -l", "git config --local -e", "git lfs version", "git lfs track", "git lfs pull", "git st", "git flow init", "git credential fill", "git var GIT_AUTHOR_IDENT", "git help log", "git init x", "git clone https://github.com/o/r",
    "git commit -S -m x", "git commit -qSm x", "git commit --gpg-sign -m x", "git tag -s v1", "git tag -u me v1", "git tag -v v1", "git tag --verify v1", "git tag -lv v1", "git log --show-signature", "git log --format='%h %G?'", "git log --format=%GK", "git verify-commit HEAD", "git push --signed",
    // Options that start a program, and any that isn't known.
    "git grep -O x", "git grep --open-files-in-pager=less x", "git diff --ext-diff", "git fetch --upload-pack=./up", "git push --receive-pack ./up", "git ls-remote --exec=x origin", "git archive --remote=x HEAD", "git log --some-new-option",
    "git -c core.pager=x log", "git -c alias.x='!make' x", "git -C ../other status", "git -C /usr/src/x log", "git -C ~/tools status", "GIT_DIR=/x git status", "GIT_CONFIG_GLOBAL=x git status", "GIT_SSH_COMMAND=x git fetch", "git maintenance run", "git filter-branch x",
    // What brings in files of another commit, a stash or a patch, and with them maybe the first that Git LFS writes.
    "git checkout assets", "git checkout -", "git checkout assets -- big.dat", "git checkout -b x origin/assets", "git switch assets", "git switch -c x assets", "git merge assets", "git pull", "git pull origin assets", "git reset --hard assets", "git reset -q --hard HEAD~1", "git cherry-pick assets", "git revert HEAD",
    "git restore --source assets -- .", "git restore --source=assets .", "git restore -s assets .", "git stash pop", "git stash apply", "git worktree add docs/x", "git am x.patch", "git apply x.patch", "a=assets; git checkout $a", "git 'checkout' assets",
  ]) expect(commandPlace(command, box, none, false, WORK), command).toBe("computer");
  for (const command of [
    "git status", "git status -sb --porcelain", "git diff --stat main...HEAD -- src", "git diff -U3 --cached", "git log --oneline -5", "git log -S needle --format='%h %s' --since=yesterday", "git log -Sneedle", "git show HEAD:a.txt", "git show --name-only HEAD", "git add -A", "git add -u docs", "git commit -qam 'Say it'", "git commit -m '-S and %G' -m --odd",
    "git commit -F - <<'E'\nx\nE", "git -C docs log -1", "git --no-pager log -3", "git -c color.ui=never diff", "git config --local --get core.hooksPath", "git config --local x.y z", "git fetch -q origin main", "git push -u origin HEAD", "git push --force-with-lease", "git checkout -b x", "git switch -c x", "git stash push -u -m x", "git merge-base HEAD origin/main",
    "git rev-parse --show-toplevel", "git rev-parse --verify HEAD", "git branch -v", "git rev-parse --abbrev-ref HEAD", "git ls-files -co --exclude-standard", "git tag -l 'v*'", "git blame -L 1,5 a.txt", "git grep -nE 'a|b' -- src", "git reset --hard", "git reset --hard HEAD -q", "git reset HEAD~1", "git checkout -- a.txt", "git checkout .", "git restore a.txt", "git stash list", "git remote -v", "GIT_PAGER=cat git log",
  ]) expect(commandPlace(command, box, none, false, WORK), command).toBe("box");
  for (const command of ["git status", "git log -1", "git -C docs diff", "cd docs && git add ."]) expect(commandPlace(command, box, new Set(["git"]), false, WORK), command).toBe("computer");
  expect(commandPlace("ls", box, new Set(["git"]), false, WORK)).toBe("box");
});

test("an option that leaves the folders kept in step, or asks for the home's settings, goes to the computer", () => {
  const box = new Set([...COMMAND_PROGRAMS, ...COMMAND_BUILTINS]);
  for (const command of [
    "rg --files /home/fleetd/tools", "rg --files /usr/share", "rg --files ../a2", "rg --ignore-file x y", "rg -f words src", "rg -L x", "rg --pre ./x y", "RIPGREP_CONFIG_PATH=.rg rg x", "grep -f /etc/words a", "grep -R x .", "grep -rR x .", "grep --dereference-recursive x .",
    "ls -L", "ls -laL docs", "du -shL .", "du --files0-from=list", "wc --files0-from=list", "sort --files0-from=list", "sort --compress-program=./x a", "split --filter='./x' a", "cp -rL docs x", "diff -r a b", "diff -ur a b", "stat -f .", "sha256sum -c sums", "md5sum --check sums",
    "tar czhf x.tgz docs", "tar -T list -cf x.tar", "tar -cf x.tar --files-from=list", "tar -I ./x -xf a", "tar xf a --to-command=./x", "zip -r x.zip docs", "curl -K c https://example.com", "curl -sSn https://example.com", "curl --netrc https://example.com", "curl --config c", "CURL_HOME=. curl https://example.com",
    "jq 'import \"a\" as a; .' x", "jq -f x.jq a", "sed -f x a", "awk -f x a", "find -L . -name x", "XDG_CONFIG_HOME=. gh pr list", "NODE_OPTIONS='-r ./x' node -p 1", "PYTHONPATH=. python3 -c 'print(1)'",
    "gh auth status", "gh auth token", "gh config list", "gh alias list", "gh extension list", "gh pr checkout 5", "gh pr merge 5", "gh repo clone o/r", "gh own-extension", "gh pr 'checkout' 5", "grep \"--version\"",
    "declare -x", "declare", "declare -p HOME", "typeset", "[ -v CI ]", "test -v CI", "[[ -v CI ]]", "kill 1234", "lsattr a", "mkfifo x", "infocmp", "scalar list",
  ]) expect(commandPlace(command, box, none, false, WORK), command).toBe("computer");
  for (const command of [
    "rg --files", "rg --files src", `rg --files ${WORK}/src`, "rg -n /api src", "grep -rn --files-with-matches /api src", "grep -rl x .", "grep -L x a", "wc -L a", "ls -la", "ls -lh docs", "du -sh docs", "cp -r docs x", "diff -u a b", "stat -c %s a", "stat --format=%s a", "sha256sum a", "sort -rn a", "split -l 5 a", "tar czf x.tgz docs", "tar -xzf x.tgz -C docs", "tar tf x.tgz",
    "curl -sSfL https://example.com", "curl -s -o x -H 'Name: n' https://example.com", "gh pr list", "gh pr view 5 --json title", "gh api repos/o/r/pulls", "gh run view 5 --log-failed", "declare -i x=1", "declare x=1", "[ -f a ]", "[[ -n a ]]", "set -euo pipefail", "FOO=1 git log",
  ]) expect(commandPlace(command, box, none, false, WORK), command).toBe("box");
});

test("another spelling of a word changes nothing, and a script with something the shell fills in can't be told", () => {
  const box = new Set([...COMMAND_PROGRAMS, ...COMMAND_BUILTINS]);
  for (const command of ["gh pr create --title a '--body-file' ~/pr.md", "node -p p'rocess.versions.node'", `python3 -c "print(open('$HOME/x').read())"`, `python3 -c 'print(open("'"$HOME"'/.npmrc").read())'`, `x=a; node -p "'$x'"`,
    String.raw`python3 -c "print(open(\"/etc/os-release\").read())"`, String.raw`bun -e "console.log(await Bun.file(\"/etc/hostname\").text())"`,
    "grep -rn -- '--frozen-lockfile' /opt/tool", "grep -rn -- --frozen-lockfile /opt/tool", "rg -- '-n' /etc", "jq -- '-r' /etc/x.json"]) expect(commandPlace(command, box, none, false, WORK), command).toBe("computer");
  for (const command of [`python3 -c 'print("'"'"'")'`, `python3 -c "print('\\$5')"`, `node -p '"$HOME"'`, `node -e "console.log('a')"`, String.raw`python3 -c "print(open(\"a.txt\").read(), '\\n')"`, "grep -rn -- '-/api' src"]) expect(commandPlace(command, box, none, false, WORK), command).toBe("box");
});

test("a command says each path it names, and goes to the computer where a link on one leads elsewhere", () => {
  const box = new Set([...COMMAND_PROGRAMS, ...COMMAND_BUILTINS]);
  const named = (command: string) => [...new Set(pathsNamed(command, box, WORK).map((path) => posix.resolve(path)))];
  expect(named("cd docs && cat ../a.txt b* {c,d}.md > e; echo /etc/f; node -p 'require(\"./g.json\")'").filter((path) => !/[{}>]|\/d\.md$|\/c$|\/-/.test(path)).sort()).toEqual(["a.txt", "docs", "docs/*.md", "docs/b*", "docs/e", "docs/g.json"].map((path) => `${WORK}/${path}`));
  for (const command of ["cat a.txt", "cd docs && cat ../a.txt", `ls ${WORK}/a.txt`, "x=a.txt; cat $x", "echo 1 > a.txt", "sort -oa.txt b", "git add a.txt", "grep -n -- '--frozen-lockfile' a.txt", String.raw`python3 -c "print(open(\"a.txt\").read())"`]) expect(named(command), command).toContain(`${WORK}/a.txt`);
  for (const command of ["cat b.txt", "echo a.txt", "git commit -m a.txt"]) expect(named(command), command).not.toContain(`${WORK}/a.txt`);
  expect(commandPlace("cat a.txt", box, new Set(["links"]), false, WORK)).toBe("computer");
});

test("a ~ after = or a redirect sign is the home", () => {
  const box = new Set([...COMMAND_PROGRAMS, ...COMMAND_BUILTINS]);
  for (const command of ["d=~/.bun/bin; ls $d", "CFG=~/.npmrc; cat $CFG", "OUT=~/report.md; echo done > $OUT", "export D=~/.bun; ls $D/bin", "echo x >~/note", "echo x >>~/.bashrc", "cat <~/.npmrc", "ls 2>~/err.log", 'echo "x">~/note', "echo x>~/note", "echo x>/etc/note"]) expect(commandPlace(command, box, none, false, WORK), command).toBe("computer");
  for (const command of ["at=HEAD~2; git log $at", 'echo x >"~/note"', "[[ a =~ b ]] || echo no", "echo '<a>'>/tmp/a.html"]) expect(commandPlace(command, box, none, false, WORK), command).toBe("box");
});

test("a bot's home is kept in step, and a command that runs outside of what is goes to the computer", () => {
  const bot = (command: string) => commandPlace(command, programs, none, false, "/home/fleetd/src/app");
  for (const command of ["cat ~/.config/auth", "cd && ls", "ls ..", 'cat "$HOME/x"']) expect(bot(command), command).toBe("box");
  for (const command of ["cat ../../../x", "ls /usr", "ls ~root"]) expect(bot(command), command).toBe("computer");
  for (const cwd of ["/usr/local/bin", "/home/fleetd", "/"]) expect(commandPlace("ls", programs, none, false, cwd), cwd).toBe("computer");
  expect(commandPlace("cat ../README.md", programs, none, false, `${WORK}/docs`)).toBe("box");
  expect(commandPlace("ls", programs, none, false, "/tmp/a")).toBe("box");
});
