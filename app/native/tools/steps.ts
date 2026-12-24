// Writes crates/ui/src/screens/panel/steps.json: what today's app says of a few thousand steps, which the native app's
// own words are held against. Run from app/native: bun tools/steps.ts
import { writeFileSync } from "node:fs";
import { actionLabel, browserFailed, browserPart, commandSaid, openedTitle, pageName } from "../../desktop/src/shared/steps";

const cross = (...of: string[][]): string[] => of.reduce((all, next) => all.flatMap((a) => next.map((b) => a + b)), [""]);

const whole = [
  "", " ", ";", "2>", "2>&1", "&&", "| head", "$(date)", "`which rg`", "(cd app && bun test)", "{ ls; }", "! grep -q x y", "ab", "A=1", "A=1 B=2 make", "=x", "'", '"unclosed cargo test',
  "cd app/desktop && bun run typecheck 2>&1 | tail -20", "cd app; ls -la; cat package.json", "git status --short; git diff --stat", "git -C ../x log --oneline -5", "git log --oneline | head -3",
  "sleep 5", "sleep 5 && cargo test", "echo hi", "echo hi; sleep 1", "echo done > out/log.txt", "printf '%s' x >> notes.md", "date", "cat > notes.md <<'EOF'\nrm -rf /\ngit push\nEOF", "cat <<EOF\nhi\nEOF\ncargo build",
  "cat > a.md <<-'X-Y'\n  body\n  X-Y\nls", "cat <<\"E\" | tee b.md\nx\nE", "python3 - <<'PY'\nimport os\nPY\ngit commit -m done", "bash <<'S'\ncargo test\nS", "cat <<< word", "x=$(cat a.txt) && echo $x", "echo `cat a.txt`",
  "for f in *.rs; do rustfmt $f; done", "for i in 1 2 3; do curl -s https://example.com/$i; sleep 1; done", "if [ -f a.txt ]; then cat a.txt; else touch a.txt; fi", "while true; do ps aux; sleep 2; done", "until curl -sf localhost:3000; do sleep 1; done", "case x in a) ls;; esac",
  "[ -n \"$X\" ] && echo set", "[[ -d x ]] || mkdir x", "test -f a && rm a", "export A=1; bun dev", "set -euo pipefail; make", "source .env && node server.js", ". ./env.sh; go run .", "pushd x; make test; popd",
  "ab(){ agent-browser --session s \"$@\"; }; ab open https://example.com/a; ab click @e3", "ab () { agent-browser \"$@\"; }\nab fill 'text=Name' Ada", "run() { cargo test; }; run", "f(){ :; }; f", "9x(){ ls; }; 9x", "a-b(){ git status; }; a-b", "function g { ls; }; g",
  "env -u A B=1 timeout 60 cargo test -p ui", "sudo apt-get install -y jq", "timeout -k 5 30s bun test a.test.ts", "nohup bun run dev > /tmp/log 2>&1 &", "nice cargo build --release", "fleetd-heavy cargo clippy", "command -v rg", "exec bash", "time make all", "stdbuf ls",
  "ls 2>/dev/null", "ls > /dev/null 2>&1", "ls &> all.log", "ls >& x", "cat a.txt > b.txt", "cat a.txt >b.txt 2>err.txt", "cat a 2> b", "cat < in.txt", "sort <in.txt >out.txt", "echo a >", "wc -l < x.rs", "echo x >>a.md && cat a.md", "cat a.rs b.rs a.rs", "cat src/a.rs lib/a.rs", "cat $FILE", "cat ${DIR}/a.txt", "cat *.ts", "cat 'a b.txt'", "cat file", "cat -n src/x.ts | sed -n 1,5p",
  "sed -n 1,80p src/lib.rs", "sed -n '1,80p' src/lib.rs src/main.rs", "sed -i 's/a/b/' x.ts", "sed -i.bak -e s/a/b/ x.ts y.ts", "sed -e s/a/b/ x.ts", "sed 1,5p", "sed -i s/a/b/", "awk '{print $1}' a.csv", "awk -f p.awk a.csv", "jq . package.json", "jq -r '.a/b' x.json", "head -50 a.log", "tail -f a.log b.log", "tail -5", "diff a.ts b.ts", "stat /etc/hosts", "xxd a.bin", "file ./a", "nl a.rs", "bat README.md",
  "rg -n foo src", "rg 'a.*b'", "rg \"State of play\" -g '*.rs'", "grep -rn 'fn main' .", "grep", "ag needle", "rg --files | grep x", "git grep foo", "rg ünïcode", "rg 'a, b'", "rg 'x'\\''s'", `rg '${"w".repeat(33)}'`, `rg '${"w".repeat(32)}'`, "find . -name '*.ts' | xargs rm", "fd x", "ls", "tree -L 2", "du -sh .",
  "rm -rf node_modules", "rm a.txt", "rm a.txt b.txt", "rmdir x/y", "mv a.txt b.txt", "mv a b", "cp a.txt b/", "cp -r src dst", "rsync -a a/ b/", "tee a.log", "ls | tee a.log", "touch a.txt", "touch a.txt b.txt", "touch a", "chmod +x run.sh", "ln -s a b", "chown x y",
  "curl -s https://api.example.com/v1/x | jq .", "curl -H 'A: b' http://localhost:8080/health", "curl $URL", "wget https://www.example.org/a.tgz", "curl -o a.zip https://user@files.example.com/a.zip", "xh get example.com", "http://x", "https://example.com",
  "ssh devbox uptime", "ssh me@devbox.example 'cd x && ls'", "scp a.txt me@devbox:/tmp", "ssh -p 22 devbox", "ssh", "docker build -t x .", "docker compose up -d", "podman run x", "docker ps", "kill 123", "pkill -f vite", "ps aux | grep bun", "lsof -i :3000", "systemctl --user status x", "df -h", "journalctl -n 5",
  "mac sim start", "mac run xcodebuild", "ffmpeg -i a.mov b.mp4", "convert a.png b.jpg", "tar xzf a.tgz", "unzip a.zip", "fleetd", "fleetd status", "fleetd -v", "xcodebuild -scheme x test", "xcodebuild build", "./gradlew assembleDebug", "gradle test",
  "pip install x", "pip3 list", "brew install jq", "brew upgrade", "apt list", "which bun", "man ls", "type x", "whereis x", "help", "rg --help", "cargo help", "git -h", "bun --help", "agent-browser --help", "agent-browser skills get core",
  "make", "make all", "make build", "make test", "make lint", "make deploy", "make -j8", "cargo", "cargo test -p ui panel", "cargo run -p app", "cargo build", "cargo check", "cargo clippy --all", "cargo fmt --check", "cargo add x", "cargo bench", "go vet ./...", "go get x", "go", "tsc --noEmit", "tsc-rs", "mypy .", "eslint .", "ruff check", "shellcheck a.sh", "prettier --check .", "prettier -w a.ts", "black -c x", "gofmt -w .", "vite", "vite build", "next dev", "expo export", "expo start",
  "node a.js", "node -e 'x'", "node", "python3 a.py", "python3.12 -c 'print(1)'", "python -m pytest", "python3 scripts/x/run.py --a b", "bash scripts/check.sh", "bash -c 'cargo test'", "sh a.sh", "perl -pi -e 's/a/b/' x.txt", "perl -i -pe s/a/b/ x.txt y.txt", "perl a.pl", "ruby a.rb", "osascript -e x", "swift build", "php artisan", "pythonx a.py", "deno test", "deno run a.ts",
  "vitest run", "pytest tests/a.py", "playwright test", "jest", "./node_modules/.bin/vitest run a.test.ts", "/usr/bin/git status", "~/bin/tool x", "./run.sh", "scripts/check.sh --background", "../a/b.sh", "MyTool x", "terraform plan", "kubectl get pods", "psql -c 'select 1'", "sqlite3 a.db", "x..y", "a+b", "wrangler deploy", "gh", "7z x a.7z", "\"quoted prog\" x", "$BIN run", "@scope/x", "a:b", `${"p".repeat(32)} x`, `${"p".repeat(31)} x`,
  "line one\nline two", "# a comment\ncargo test", "cargo test # why", "ls \\\n  -la", "echo \"a\\\"b\" && ls", "echo 'a\\' ; ls", "cat a\\ b.txt", "a | b | c", "cargo test || true", "true && true", "a & b", "cargo build & cargo test", "x |& y", "rg a | wc -l; git push", "cat a.txt | grep b", "jq . a.json | head", "ls | xargs cat", "ls\u00a0-la", "cat\ta.txt\r", "echo 🙂 > ü.txt", "cat 'ü.txt'", "cat ü.txt",
];
const run = (tool: string, subs: string): string[] => cross([`${tool} `], subs.split(",")).map((l) => l.trim());
const scripts = "test,t,test:unit,e2e,app:test,spec,typecheck,types,lint,lint:fix,fmt,format,check,checks,build,build:mac,dev,start,serve,preview,deploy,x,install,i,ci,add zod,run,run test,run deploy:prod,run build:win,run Lint,exec vitest,dlx vite build,x tsc,scripts/a.ts,a.test.ts,--cwd app test,-v,'a b'";
const programs = [
  ...["bun", "npm", "pnpm", "yarn", "npx", "bunx", "pnpx", "deno"].flatMap((p) => run(p, scripts)),
  ...run("git", "status,diff,log -5,blame a,show HEAD,add -A,commit -m x,push,pull,fetch origin,checkout -b x,switch x,branch -a,rebase main,merge x,merge-tree a b,stash,reset --hard,restore a,clone x,cherry-pick x,worktree add x,tag v1,rm a,mv a b,ls-files,rev-parse HEAD,,--version,config x"),
  ...run("gh", "pr create --fill,pr merge 5,pr comment 5,pr review 5,pr edit 5,pr checkout 5,pr view 5,pr checks,pr,run view 5,workflow run x,issue list,release list,repo view,api x,auth status,search prs x"),
  ...run("agent-device", "tap,tap Search,click 10 20,press home,fill Name Ada,type hello,swipe up,scroll down,open Settings,launch com.example.app,install a.apk,back,home,screenshot,snapshot,wait 5,,TAP Go"),
];
const browser = [
  ...run("agent-browser", "open https://en.wikipedia.org/wiki/X,open example.com/x?a=1,open example.com:80,open localhost:3000,open http://localhost:3000/a,goto $URL,open 'https://$H/x',navigate,open about:blank,open file:///tmp/a.html,open file:///$D/a.html,open 10.0.0.1,open x,open www.example.com,open HTTPS://WWW.Example.com/A"),
  ...run("agent-browser", "click @e3,click text=Search,click 'text=Sign in',click '#go',click '.a > b',click Search,click 'button:has(x)',click,dblclick text=A,tap @e1,click 'text=',click \"text=What’s new?\",fill @e2 x,fill 'text=Name' Ada,type Email a@b.c,press Enter,press,key Tab,select @e1 Red,select @e1 '#x',select @e1,check @e2,uncheck @e2"),
  ...run("agent-browser", "find role button --name Search click,find role button --name 'Sign in' click,find text Hello click,find label Email fill a@b.c,find label Email type,find role button,find text 'a.b' click,find,find role button --name"),
  ...run("agent-browser", "snapshot -i,get title,get text @e1,screenshot a.png,eval 'document.title',wait 1000,scroll down 500,scrollintoview @e1,reload,back,forward,close,hover @e1,set viewport 1 2,tab 2,record start a.webm,console,errors,network requests,mouse move 1 2,keyboard type a,upload @e1 a.txt,download @e1 a,pdf a.pdf,cookies,state save a.json,storage local,drag @e1 @e2,is visible @e1,OPEN example.com,Snapshot,@e3,-i,--session s open example.com,--cdp 9222 --headed click text=Go,--session,--headed,skills list,help,version,install,--version,session list,connect 9222,profiler start,trace start,addinitscript x,dialog accept"),
  "agent-browser snapshot -i; agent-browser click text=Go", "agent-browser click text=Go && agent-browser open example.com", "agent-browser wait 5 && cargo test", "cargo test && agent-browser screenshot a.png", "agent-browser screenshot a.png | tail -1", "agent-browser click @e1; agent-browser click text=Later", "agent-browser skills get core && agent-browser open example.org", "npx agent-browser open example.com", "/usr/local/bin/agent-browser reload",
];
const wrapped = (lines: string[]): string[] => cross(["cd /srv/app && ", "sleep 2; ", "CI=1 ", "timeout 30 "], lines).concat(cross(lines, [" 2>&1 | tail -5", "; echo exit=$?", " > /tmp/out.txt"]));
const some = whole.concat(browser).filter((l) => !l.includes("\n")).filter((_, i) => i % 5 === 0);
const commands = [...new Set([...whole, ...programs, ...browser, ...wrapped(some)])];

const list = (all: string): string[] => all.trim().split(/\s+/u);
const fleetd = list(`spawn_agent message_agent agent_message agents agent_messages stop_agent brief brief_read checklist plan decide decisions_record decisions_search close remember forget memory_read nudge reply
  automation_create automation_update automation_delete automation_run automation_list automation_runs skill_install skill_save gated_run request_secret ask_lead report review_read review_x change_enqueue change_x wait_ci monitor start_helper
  chat_file chat_search chat_read publish_artifact artifact_read attachment_read session_start session_end desktop request_takeover request_sign_in fill_credential fill_address purchase_request vault_items vault_store vault_share
  repo_add repo_create repo_remove factory_status confirm_step project_message something_new`);
const tools = list(`TodoWrite Task Agent WebSearch WebFetch NotebookEdit ExitPlanMode KillShell BashOutput Monitor read_file view_file list_dir grep_files grep_search glob_files find_by_name web_fetch read_url_content web_search search_web
  edit_file replace_file_content write_file write_to_file subagent toolbox read_tool_result Skill ToolSearch ListMcpResourcesTool ReadMcpResourceTool LS Read NotebookRead Grep Glob Edit MultiEdit Write Tomorrow Reading Searching Matching
  Fetching Editing Writing Opening Using mcp__paper__get_x mcp__linear__a__b mcp__ünï__x mcp__x mcp____y`);
type Row = [string, string, (string | null)?, boolean?, boolean?, (number | null)?];
const targets = [null, "", "src/a.rs", "https://docs.example.com/a", "plain words", "a.*b"];
const actions: Row[] = [
  ...fleetd.flatMap((t): Row[] => [["tool_call", `mcp__fleetd__${t}`], ["tool_call", t, null, true], ["tool_call", `fleetd ${t}`, "x"]]),
  ...tools.flatMap((t) => targets.map((target): Row => ["tool_call", t, target])),
  ...tools.flatMap((t): Row[] => [["tool_call", t, "src/a.rs", true], ["tool_call", t, null, false, true], ["tool_call", `${t} src/x.ts`]]),
  ...["Searching toolbox", "Reading saved output", "paper get_basic_info", "Paper get", "  ", "", "Thinking:", "Thinking: short", "Thinking: One whole sentence here. And then a second that was cut in the mid", "Thinking: a long thought with no end at all to be fo", "Thinking: ends well.", "Thinking: Is it? Yes! No", "Thinking: ünï “quoted.”"].map((s): Row => ["tool_call", s]),
  ...["src/a.rs", "Edit src/a.rs", "Write src/new.rs", "MultiEdit a/b.ts", "NotebookEdit a.ipynb", "Editor.ts", "", "Edit ", "Write  a b.md", " Write a.md", "a/b/", "Write"].flatMap((s): Row[] => [["file_change", s], ["file_change", s, null, true], ["file_change", s, null, false, true]]),
  ...["cargo test", "2>", "cd x", "rg foo", "  ls  ", "agent-browser click text=Go"].flatMap((s): Row[] => [["command", s, null, true], ["command", s, null, false, true, 1], ["command", s, null, false, true, 101], ["command", s, null, false, true]]),
  ...["Cloning the repo", " spaced ", "", "Edit x"].flatMap((s): Row[] => [["other", s], ["other", s, null, true], ["other", s, null, false, true, 2]]),
];
const pages: [string | undefined, string | undefined][] = [undefined, "", "Web browser - Wikipedia", "A - B – C | D", "A -- B", "a - ", "x - y", "One · Two", "One: Two", "One : Two", "about:blank", "New Tab", "untitled", "https://example.com/a", "A page whose own title is far too long to say in one line", "Long name with a site - A site whose name is far too long to say", "  spaced   out  ", "日本語 | サイト", "A - - B", "A - B -"]
  .flatMap((t) => [undefined, "", "https://en.wikipedia.org/wiki/X", "example.com/x", "about:blank", "file:///tmp/a.html", "file:///$X", "https://$H/a", "localhost:3000", "nonsense"].map((u): [string | undefined, string | undefined] => [t, u]));
const answers = [undefined, "", "✓ Done", "✓ Example Domain\n  https://example.com/", "✗ Element not found. Try again.", "✗ Timeout: waited", "✗", "✗ no: ", "x\n ✗ Not visible", "✓ Screenshot saved to a.png", "✓ Saved", "✓ Saved Searches - Example", "✓ Clickedy", "✓", "  ✓  Ünï  ", "✗ a.b c.d. e", "✓ ok\n✗ then not"];
const lines = ["agent-browser click @e1", "agent-browser click @e1; cargo test", "cd x && agent-browser open a.com | tail -2", "agent-browser open a.com && sleep 2"];

const strings = (...all: (string | undefined)[]) => all.map((s) => s ?? null);
const rows = {
  commands: commands.map((c) => strings(c, commandSaid(c, "present")?.text, commandSaid(c, "past")?.text, browserPart(c)?.join("\u001f"))),
  actions: actions.map(([kind, summary, target = null, running = false, failed = false, exit = null]) => {
    const status = running ? "running" : failed ? "failed" : "completed";
    const l = actionLabel({ at: "2026-01-01T00:00:00.000Z", kind, summary, status, failed, ...(target === null ? {} : { target }), ...(exit === null ? {} : { exitCode: exit }) } as Parameters<typeof actionLabel>[0]);
    return [kind, summary, target, running, failed, exit, ...strings(l?.text, l?.raw, l?.failed), l?.running === true, l?.prose === true];
  }),
  pages: pages.map(([t, u]) => strings(t, u, pageName(t, u))),
  results: lines.flatMap((c) => [true, false].flatMap((ok) => answers.map((r) => [c, ok, ...strings(r, browserFailed(c, ok, r), openedTitle(r))]))),
};
const out = Object.entries(rows).map(([key, all]) => `"${key}":[\n${all.map((r) => JSON.stringify(r)).join(",\n")}\n]`);
writeFileSync("crates/ui/src/screens/panel/steps.json", `{${out.join(",\n")}}\n`);
console.log(Object.entries(rows).map(([k, r]) => `${k} ${String(r.length)}`).join(", "));
